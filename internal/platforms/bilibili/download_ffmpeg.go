package bilibili

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/ZyphrZero/omniclip/internal/proxy"
)

const (
	maxFFmpegStderrBytes = 16 << 10
	ffmpegDetectTimeout  = 3 * time.Second
)

// FFmpegInfo describes external FFmpeg binary availability and version metadata.
type FFmpegInfo struct {
	Available bool
	Path      string
	Version   string
}

// FFmpegMuxSpec describes a single FFmpeg mux/remux/concat command invocation.
type FFmpegMuxSpec struct {
	Mode           string   // video_audio | video_only | audio_only
	Container      string   // mp4 | mkv
	AudioFormat    string   // original | mp3
	VideoCodec     string   // h264 | h265 | av1
	AudioTrackFmt  string   // m4a | flac | ec3 | aac
	VideoPath      string   // single video input (DASH or progressive)
	AudioPath      string   // single audio input (DASH)
	ConcatSegments []string // multi-segment progressive FLV/MP4 inputs
	ConcatListPath string   // pre-written ffconcat list file path (when len(ConcatSegments) > 1)
	FFMetadataPath string   // optional `;FFMETADATA1` chapters/metadata file
	CoverPath      string   // optional local cover image to embed
	CoverMIME      string   // e.g. image/jpeg, image/png
	OutputPath     string   // destination file path (caller should pass a same-dir temp path with matching ext)
}

// DetectFFmpeg discovers external ffmpeg (via explicitPath or PATH) and probes its version cleanly.
func DetectFFmpeg(explicitPath string) FFmpegInfo {
	candidate := strings.TrimSpace(explicitPath)
	var resolved string
	if candidate != "" {
		if p, err := exec.LookPath(candidate); err == nil {
			resolved = p
		} else if info, statErr := os.Stat(candidate); statErr == nil && !info.IsDir() {
			resolved = candidate
		} else {
			return FFmpegInfo{}
		}
	} else {
		p, err := exec.LookPath("ffmpeg")
		if err != nil || p == "" {
			return FFmpegInfo{}
		}
		resolved = p
	}

	ctx, cancel := context.WithTimeout(context.Background(), ffmpegDetectTimeout)
	defer cancel()

	cmd := exec.CommandContext(ctx, resolved, "-version")
	out, err := cmd.Output()
	if err != nil {
		return FFmpegInfo{}
	}
	return FFmpegInfo{
		Available: true,
		Path:      resolved,
		Version:   parseFFmpegVersionLine(string(out)),
	}
}

func parseFFmpegVersionLine(raw string) string {
	line := strings.TrimSpace(raw)
	if idx := strings.IndexAny(line, "\r\n"); idx >= 0 {
		line = strings.TrimSpace(line[:idx])
	}
	if line == "" {
		return "unknown"
	}
	fields := strings.Fields(line)
	for i := 0; i < len(fields)-1; i++ {
		if strings.EqualFold(fields[i], "version") {
			return fields[i+1]
		}
	}
	return line
}

