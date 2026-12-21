package bilibili

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
)

const (
	downloadStateDirName   = ".state"
	downloadStateFileName  = "tasks.json"
	downloadWorkDirName    = "work"
	downloadStateVersion   = 1
	maxPersistedStateBytes = 16 << 20
)

type chunkRange struct {
	Index     int   `json:"index"`
	Start     int64 `json:"start"`
	End       int64 `json:"end"`     // inclusive byte offset
	Current   int64 `json:"current"` // next byte offset to fetch (Start..End+1)
	Completed bool  `json:"completed"`
}

type trackTransferState struct {
	TotalSize   int64        `json:"total_size"`
	ChunkSize   int64        `json:"chunk_size"`
	ExpectedMD5 string       `json:"expected_md5,omitempty"`
	SingleMode  bool         `json:"single_mode,omitempty"`
	Chunks      []chunkRange `json:"chunks,omitempty"`
}

func (s *trackTransferState) clone() *trackTransferState {
	if s == nil {
		return nil
	}
	cp := *s
	if len(s.Chunks) > 0 {
		cp.Chunks = make([]chunkRange, len(s.Chunks))
		copy(cp.Chunks, s.Chunks)
	}
	return &cp
}

func (s *trackTransferState) downloadedBytes() int64 {
	if s == nil {
		return 0
	}
	var sum int64
	for _, c := range s.Chunks {
		if c.Completed {
			sum += (c.End - c.Start) + 1
		} else if c.Current > c.Start {
			done := c.Current - c.Start
			maxLen := (c.End - c.Start) + 1
			if done > maxLen {
				done = maxLen
			}
			sum += done
		}
	}
	return sum
}

type persistedTaskRecord struct {
	Task              DownloadTask                   `json:"task"`
	RequestedQuality  string                         `json:"requested_quality,omitempty"`
	RequestedQN       int                            `json:"requested_qn,omitempty"`
	RequestedCodec    string                         `json:"requested_codec,omitempty"`
	RequestedAudioID  int                            `json:"requested_audio_id,omitempty"`
	CDNMirrorFallback bool                           `json:"cdn_mirror_fallback"`
	PreferMirror      bool                           `json:"prefer_mirror"`
	Extras            DownloadExtrasOptions          `json:"extras"`
	WorkDir           string                         `json:"work_dir,omitempty"`
	Tracks            map[string]*trackTransferState `json:"tracks,omitempty"`
}

type persistedDownloadState struct {
	Version int                   `json:"version"`
	Order   []string              `json:"order"`
	Tasks   []persistedTaskRecord `json:"tasks"`
}

// downloadStore manages jailed DownloadDir paths and atomic 0600 JSON task persistence.
// Credentials (cookies/tokens) are strictly forbidden from entering persistedDownloadState.
type downloadStore struct {
	rootAbs  string
	stateDir string
	workDir  string
	filePath string
	mu       sync.Mutex
}

func newDownloadStore(rootDir string) (*downloadStore, error) {
	if strings.TrimSpace(rootDir) == "" {
		return nil, errors.New("bilibili download: download directory is empty")
	}
	abs, err := filepath.Abs(rootDir)
	if err != nil {
		return nil, fmt.Errorf("bilibili download: resolve download dir: %w", err)
	}
	if err := os.MkdirAll(abs, 0o755); err != nil {
		return nil, fmt.Errorf("bilibili download: create download dir: %w", err)
	}
	// Resolve any OS-level symlink in rootDir itself (e.g. macOS /var -> /private/var) so jail checks match cleanly.
	if evalRoot, evalErr := filepath.EvalSymlinks(abs); evalErr == nil && evalRoot != "" {
		abs = evalRoot
	}
	stateDir := filepath.Join(abs, downloadStateDirName)
	workDir := filepath.Join(stateDir, downloadWorkDirName)
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		return nil, fmt.Errorf("bilibili download: create state dir: %w", err)
	}
	if err := os.MkdirAll(workDir, 0o700); err != nil {
		return nil, fmt.Errorf("bilibili download: create work dir: %w", err)
	}
	return &downloadStore{
		rootAbs:  abs,
		stateDir: stateDir,
		workDir:  workDir,
		filePath: filepath.Join(stateDir, downloadStateFileName),
	}, nil
}

func (s *downloadStore) RootDir() string {
	return s.rootAbs
}

// EnsureTaskWorkDir returns a jailed per-task temporary working directory inside `.state/work/`.
func (s *downloadStore) EnsureTaskWorkDir(taskID string) (string, error) {
	if !isSafeSinglePathToken(taskID) {
		return "", fmt.Errorf("bilibili download: invalid task work dir token %q", taskID)
	}
	dir, err := safeJoinUnderDir(s.workDir, taskID, false)
	if err != nil {
		return "", err
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", fmt.Errorf("bilibili download: create task work dir: %w", err)
	}
	return dir, nil
}

// RemoveTaskWorkDir removes a task's temporary `.part` working directory with Windows-safe retries.
func (s *downloadStore) RemoveTaskWorkDir(taskID string) error {
	if !isSafeSinglePathToken(taskID) {
		return nil
	}
	dir, err := safeJoinUnderDir(s.workDir, taskID, false)
	if err != nil {
		return err
	}
	return removeAllWithRetry(dir)
}

// ResolveOutputPath validates that basename is a single safe filename jailed inside DownloadDir.
func (s *downloadStore) ResolveOutputPath(basename string, mustExistRegular bool) (string, error) {
	if !isSafeSinglePathToken(basename) {
		return "", fmt.Errorf("bilibili download: unsafe output filename %q", basename)
	}
	if strings.HasPrefix(basename, ".") {
		return "", fmt.Errorf("bilibili download: hidden filename %q is not permitted", basename)
	}
	return safeJoinUnderDir(s.rootAbs, basename, mustExistRegular)
}

// AllocateUniqueFilename allocates a non-colliding safe basename in DownloadDir (`stem+ext`, or `stem_<suffix>+ext`).
func (s *downloadStore) AllocateUniqueFilename(stem, ext, taskID string) (basename string, absPath string, err error) {
	cleanStem := strings.TrimSpace(stem)
	if cleanStem == "" {
		cleanStem = "bilibili_video"
	}
	cleanExt := strings.TrimSpace(ext)
	if cleanExt != "" && !strings.HasPrefix(cleanExt, ".") {
		cleanExt = "." + cleanExt
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	candidate := cleanStem + cleanExt
	abs, err := s.ResolveOutputPath(candidate, false)
	if err == nil {
		if _, statErr := os.Lstat(abs); os.IsNotExist(statErr) {
			return candidate, abs, nil
		}
	}

	shortID := taskID
	if len(shortID) > 8 {
		shortID = shortID[len(shortID)-8:]
	}
	if shortID != "" {
		candID := fmt.Sprintf("%s_%s%s", cleanStem, shortID, cleanExt)
		if abs2, err2 := s.ResolveOutputPath(candID, false); err2 == nil {
			if _, statErr := os.Lstat(abs2); os.IsNotExist(statErr) {
				return candID, abs2, nil
			}
		}
	}

	for n := 2; n <= 999; n++ {
		candN := fmt.Sprintf("%s_(%d)%s", cleanStem, n, cleanExt)
		absN, errN := s.ResolveOutputPath(candN, false)
		if errN != nil {
			continue
		}
		if _, statErr := os.Lstat(absN); os.IsNotExist(statErr) {
			return candN, absN, nil
		}
	}
	return "", "", errors.New("bilibili download: unable to allocate unique output filename")
}

// Load reads persistedDownloadState from `.state/tasks.json`. Missing file returns an empty state.
func (s *downloadStore) Load() (*persistedDownloadState, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	info, err := os.Lstat(s.filePath)
	if err != nil {
		if os.IsNotExist(err) {
			return &persistedDownloadState{Version: downloadStateVersion}, nil
		}
		return nil, err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return nil, errors.New("bilibili download: state file must be a regular non-symlink file")
	}
	if info.Size() > maxPersistedStateBytes {
		return nil, errors.New("bilibili download: state file exceeds safety size limit")
	}

	data, err := os.ReadFile(s.filePath)
	if err != nil {
		return nil, err
	}
	if len(strings.TrimSpace(string(data))) == 0 {
		return &persistedDownloadState{Version: downloadStateVersion}, nil
	}
	var st persistedDownloadState
	if err := json.Unmarshal(data, &st); err != nil {
		return nil, fmt.Errorf("bilibili download: decode state JSON: %w", err)
	}
	return &st, nil
}

// Save atomically persists state to `.state/tasks.json` with 0600 permissions and Windows-safe rename retry.
func (s *downloadStore) Save(st *persistedDownloadState) error {
	if st == nil {
		return nil
	}
	st.Version = downloadStateVersion
	payload, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return fmt.Errorf("bilibili download: marshal state: %w", err)
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	return writeFileAtomic(s.filePath, payload, 0o600)
}

func isSafeSinglePathToken(name string) bool {
	if name == "" || name == "." || name == ".." {
		return false
	}
	if strings.ContainsAny(name, `/\:`) {
		return false
	}
	if strings.Contains(name, "..") {
		return false
	}
	for i := 0; i < len(name); i++ {
		if name[i] < 0x20 || name[i] == 0x7f {
			return false
		}
	}
	return filepath.Base(name) == name
}

// safeJoinUnderDir strictly jails a single path token under rootAbs, rejecting symlinks and path traversal.
func safeJoinUnderDir(rootAbs, token string, mustExistRegular bool) (string, error) {
	if !isSafeSinglePathToken(token) {
		return "", fmt.Errorf("bilibili download: invalid path segment %q", token)
	}
	joined := filepath.Join(rootAbs, token)
	rel, err := filepath.Rel(rootAbs, joined)
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(os.PathSeparator)) || filepath.IsAbs(rel) {
		return "", fmt.Errorf("bilibili download: path escapes download root: %q", token)
	}

	info, err := os.Lstat(joined)
	if err != nil {
		if os.IsNotExist(err) {
			if mustExistRegular {
				return "", os.ErrNotExist
			}
			return joined, nil
		}
		return "", err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return "", fmt.Errorf("bilibili download: symlink path rejected: %q", token)
	}
	if mustExistRegular && !info.Mode().IsRegular() {
		return "", fmt.Errorf("bilibili download: path is not a regular file: %q", token)
	}
	evalTarget, err := filepath.EvalSymlinks(joined)
	if err != nil {
		return "", err
	}
	evalRel, err := filepath.Rel(rootAbs, evalTarget)
	if err != nil || evalRel == "." || evalRel == ".." || strings.HasPrefix(evalRel, ".."+string(os.PathSeparator)) || filepath.IsAbs(evalRel) {
		return "", fmt.Errorf("bilibili download: resolved path escapes download root: %q", token)
	}
	return evalTarget, nil
}