// BuildFFmpegArgs constructs Bili23-compatible FFmpeg CLI arguments for DASH muxing,
// audio extraction/transcoding, multi-FLV/MP4 concat, chapter injection, and cover embedding.
func BuildFFmpegArgs(spec FFmpegMuxSpec) ([]string, error) {
	if strings.TrimSpace(spec.OutputPath) == "" {
		return nil, errors.New("bilibili ffmpeg: output path is required")
	}
	mode := strings.ToLower(strings.TrimSpace(spec.Mode))
	if mode == "" {
		mode = DownloadModeVideoAudio
	}
	container := strings.ToLower(strings.TrimSpace(spec.Container))
	if container == "" {
		container = DownloadContainerMP4
	}
	audioFmt := strings.ToLower(strings.TrimSpace(spec.AudioFormat))
	if audioFmt == "" {
		audioFmt = DownloadAudioFormatOriginal
	}
	videoCodec := strings.ToLower(strings.TrimSpace(spec.VideoCodec))
	trackAudioFmt := strings.ToLower(strings.TrimSpace(spec.AudioTrackFmt))

	args := []string{
		"-hide_banner",
		"-nostdin",
		"-y",
		"-loglevel", "error",
		"-progress", "pipe:1",
	}

	// Case 1: Multi-segment progressive FLV / MP4 concat
	if len(spec.ConcatSegments) > 1 {
		if strings.TrimSpace(spec.ConcatListPath) == "" {
			return nil, errors.New("bilibili ffmpeg: concat list path is required for multi-segment concat")
		}
		args = append(args, "-f", "concat", "-safe", "0", "-i", spec.ConcatListPath)
		nextIdx := 1
		metaIdx := -1
		if spec.FFMetadataPath != "" {
			args = append(args, "-i", spec.FFMetadataPath)
			metaIdx = nextIdx
			nextIdx++
		}

		switch mode {
		case DownloadModeAudioOnly:
			coverIdx := -1
			if spec.CoverPath != "" && canEmbedCoverImage(spec.CoverPath, spec.CoverMIME) {
				args = append(args, "-i", spec.CoverPath)
				coverIdx = nextIdx
				nextIdx++
			}
			args = append(args, "-map", "0:a:0")
			if coverIdx >= 0 {
				args = append(args, "-map", fmt.Sprintf("%d:v:0", coverIdx))
			} else {
				args = append(args, "-vn")
			}
			if metaIdx >= 0 {
				args = append(args, "-map_metadata", fmt.Sprintf("%d", metaIdx))
			}
			if audioFmt == DownloadAudioFormatMP3 {
				args = append(args, "-c:a", "libmp3lame", "-q:a", "2", "-id3v2_version", "3")
				if coverIdx >= 0 {
					args = append(args, "-c:v", "copy", "-disposition:v:0", "attached_pic")
				}
			} else {
				args = append(args, "-c:a", "copy")
				if coverIdx >= 0 {
					args = append(args, "-c:v", "copy", "-disposition:v:0", "attached_pic")
				}
				args = append(args, "-movflags", "+faststart")
			}

		case DownloadModeVideoOnly:
			coverIdx := -1
			if spec.CoverPath != "" && container == DownloadContainerMP4 && canEmbedCoverImage(spec.CoverPath, spec.CoverMIME) {
				args = append(args, "-i", spec.CoverPath)
				coverIdx = nextIdx
				nextIdx++
			}
			args = append(args, "-map", "0:v:0")
			if coverIdx >= 0 {
				args = append(args, "-map", fmt.Sprintf("%d:v:0", coverIdx))
			}
			if metaIdx >= 0 {
				args = append(args, "-map_metadata", fmt.Sprintf("%d", metaIdx), "-map_chapters", fmt.Sprintf("%d", metaIdx))
			}
			args = append(args, "-c:v:0", "copy", "-an")
			if videoCodec == "h265" || videoCodec == "hevc" {
				args = append(args, "-tag:v:0", "hvc1")
			}
			if coverIdx >= 0 {
				args = append(args, "-c:v:1", "copy", "-disposition:v:1", "attached_pic")
			} else if spec.CoverPath != "" && container == DownloadContainerMKV {
				args = appendMKVAttachCoverArgs(args, spec.CoverPath, spec.CoverMIME)
			}
			if container == DownloadContainerMP4 {
				args = append(args, "-movflags", "+faststart")
			}

		default: // video_audio
			coverIdx := -1
			if spec.CoverPath != "" && container == DownloadContainerMP4 && canEmbedCoverImage(spec.CoverPath, spec.CoverMIME) {
				args = append(args, "-i", spec.CoverPath)
				coverIdx = nextIdx
				nextIdx++
			}
			args = append(args, "-map", "0:v:0", "-map", "0:a?")
			if coverIdx >= 0 {
				args = append(args, "-map", fmt.Sprintf("%d:v:0", coverIdx))
			}
			if metaIdx >= 0 {
				args = append(args, "-map_metadata", fmt.Sprintf("%d", metaIdx), "-map_chapters", fmt.Sprintf("%d", metaIdx))
			}
			args = append(args, "-c:v:0", "copy")
			if videoCodec == "h265" || videoCodec == "hevc" {
				args = append(args, "-tag:v:0", "hvc1")
			}
			if audioFmt == DownloadAudioFormatMP3 {
				args = append(args, "-c:a", "libmp3lame", "-q:a", "2")
			} else {
				args = append(args, "-c:a", "copy")
			}
			if coverIdx >= 0 {
				args = append(args, "-c:v:1", "copy", "-disposition:v:1", "attached_pic")
			} else if spec.CoverPath != "" && container == DownloadContainerMKV {
				args = appendMKVAttachCoverArgs(args, spec.CoverPath, spec.CoverMIME)
			}
			if container == DownloadContainerMP4 {
				args = append(args, "-movflags", "+faststart")
			}
		}

		args = append(args, spec.OutputPath)
		return args, nil
	}

	// Case 2: Audio-only extraction / transcoding
	if mode == DownloadModeAudioOnly {
		inAudio := spec.AudioPath
		if inAudio == "" {
			inAudio = spec.VideoPath
		}
		if inAudio == "" {
			return nil, errors.New("bilibili ffmpeg: audio input path is required")
		}
		args = append(args, "-i", inAudio)
		nextIdx := 1
		metaIdx := -1
		if spec.FFMetadataPath != "" {
			args = append(args, "-i", spec.FFMetadataPath)
			metaIdx = nextIdx
			nextIdx++
		}
		coverIdx := -1
		embeddableCover := spec.CoverPath != "" && canEmbedCoverImage(spec.CoverPath, spec.CoverMIME) && (audioFmt == DownloadAudioFormatMP3 || trackAudioFmt == "m4a" || trackAudioFmt == "m4s" || trackAudioFmt == "aac" || trackAudioFmt == "flac")
		if embeddableCover {
			args = append(args, "-i", spec.CoverPath)
			coverIdx = nextIdx
			nextIdx++
		}

		args = append(args, "-map", "0:a:0")
		if coverIdx >= 0 {
			args = append(args, "-map", fmt.Sprintf("%d:v:0", coverIdx))
		} else {
			args = append(args, "-vn")
		}
		if metaIdx >= 0 {
			args = append(args, "-map_metadata", fmt.Sprintf("%d", metaIdx))
		}

		if audioFmt == DownloadAudioFormatMP3 {
			args = append(args, "-c:a", "libmp3lame", "-q:a", "2", "-id3v2_version", "3")
			if coverIdx >= 0 {
				args = append(args, "-c:v", "copy", "-disposition:v:0", "attached_pic")
			}
		} else {
			args = append(args, "-c:a", "copy")
			if coverIdx >= 0 {
				args = append(args, "-c:v", "copy", "-disposition:v:0", "attached_pic")
			}
			switch trackAudioFmt {
			case "flac":
				args = append(args, "-f", "flac")
			case "ec3", "eac3":
				args = append(args, "-f", "eac3")
			default:
				// M4A / MP4 container audio
				args = append(args, "-movflags", "+faststart")
			}
		}
		args = append(args, spec.OutputPath)
		return args, nil
	}

	// Case 3: Video-only remux
	if mode == DownloadModeVideoOnly {
		if spec.VideoPath == "" {
			return nil, errors.New("bilibili ffmpeg: video input path is required")
		}
		args = append(args, "-i", spec.VideoPath)
		nextIdx := 1
		metaIdx := -1
		if spec.FFMetadataPath != "" {
			args = append(args, "-i", spec.FFMetadataPath)
			metaIdx = nextIdx
			nextIdx++
		}
		coverIdx := -1
		canCoverMP4 := spec.CoverPath != "" && container == DownloadContainerMP4 && canEmbedCoverImage(spec.CoverPath, spec.CoverMIME)
		if canCoverMP4 {
			args = append(args, "-i", spec.CoverPath)
			coverIdx = nextIdx
			nextIdx++
		}

		args = append(args, "-map", "0:v:0")
		if coverIdx >= 0 {
			args = append(args, "-map", fmt.Sprintf("%d:v:0", coverIdx))
		}
		if metaIdx >= 0 {
			args = append(args, "-map_metadata", fmt.Sprintf("%d", metaIdx), "-map_chapters", fmt.Sprintf("%d", metaIdx))
		}
		args = append(args, "-c:v:0", "copy", "-an")
		if videoCodec == "h265" || videoCodec == "hevc" {
			args = append(args, "-tag:v:0", "hvc1")
		}
		if coverIdx >= 0 {
			args = append(args, "-c:v:1", "copy", "-disposition:v:1", "attached_pic")
		} else if spec.CoverPath != "" && container == DownloadContainerMKV {
			args = appendMKVAttachCoverArgs(args, spec.CoverPath, spec.CoverMIME)
		}
		if container == DownloadContainerMP4 {
			args = append(args, "-movflags", "+faststart")
		}
		args = append(args, spec.OutputPath)
		return args, nil
	}

	// Case 4: Video + Audio mux (DASH dual-stream or progressive single-stream remux)
	if spec.VideoPath == "" {
		return nil, errors.New("bilibili ffmpeg: video input path is required")
	}
	args = append(args, "-i", spec.VideoPath)
	nextIdx := 1
	audioIdx := -1
	if spec.AudioPath != "" {
		args = append(args, "-i", spec.AudioPath)
		audioIdx = nextIdx
		nextIdx++
	}
	metaIdx := -1
	if spec.FFMetadataPath != "" {
		args = append(args, "-i", spec.FFMetadataPath)
		metaIdx = nextIdx
		nextIdx++
	}
	coverIdx := -1
	canCoverMP4 := spec.CoverPath != "" && container == DownloadContainerMP4 && canEmbedCoverImage(spec.CoverPath, spec.CoverMIME)
	if canCoverMP4 {
		args = append(args, "-i", spec.CoverPath)
		coverIdx = nextIdx
		nextIdx++
	}

	args = append(args, "-map", "0:v:0")
	if audioIdx >= 0 {
		args = append(args, "-map", fmt.Sprintf("%d:a:0", audioIdx))
	} else {
		args = append(args, "-map", "0:a?")
	}
	if coverIdx >= 0 {
		args = append(args, "-map", fmt.Sprintf("%d:v:0", coverIdx))
	}
	if metaIdx >= 0 {
		args = append(args, "-map_metadata", fmt.Sprintf("%d", metaIdx), "-map_chapters", fmt.Sprintf("%d", metaIdx))
	}

	args = append(args, "-c:v:0", "copy")
	if videoCodec == "h265" || videoCodec == "hevc" {
		args = append(args, "-tag:v:0", "hvc1")
	}
	if audioFmt == DownloadAudioFormatMP3 {
		args = append(args, "-c:a", "libmp3lame", "-q:a", "2")
	} else {
		args = append(args, "-c:a", "copy")
	}

	if coverIdx >= 0 {
		args = append(args, "-c:v:1", "copy", "-disposition:v:1", "attached_pic")
	} else if spec.CoverPath != "" && container == DownloadContainerMKV {
		args = appendMKVAttachCoverArgs(args, spec.CoverPath, spec.CoverMIME)
	}

	if container == DownloadContainerMP4 {
		// Bili23 rule: `-strict unofficial` enables muxing FLAC / Dolby E-AC-3 tracks into MP4.
		if audioFmt != DownloadAudioFormatMP3 && (trackAudioFmt == "flac" || trackAudioFmt == "ec3" || trackAudioFmt == "eac3") {
			args = append(args, "-strict", "unofficial")
		}
		args = append(args, "-movflags", "+faststart")
	}

	args = append(args, spec.OutputPath)
	return args, nil
}