func writeFileAtomic(destPath string, data []byte, perm os.FileMode) error {
	dir := filepath.Dir(destPath)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".omniclip-dl-*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()

	if runtime.GOOS != "windows" {
		_ = tmp.Chmod(perm)
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if runtime.GOOS != "windows" {
		_ = os.Chmod(tmpPath, perm)
	}
	if err := renameAtomicWithRetry(tmpPath, destPath); err != nil {
		return err
	}
	cleanup = false
	return nil
}

func renameAtomicWithRetry(src, dst string) error {
	err := os.Rename(src, dst)
	if err == nil {
		return nil
	}
	if runtime.GOOS != "windows" {
		return err
	}
	for attempt := 1; attempt <= 6; attempt++ {
		time.Sleep(time.Duration(attempt) * 25 * time.Millisecond)
		if err = os.Rename(src, dst); err == nil {
			return nil
		}
	}
	return err
}

func removeFileWithRetry(path string) error {
	err := os.Remove(path)
	if err == nil || os.IsNotExist(err) {
		return nil
	}
	if runtime.GOOS != "windows" {
		return err
	}
	for attempt := 1; attempt <= 5; attempt++ {
		time.Sleep(time.Duration(attempt) * 25 * time.Millisecond)
		err = os.Remove(path)
		if err == nil || os.IsNotExist(err) {
			return nil
		}
	}
	return err
}

func removeAllWithRetry(path string) error {
	err := os.RemoveAll(path)
	if err == nil || os.IsNotExist(err) {
		return nil
	}
	if runtime.GOOS != "windows" {
		return err
	}
	for attempt := 1; attempt <= 5; attempt++ {
		time.Sleep(time.Duration(attempt) * 30 * time.Millisecond)
		err = os.RemoveAll(path)
		if err == nil || os.IsNotExist(err) {
			return nil
		}
	}
	return err
}