func canEmbedCoverImage(coverPath, coverMIME string) bool {
	ext := strings.ToLower(filepath.Ext(coverPath))
	mime := strings.ToLower(strings.TrimSpace(coverMIME))
	return ext == ".jpg" || ext == ".jpeg" || ext == ".png" || mime == "image/jpeg" || mime == "image/png"
}

func appendMKVAttachCoverArgs(args []string, coverPath, coverMIME string) []string {
	mime := strings.TrimSpace(coverMIME)
	if mime == "" {
		switch strings.ToLower(filepath.Ext(coverPath)) {
		case ".png":
			mime = "image/png"
		case ".webp":
			mime = "image/webp"
		default:
			mime = "image/jpeg"
		}
	}
	ext := strings.ToLower(filepath.Ext(coverPath))
	if ext == "" {
		ext = ".jpg"
	}
	return append(args,
		"-attach", coverPath,
		"-metadata:s:t", "mimetype="+mime,
		"-metadata:s:t", "filename=cover"+ext,
	)
}

func writeFFConcatListFile(listPath string, segmentPaths []string) error {
	var b strings.Builder
	b.WriteString("ffconcat version 1.0\n")
	for _, seg := range segmentPaths {
		abs, err := filepath.Abs(seg)
		if err != nil {
			return err
		}
		// FFmpeg concat demuxer expects single-quoted paths with embedded single quotes escaped as '\''.
		escaped := strings.ReplaceAll(filepath.ToSlash(abs), "'", `'\''`)
		fmt.Fprintf(&b, "file '%s'\n", escaped)
	}
	return writeFileAtomic(listPath, []byte(b.String()), 0o600)
}

// runFFmpegWithWatchdog runs an external command, draining stdout and stderr concurrently to avoid
// pipe deadlocks, and terminates the process if no output activity occurs within watchdogTimeout.
func runFFmpegWithWatchdog(ctx context.Context, binaryPath string, args []string, watchdogTimeout time.Duration) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if strings.TrimSpace(binaryPath) == "" {
		return errors.New("bilibili ffmpeg: binary path is empty")
	}

	cmdCtx, cancelCmd := context.WithCancel(ctx)
	defer cancelCmd()

	cmd := exec.CommandContext(cmdCtx, binaryPath, args...)
	stdoutPipe, err := cmd.StdoutPipe()
	if err != nil {
		return fmt.Errorf("bilibili ffmpeg: stdout pipe: %w", err)
	}
	stderrPipe, err := cmd.StderrPipe()
	if err != nil {
		return fmt.Errorf("bilibili ffmpeg: stderr pipe: %w", err)
	}

	if err := cmd.Start(); err != nil {
		return fmt.Errorf("bilibili ffmpeg: start: %w", err)
	}

	var (
		lastActivity atomic.Int64
		timedOut     atomic.Bool
		stderrBuf    tailBuffer
		pipeWG       sync.WaitGroup
	)
	lastActivity.Store(time.Now().UnixNano())
	stderrBuf.limit = maxFFmpegStderrBytes

	pipeWG.Add(2)
	go func() {
		defer pipeWG.Done()
		drainWithActivity(stdoutPipe, nil, &lastActivity)
	}()
	go func() {
		defer pipeWG.Done()
		drainWithActivity(stderrPipe, &stderrBuf, &lastActivity)
	}()

	stopWatchdog := startFFmpegWatchdog(cmdCtx, cancelCmd, &lastActivity, &timedOut, watchdogTimeout)
	pipeWG.Wait()
	waitErr := cmd.Wait()
	stopWatchdog()

	if ctx.Err() != nil {
		return ctx.Err()
	}
	if timedOut.Load() {
		return fmt.Errorf("bilibili ffmpeg: process timed out after %s without output activity", watchdogTimeout)
	}
	if waitErr != nil {
		detail := strings.TrimSpace(stderrBuf.String())
		if detail != "" {
			return fmt.Errorf("bilibili ffmpeg failed: %w (%s)", waitErr, detail)
		}
		return fmt.Errorf("bilibili ffmpeg failed: %w", waitErr)
	}
	return nil
}

func startFFmpegWatchdog(
	ctx context.Context,
	cancel context.CancelFunc,
	lastActivity *atomic.Int64,
	timedOut *atomic.Bool,
	timeout time.Duration,
) func() {
	if timeout <= 0 {
		return func() {}
	}
	done := make(chan struct{})
	var once sync.Once
	go func() {
		interval := timeout / 4
		if interval < 15*time.Millisecond {
			interval = 15 * time.Millisecond
		}
		if interval > time.Second {
			interval = time.Second
		}
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-done:
				return
			case <-ctx.Done():
				return
			case now := <-ticker.C:
				if now.Sub(time.Unix(0, lastActivity.Load())) >= timeout {
					timedOut.Store(true)
					cancel()
					return
				}
			}
		}
	}()
	return func() {
		once.Do(func() { close(done) })
	}
}

func drainWithActivity(r io.Reader, dst *tailBuffer, lastActivity *atomic.Int64) {
	buf := make([]byte, 8<<10)
	for {
		n, err := r.Read(buf)
		if n > 0 {
			lastActivity.Store(time.Now().UnixNano())
			if dst != nil {
				dst.Write(buf[:n])
			}
		}
		if err != nil {
			return
		}
	}
}

type tailBuffer struct {
	limit int
	buf   bytes.Buffer
}

func (tb *tailBuffer) Write(p []byte) {
	if tb.limit <= 0 {
		return
	}
	if len(p) >= tb.limit {
		tb.buf.Reset()
		tb.buf.Write(p[len(p)-tb.limit:])
		return
	}
	if tb.buf.Len()+len(p) > tb.limit {
		overflow := tb.buf.Len() + len(p) - tb.limit
		kept := append([]byte(nil), tb.buf.Bytes()[overflow:]...)
		tb.buf.Reset()
		tb.buf.Write(kept)
	}
	tb.buf.Write(p)
}

func (tb *tailBuffer) String() string {
	return tb.buf.String()
}

// runFFmpegToAtomicOutput runs FFmpeg into a same-directory temp file with the same extension as destPath
// and atomically renames it into place on success, removing the temp file on failure/cancel.
func runFFmpegToAtomicOutput(ctx context.Context, ffmpegPath string, spec FFmpegMuxSpec, watchdogTimeout time.Duration) error {
	destPath := spec.OutputPath
	outDir := filepath.Dir(destPath)
	ext := filepath.Ext(destPath)
	if ext == "" {
		ext = ".mp4"
	}
	if err := os.MkdirAll(outDir, 0o755); err != nil {
		return err
	}

	tmp, err := os.CreateTemp(outDir, ".omniclip-ff-*"+ext)
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	_ = tmp.Close()
	cleanup := true
	defer func() {
		if cleanup {
			_ = removeFileWithRetry(tmpPath)
		}
	}()

	spec.OutputPath = tmpPath
	args, err := BuildFFmpegArgs(spec)
	if err != nil {
		return err
	}
	if err := runFFmpegWithWatchdog(ctx, ffmpegPath, args, watchdogTimeout); err != nil {
		return err
	}
	if err := renameAtomicWithRetry(tmpPath, destPath); err != nil {
		return fmt.Errorf("bilibili ffmpeg: commit output: %w", err)
	}
	cleanup = false
	return nil
}

// copyFileAtomic copies srcPath into a same-directory temp file of dstPath, syncs, and renames atomically.
func copyFileAtomic(ctx context.Context, srcPath, dstPath string) error {
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return err
		}
	}
	src, err := os.Open(srcPath)
	if err != nil {
		return err
	}
	defer src.Close()

	outDir := filepath.Dir(dstPath)
	if err := os.MkdirAll(outDir, 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(outDir, ".omniclip-copy-*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = tmp.Close()
			_ = removeFileWithRetry(tmpPath)
		}
	}()

	buf := make([]byte, 256<<10)
	for {
		if ctx != nil {
			if err := ctx.Err(); err != nil {
				return err
			}
		}
		n, readErr := src.Read(buf)
		if n > 0 {
			if _, wErr := tmp.Write(buf[:n]); wErr != nil {
				return wErr
			}
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			return readErr
		}
	}
	if err := tmp.Sync(); err != nil {
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := renameAtomicWithRetry(tmpPath, dstPath); err != nil {
		return err
	}
	cleanup = false
	return nil
}

// muxWithPureGoFMP4 delegates zero-dependency fMP4 file muxing to internal/proxy.MuxFMP4Files.
func muxWithPureGoFMP4(ctx context.Context, videoPath, audioPath, outputPath string) error {
	return proxy.MuxFMP4Files(ctx, videoPath, audioPath, outputPath)
}
