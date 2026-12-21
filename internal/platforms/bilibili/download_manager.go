package bilibili

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"math"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/ZyphrZero/omniclip/internal/contract"
	"github.com/ZyphrZero/omniclip/internal/httpx"
	"github.com/ZyphrZero/omniclip/internal/platforms/bilibili/assets"
	"github.com/ZyphrZero/omniclip/internal/proxy"
	"github.com/ZyphrZero/omniclip/internal/shareurl"
)

const (
	maxTaskPlayURLResolves = 3 // initial resolve + up to 2 Tier 3 URL-expiry re-resolves
)

type managedTask struct {
	task              DownloadTask
	requestedQuality  string
	requestedQN       int
	requestedCodec    string
	requestedAudioID  int
	cdnMirrorFallback bool
	preferMirror      bool
	extras            DownloadExtrasOptions
	workDir           string
	tracks            map[string]*trackTransferState

	// Ephemeral runtime-only fields (NEVER persisted to disk or serialized to JSON).
	ephemeralCookie string
	resolvedMeta    *ResolvedDownloadMedia
	runGen          uint64
	cancel          context.CancelFunc
	doneCh          chan struct{}
	pauseRequested  bool
	deleted         bool
}

func (mt *managedTask) toPersistedRecord() persistedTaskRecord {
	rec := persistedTaskRecord{
		Task:              *mt.task.Clone(),
		RequestedQuality:  mt.requestedQuality,
		RequestedQN:       mt.requestedQN,
		RequestedCodec:    mt.requestedCodec,
		RequestedAudioID:  mt.requestedAudioID,
		CDNMirrorFallback: mt.cdnMirrorFallback,
		PreferMirror:      mt.preferMirror,
		Extras:            mt.extras,
		WorkDir:           mt.workDir,
	}
	if len(mt.tracks) > 0 {
		rec.Tracks = make(map[string]*trackTransferState, len(mt.tracks))
		for k, v := range mt.tracks {
			if v != nil {
				rec.Tracks[k] = v.clone()
			}
		}
	}
	return rec
}

// DownloadManager orchestrates concurrent multi-thread Bilibili media downloads,
// FFmpeg/fMP4 muxing, companion asset generation, and jailed disk persistence.
type DownloadManager struct {
	parser       *Parser
	cfg          DownloadConfig
	store        *downloadStore
	ffmpeg       FFmpegInfo
	probeClient  *httpx.Client
	streamClient *http.Client

	// persistMu serializes snapshot + disk writes in persistState() so tasks.json
	// is always written in strict snapshot order. Lock order: persistMu -> mu (never mu -> persistMu).
	persistMu   sync.Mutex
	mu          sync.RWMutex
	tasks       map[string]*managedTask
	order       []string
	activeCount int
	closed      bool

	mergeSem chan struct{}
	wakeCh   chan struct{}

	shutdownCtx    context.Context
	shutdownCancel context.CancelFunc
	wg             sync.WaitGroup
	closeOnce      sync.Once
}

// NewDownloadManager creates and starts a DownloadManager bound to parser and cfg.
// Any unfinished tasks loaded from `.state/tasks.json` transition cleanly to `paused` for safe resumption.
func NewDownloadManager(parser *Parser, cfg DownloadConfig) (*DownloadManager, error) {
	if parser == nil {
		return nil, contract.ErrInternal("哔哩哔哩解析器未初始化")
	}
	normCfg := normalizeDownloadConfig(cfg)

	store, err := newDownloadStore(normCfg.DownloadDir)
	if err != nil {
		return nil, contract.WrapError(contract.CodeInternalError, "初始化下载目录失败", err)
	}

	baseClient := normCfg.Client
	if baseClient == nil {
		baseClient = parser.Client()
	}
	if baseClient == nil {
		baseClient = httpx.NewDefaultClient()
	}
	probeClient := normCfg.ProbeClient
	if probeClient == nil {
		probeClient = baseClient
	}
	streamClient := newStreamingHTTPClient(baseClient)

	var ffInfo FFmpegInfo
	if !normCfg.DisableFFmpeg {
		ffInfo = DetectFFmpeg(normCfg.FFmpegPath)
	}

	ctx, cancel := context.WithCancel(context.Background())
	m := &DownloadManager{
		parser:         parser,
		cfg:            normCfg,
		store:          store,
		ffmpeg:         ffInfo,
		probeClient:    probeClient,
		streamClient:   streamClient,
		tasks:          make(map[string]*managedTask),
		mergeSem:       make(chan struct{}, normCfg.MergeConcurrency),
		wakeCh:         make(chan struct{}, 1),
		shutdownCtx:    ctx,
		shutdownCancel: cancel,
	}

	if err := m.loadPersistedTasks(); err != nil {
		normCfg.Logger.Warn("failed to load persisted bilibili download tasks", "err", err)
	}

	m.wg.Add(1)
	go m.schedulerLoop()
	return m, nil
}

func (m *DownloadManager) loadPersistedTasks() error {
	st, err := m.store.Load()
	if err != nil || st == nil {
		return err
	}

	nowStr := formatShanghaiTimestamp(time.Now())
	seen := make(map[string]struct{}, len(st.Tasks))
	recByID := make(map[string]persistedTaskRecord, len(st.Tasks))
	for _, rec := range st.Tasks {
		id := strings.TrimSpace(rec.Task.ID)
		if id == "" || !isSafeSinglePathToken(id) {
			continue
		}
		recByID[id] = rec
	}

	orderedIDs := make([]string, 0, len(st.Tasks))
	for _, id := range st.Order {
		if _, ok := recByID[id]; ok {
			if _, dup := seen[id]; !dup {
				seen[id] = struct{}{}
				orderedIDs = append(orderedIDs, id)
			}
		}
	}
	for _, rec := range st.Tasks {
		id := strings.TrimSpace(rec.Task.ID)
		if _, ok := recByID[id]; ok {
			if _, dup := seen[id]; !dup {
				seen[id] = struct{}{}
				orderedIDs = append(orderedIDs, id)
			}
		}
	}

	dirty := false
	for _, id := range orderedIDs {
		rec := recByID[id]
		t := *rec.Task.Clone()
		if t.Status == DownloadStatusQueued || t.Status.isActive() {
			t.Status = DownloadStatusPaused
			t.Stage = DownloadStagePaused
			t.SpeedBytesPerSec = 0
			t.ETASeconds = 0
			t.UpdatedAt = nowStr
			dirty = true
		}
		if t.OutputFile != "" && (t.Status == DownloadStatusCompleted || t.FileReady) {
			abs, resolveErr := m.store.ResolveOutputPath(t.OutputFile, true)
			if resolveErr != nil {
				if t.FileReady {
					t.FileReady = false
					dirty = true
				}
			} else if t.Status == DownloadStatusCompleted {
				if !t.FileReady {
					t.FileReady = true
					dirty = true
				}
			} else if info, statErr := os.Stat(abs); statErr != nil || (t.OutputSize > 0 && info.Size() != t.OutputSize) {
				t.FileReady = false
				dirty = true
			}
		}
		tracks := make(map[string]*trackTransferState, len(rec.Tracks))
		for k, v := range rec.Tracks {
			if v != nil {
				tracks[k] = v.clone()
			}
		}
		workDir := rec.WorkDir
		if workDir == "" || !isSafeSinglePathToken(workDir) {
			workDir = id
		}
		m.tasks[id] = &managedTask{
			task:              t,
			requestedQuality:  rec.RequestedQuality,
			requestedQN:       rec.RequestedQN,
			requestedCodec:    rec.RequestedCodec,
			requestedAudioID:  rec.RequestedAudioID,
			cdnMirrorFallback: rec.CDNMirrorFallback,
			preferMirror:      rec.PreferMirror,
			extras:            rec.Extras,
			workDir:           workDir,
			tracks:            tracks,
		}
		m.order = append(m.order, id)
	}

	if dirty {
		_ = m.persistState()
	}
	return nil
}

// ConfigInfo returns the public capability and configuration snapshot for GET /api/v1/bilibili/downloads/config.
func (m *DownloadManager) ConfigInfo() DownloadConfigInfo {
	if m == nil {
		return DownloadConfigInfo{}
	}
	muxMode := DownloadMuxerFMP4
	if m.ffmpeg.Available {
		muxMode = DownloadMuxerFFmpeg
	}
	return DownloadConfigInfo{
		Enabled:                 true,
		FFmpegAvailable:         m.ffmpeg.Available,
		FFmpegVersion:           m.ffmpeg.Version,
		MuxMode:                 muxMode,
		DefaultThreads:          m.cfg.DefaultThreads,
		MaxThreads:              MaxDownloadThreads,
		ChunkSizeMB:             m.cfg.ChunkSizeMB,
		MaxConcurrency:          m.cfg.MaxConcurrency,
		MergeConcurrency:        m.cfg.MergeConcurrency,
		SpeedLimitKB:            m.cfg.SpeedLimitKB,
		DefaultFilenameTemplate: m.cfg.DefaultFilenameTemplate,
		CDNMirrorFallback:       m.cfg.cdnMirrorFallbackEnabled(),
	}
}

// CreateTasks validates the download request, enqueues one task per URL/ID, persists metadata
// (strictly excluding cookies), and wakes the download scheduler.
func (m *DownloadManager) CreateTasks(ctx context.Context, req CreateDownloadRequest) ([]*DownloadTask, error) {
	if m == nil {
		return nil, contract.ErrInternal("哔哩哔哩下载管理器未初始化")
	}
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return nil, contract.WrapError(contract.CodeGatewayTimeout, "创建下载任务已取消", err)
		}
	}

	norm, err := validateAndNormalizeDownloadRequest(req, m.cfg)
	if err != nil {
		return nil, err
	}

	validatedURLs := make([]string, 0, len(norm.urls))
	for _, raw := range norm.urls {
		cleanURL, vErr := validateBiliDownloadInput(raw)
		if vErr != nil {
			return nil, vErr
		}
		validatedURLs = append(validatedURLs, cleanURL)
	}

	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return nil, contract.ErrInternal("哔哩哔哩下载管理器已关闭")
	}

	nowStr := formatShanghaiTimestamp(time.Now())
	created := make([]*DownloadTask, 0, len(validatedURLs))
	for _, targetURL := range validatedURLs {
		id, idErr := generateDownloadTaskID()
		if idErr != nil {
			m.mu.Unlock()
			return nil, contract.WrapError(contract.CodeInternalError, "生成下载任务 ID 失败", idErr)
		}
		mt := &managedTask{
			task: DownloadTask{
				ID:               id,
				URL:              targetURL,
				Status:           DownloadStatusQueued,
				Stage:            DownloadStageQueued,
				Mode:             norm.mode,
				Container:        norm.container,
				AudioFormat:      norm.audioFormat,
				Quality:          norm.quality,
				QN:               norm.qn,
				Codec:            norm.codec,
				AudioID:          norm.audioID,
				Threads:          norm.threads,
				SpeedLimitKB:     norm.speedLimitKB,
				FilenameTemplate: norm.filenameTemplate,
				Assets:           []DownloadAssetFile{},
				Warnings:         []string{},
				CreatedAt:        nowStr,
				UpdatedAt:        nowStr,
			},
			requestedQuality:  norm.quality,
			requestedQN:       norm.qn,
			requestedCodec:    norm.codec,
			requestedAudioID:  norm.audioID,
			cdnMirrorFallback: norm.cdnMirrorFallback,
			preferMirror:      norm.preferMirror,
			extras:            norm.extras,
			workDir:           id,
			tracks:            make(map[string]*trackTransferState),
			ephemeralCookie:   norm.cookie,
		}
		m.tasks[id] = mt
		m.order = append(m.order, id)
		created = append(created, mt.task.Clone())
	}
	m.mu.Unlock()

	if err := m.persistState(); err != nil {
		m.cfg.Logger.Warn("failed to persist newly created bilibili download tasks", "err", err)
	}
	m.signalScheduler()
	return created, nil
}

// ListTasks returns task snapshots (newest first) matching statusFilter alongside the global DownloadSummary.
func (m *DownloadManager) ListTasks(statusFilter string) ([]*DownloadTask, DownloadSummary) {
	if m == nil {
		return []*DownloadTask{}, DownloadSummary{}
	}
	filter := strings.ToLower(strings.TrimSpace(statusFilter))

	m.mu.RLock()
	defer m.mu.RUnlock()

	var summary DownloadSummary
	out := make([]*DownloadTask, 0, len(m.order))

	for i := len(m.order) - 1; i >= 0; i-- {
		mt, ok := m.tasks[m.order[i]]
		if !ok {
			continue
		}
		st := mt.task.Status
		summary.Total++
		switch {
		case st == DownloadStatusQueued:
			summary.Queued++
		case st.isActive():
			summary.Active++
		case st == DownloadStatusPaused:
			summary.Paused++
		case st == DownloadStatusCompleted:
			summary.Completed++
		case st == DownloadStatusFailed:
			summary.Failed++
		}

		if matchesStatusFilter(st, filter) {
			out = append(out, mt.task.Clone())
		}
	}
	return out, summary
}

func matchesStatusFilter(st DownloadStatus, filter string) bool {
	if filter == "" || filter == "all" {
		return true
	}
	if filter == "active" {
		return st.isActive()
	}
	return string(st) == filter
}

// GetTask returns a snapshot of a single download task or a 404 AppError if not found.
func (m *DownloadManager) GetTask(id string) (*DownloadTask, error) {
	if m == nil {
		return nil, contract.ErrInternal("哔哩哔哩下载管理器未初始化")
	}
	cleanID := strings.TrimSpace(id)
	m.mu.RLock()
	mt, ok := m.tasks[cleanID]
	var snap *DownloadTask
	if ok {
		snap = mt.task.Clone()
	}
	m.mu.RUnlock()
	if !ok {
		return nil, contract.ErrNotFound("未找到指定的哔哩哔哩下载任务")
	}
	return snap, nil
}

// PauseTask pauses a queued or active task, preserving chunk offsets and `.part` files for instant resumption.
func (m *DownloadManager) PauseTask(id string) (*DownloadTask, error) {
	if m == nil {
		return nil, contract.ErrInternal("哔哩哔哩下载管理器未初始化")
	}
	cleanID := strings.TrimSpace(id)

	m.mu.Lock()
	mt, ok := m.tasks[cleanID]
	if !ok {
		m.mu.Unlock()
		return nil, contract.ErrNotFound("未找到指定的哔哩哔哩下载任务")
	}
	switch mt.task.Status {
	case DownloadStatusCompleted, DownloadStatusFailed:
		m.mu.Unlock()
		return nil, contract.ErrBadRequest("已完成或已失败的任务无法暂停")
	case DownloadStatusPaused:
		snap := mt.task.Clone()
		m.mu.Unlock()
		return snap, nil
	}

	mt.pauseRequested = true
	cancel := mt.cancel
	doneCh := mt.doneCh
	mt.task.Status = DownloadStatusPaused
	mt.task.Stage = DownloadStagePaused
	mt.task.SpeedBytesPerSec = 0
	mt.task.ETASeconds = 0
	mt.task.UpdatedAt = formatShanghaiTimestamp(time.Now())
	m.mu.Unlock()

	if cancel != nil {
		cancel()
	}
	if doneCh != nil {
		<-doneCh
	}

	m.mu.RLock()
	var snap *DownloadTask
	if cur, exists := m.tasks[cleanID]; exists {
		snap = cur.task.Clone()
	}
	m.mu.RUnlock()

	_ = m.persistState()
	if snap == nil {
		return nil, contract.ErrNotFound("未找到指定的哔哩哔哩下载任务")
	}
	return snap, nil
}

// ResumeTask resumes a paused or failed task (optionally supplying a fresh in-memory cookie)
// and re-enqueues it onto the scheduler from persisted chunk offsets.
func (m *DownloadManager) ResumeTask(id string, cookie string) (*DownloadTask, error) {
	if m == nil {
		return nil, contract.ErrInternal("哔哩哔哩下载管理器未初始化")
	}
	cleanID := strings.TrimSpace(id)
	trimmedCookie := strings.TrimSpace(cookie)

	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return nil, contract.ErrInternal("哔哩哔哩下载管理器已关闭")
	}
	mt, ok := m.tasks[cleanID]
	if !ok {
		m.mu.Unlock()
		return nil, contract.ErrNotFound("未找到指定的哔哩哔哩下载任务")
	}
	if mt.task.Status == DownloadStatusCompleted {
		m.mu.Unlock()
		return nil, contract.ErrBadRequest("该下载任务已完成，无需恢复")
	}
	if trimmedCookie != "" {
		mt.ephemeralCookie = trimmedCookie
	}
	if mt.task.Status == DownloadStatusQueued || mt.task.Status.isActive() {
		snap := mt.task.Clone()
		m.mu.Unlock()
		return snap, nil
	}
	// If a previous worker is still unwinding from a concurrent pause, wait for it outside lock first.
	prevDone := mt.doneCh
	for prevDone != nil {
		m.mu.Unlock()
		<-prevDone
		m.mu.Lock()
		if m.closed {
			m.mu.Unlock()
			return nil, contract.ErrInternal("哔哩哔哩下载管理器已关闭")
		}
		mt, ok = m.tasks[cleanID]
		if !ok || mt.deleted {
			m.mu.Unlock()
			return nil, contract.ErrNotFound("未找到指定的哔哩哔哩下载任务")
		}
		if mt.task.Status == DownloadStatusCompleted {
			m.mu.Unlock()
			return nil, contract.ErrBadRequest("该下载任务已完成，无需恢复")
		}
		if trimmedCookie != "" {
			mt.ephemeralCookie = trimmedCookie
		}
		if mt.task.Status == DownloadStatusQueued || mt.task.Status.isActive() {
			snap := mt.task.Clone()
			m.mu.Unlock()
			return snap, nil
		}
		prevDone = mt.doneCh
	}

	mt.pauseRequested = false
	mt.task.Status = DownloadStatusQueued
	mt.task.Stage = DownloadStageQueued
	mt.task.Error = ""
	mt.task.SpeedBytesPerSec = 0
	mt.task.ETASeconds = 0
	mt.task.UpdatedAt = formatShanghaiTimestamp(time.Now())
	snap := mt.task.Clone()
	m.mu.Unlock()

	_ = m.persistState()
	m.signalScheduler()
	return snap, nil
}

// DeleteTask cancels and removes a task, cleans up its temporary `.part` working directory,
// and optionally removes its completed output file and companion assets inside the jailed DownloadDir.
func (m *DownloadManager) DeleteTask(id string, deleteFiles bool) (bool, error) {
	if m == nil {
		return false, contract.ErrInternal("哔哩哔哩下载管理器未初始化")
	}
	cleanID := strings.TrimSpace(id)

	m.mu.Lock()
	mt, ok := m.tasks[cleanID]
	if !ok {
		m.mu.Unlock()
		return false, contract.ErrNotFound("未找到指定的哔哩哔哩下载任务")
	}
	mt.deleted = true
	mt.ephemeralCookie = ""
	mt.resolvedMeta = nil
	cancel := mt.cancel
	doneCh := mt.doneCh
	workDir := mt.workDir
	outputFile := mt.task.OutputFile
	assetCopies := make([]DownloadAssetFile, len(mt.task.Assets))
	copy(assetCopies, mt.task.Assets)

	delete(m.tasks, cleanID)
	m.order = slices.DeleteFunc(m.order, func(s string) bool { return s == cleanID })
	m.mu.Unlock()

	// Cancel and wait for any active goroutine to close file handles before deleting files (critical on Windows).
	if cancel != nil {
		cancel()
	}
	if doneCh != nil {
		<-doneCh
	}

	_ = m.store.RemoveTaskWorkDir(workDir)

	filesRemoved := false
	if deleteFiles {
		if outputFile != "" {
			if abs, err := m.store.ResolveOutputPath(outputFile, true); err == nil {
				if rmErr := removeFileWithRetry(abs); rmErr == nil {
					filesRemoved = true
				}
			}
		}
		for _, a := range assetCopies {
			if a.Name == "" {
				continue
			}
			if abs, err := m.store.ResolveOutputPath(a.Name, true); err == nil {
				if rmErr := removeFileWithRetry(abs); rmErr == nil {
					filesRemoved = true
				}
			}
		}
	}

	_ = m.persistState()
	m.signalScheduler()
	return filesRemoved, nil
}

// ResolveTaskFile resolves a task's primary output file (when assetName == "") or a listed companion asset
// to a verified, jailed regular file path inside DownloadDir. Path traversal and symlinks are strictly rejected.
func (m *DownloadManager) ResolveTaskFile(id string, assetName string) (absPath string, downloadName string, contentType string, err error) {
	if m == nil {
		return "", "", "", contract.ErrInternal("哔哩哔哩下载管理器未初始化")
	}
	cleanID := strings.TrimSpace(id)
	trimmedAsset := strings.TrimSpace(assetName)

	m.mu.RLock()
	mt, ok := m.tasks[cleanID]
	if !ok {
		m.mu.RUnlock()
		return "", "", "", contract.ErrNotFound("未找到指定的哔哩哔哩下载任务")
	}
	snap := mt.task.Clone()
	m.mu.RUnlock()

	if trimmedAsset == "" {
		if snap.Status != DownloadStatusCompleted || !snap.FileReady || snap.OutputFile == "" {
			return "", "", "", contract.ErrNotFound("下载成品文件尚未就绪")
		}
		abs, jErr := m.store.ResolveOutputPath(snap.OutputFile, true)
		if jErr != nil {
			return "", "", "", contract.ErrNotFound("下载成品文件不存在或已被移除")
		}
		return abs, snap.OutputFile, detectDownloadContentType(snap.OutputFile), nil
	}

	if !isSafeSinglePathToken(trimmedAsset) || strings.HasPrefix(trimmedAsset, ".") {
		return "", "", "", contract.ErrBadRequest("非法的附属资源文件名")
	}

	var matchedName string
	for _, a := range snap.Assets {
		if a.Name == trimmedAsset {
			matchedName = a.Name
			break
		}
	}
	if matchedName == "" {
		return "", "", "", contract.ErrNotFound("未找到指定的附属资源文件")
	}

	abs, jErr := m.store.ResolveOutputPath(matchedName, true)
	if jErr != nil {
		return "", "", "", contract.ErrNotFound("附属资源文件不存在或已被移除")
	}
	return abs, matchedName, detectDownloadContentType(matchedName), nil
}

// Close gracefully cancels active downloads, waits for workers to flush chunk offsets and close files,
// and writes the final `.state/tasks.json` snapshot.
func (m *DownloadManager) Close() error {
	if m == nil {
		return nil
	}
	var persistErr error
	m.closeOnce.Do(func() {
		m.mu.Lock()
		m.closed = true
		var cancels []context.CancelFunc
		for _, mt := range m.tasks {
			if mt.cancel != nil {
				cancels = append(cancels, mt.cancel)
			}
			mt.ephemeralCookie = ""
			mt.resolvedMeta = nil
		}
		m.mu.Unlock()

		m.shutdownCancel()
		for _, c := range cancels {
			c()
		}
		m.wg.Wait()

		// Mark any remaining queued/active tasks paused cleanly on shutdown.
		nowStr := formatShanghaiTimestamp(time.Now())
		m.mu.Lock()
		for _, mt := range m.tasks {
			if mt.task.Status == DownloadStatusQueued || mt.task.Status.isActive() {
				mt.task.Status = DownloadStatusPaused
				mt.task.Stage = DownloadStagePaused
				mt.task.SpeedBytesPerSec = 0
				mt.task.ETASeconds = 0
				mt.task.UpdatedAt = nowStr
			}
		}
		m.mu.Unlock()

		persistErr = m.persistState()
	})
	return persistErr
}

func (m *DownloadManager) signalScheduler() {
	select {
	case m.wakeCh <- struct{}{}:
	default:
	}
}

func (m *DownloadManager) schedulerLoop() {
	defer m.wg.Done()
	for {
		m.dispatchQueuedTasks()
		select {
		case <-m.shutdownCtx.Done():
			return
		case <-m.wakeCh:
		}
	}
}

func (m *DownloadManager) dispatchQueuedTasks() {
	type launchItem struct {
		id     string
		gen    uint64
		ctx    context.Context
		doneCh chan struct{}
	}
	var toLaunch []launchItem

	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return
	}
	for _, id := range m.order {
		if m.activeCount >= m.cfg.MaxConcurrency {
			break
		}
		mt, ok := m.tasks[id]
		if !ok || mt.deleted || mt.pauseRequested || mt.task.Status != DownloadStatusQueued || mt.doneCh != nil {
			continue
		}
		taskCtx, taskCancel := context.WithCancel(m.shutdownCtx)
		doneCh := make(chan struct{})
		mt.runGen++
		gen := mt.runGen
		mt.cancel = taskCancel
		mt.doneCh = doneCh
		mt.task.Status = DownloadStatusResolving
		mt.task.Stage = DownloadStageResolving
		mt.task.Error = ""
		mt.task.UpdatedAt = formatShanghaiTimestamp(time.Now())
		m.activeCount++
		toLaunch = append(toLaunch, launchItem{id: id, gen: gen, ctx: taskCtx, doneCh: doneCh})
	}
	m.mu.Unlock()

	if len(toLaunch) > 0 {
		_ = m.persistState()
	}
	for _, item := range toLaunch {
		m.wg.Add(1)
		go m.runTaskWorker(item.id, item.gen, item.ctx, item.doneCh)
	}
}

func (m *DownloadManager) runTaskWorker(taskID string, gen uint64, taskCtx context.Context, doneCh chan struct{}) {
	defer func() {
		m.mu.Lock()
		if mt, ok := m.tasks[taskID]; ok && mt.runGen == gen {
			if mt.cancel != nil {
				mt.cancel()
				mt.cancel = nil
			}
			mt.doneCh = nil
		}
		if m.activeCount > 0 {
			m.activeCount--
		}
		m.mu.Unlock()

		close(doneCh)
		m.signalScheduler()
		m.wg.Done()
	}()

	err := m.executeTask(taskCtx, taskID)

	m.mu.Lock()
	mt, exists := m.tasks[taskID]
	if !exists || mt.deleted || mt.runGen != gen {
		m.mu.Unlock()
		return
	}

	nowStr := formatShanghaiTimestamp(time.Now())
	if err == nil {
		mt.ephemeralCookie = ""
		mt.resolvedMeta = nil
		mt.task.Status = DownloadStatusCompleted
		mt.task.Stage = DownloadStageDone
		mt.task.Progress = 100
		mt.task.SpeedBytesPerSec = 0
		mt.task.ETASeconds = 0
		mt.task.Error = ""
		mt.task.CompletedAt = nowStr
		mt.task.UpdatedAt = nowStr
	} else if mt.pauseRequested || (errors.Is(err, context.Canceled) && m.shutdownCtx.Err() != nil) {
		mt.task.Status = DownloadStatusPaused
		mt.task.Stage = DownloadStagePaused
		mt.task.SpeedBytesPerSec = 0
		mt.task.ETASeconds = 0
		mt.task.UpdatedAt = nowStr
	} else {
		mt.ephemeralCookie = ""
		mt.resolvedMeta = nil
		mt.task.Status = DownloadStatusFailed
		mt.task.Stage = DownloadStageFailed
		mt.task.SpeedBytesPerSec = 0
		mt.task.ETASeconds = 0
		mt.task.Error = sanitizeDownloadError(err, m.store.RootDir())
		mt.task.UpdatedAt = nowStr
	}
	m.mu.Unlock()

	_ = m.persistState()
}

func (m *DownloadManager) executeTask(ctx context.Context, taskID string) error {
	snapshot, ok := m.snapshotTaskExecConfig(taskID)
	if !ok {
		return context.Canceled
	}

	workDirAbs, err := m.store.EnsureTaskWorkDir(snapshot.workDir)
	if err != nil {
		return err
	}

	// Check whether primary media muxing already completed before a pause/shutdown in DownloadStatusAssets.
	reusePrimaryOutput := false
	if snapshot.fileReady && snapshot.outputFile != "" {
		if absOut, resolveErr := m.store.ResolveOutputPath(snapshot.outputFile, true); resolveErr == nil {
			if info, statErr := os.Stat(absOut); statErr == nil && info.Mode().IsRegular() && snapshot.outputSize > 0 && info.Size() == snapshot.outputSize {
				reusePrimaryOutput = true
			}
		}
	}

	// Clean up any partial sidecar files from an interrupted assets pass so resuming never duplicates
	// mt.task.Assets entries or collides with stale sidecar filenames.
	if len(snapshot.existingAssets) > 0 || (!reusePrimaryOutput && (snapshot.fileReady || snapshot.outputFile != "")) {
		for _, a := range snapshot.existingAssets {
			if a.Name == "" || a.Name == snapshot.outputFile {
				continue
			}
			if absAsset, resolveErr := m.store.ResolveOutputPath(a.Name, true); resolveErr == nil {
				_ = removeFileWithRetry(absAsset)
			}
		}
		if !reusePrimaryOutput && snapshot.outputFile != "" {
			if absOut, resolveErr := m.store.ResolveOutputPath(snapshot.outputFile, true); resolveErr == nil {
				_ = removeFileWithRetry(absOut)
			}
		}
		m.updateTaskState(taskID, func(mt *managedTask) {
			mt.task.Assets = []DownloadAssetFile{}
			if !reusePrimaryOutput {
				mt.task.FileReady = false
				mt.task.OutputFile = ""
				mt.task.OutputSize = 0
				mt.task.Muxer = ""
				mt.resolvedMeta = nil
			}
		})
		_ = m.persistState()
	}

	if reusePrimaryOutput {
		return m.executeAssetsOnlyResume(ctx, taskID, snapshot, workDirAbs)
	}

	limiter := NewSpeedLimiter(snapshot.speedLimitKB * 1024)
	speedTracker := NewSpeedTracker()

	var (
		progMu        sync.Mutex
		resolved      *ResolvedDownloadMedia
		videoPartPath string
		audioPartPath string
		durlPartPaths []string
		activeAudio   *ResolvedStream
		videoSize     int64
		audioSize     int64
		durlSizes     []int64
	)

	// Tier 3 retry loop: re-resolves fresh playurl streams if all CDN candidates report expired signed URLs.
	for resolveAttempt := 0; resolveAttempt < maxTaskPlayURLResolves; resolveAttempt++ {
		if err := ctx.Err(); err != nil {
			return err
		}

		m.updateTaskState(taskID, func(mt *managedTask) {
			mt.task.Status = DownloadStatusResolving
			mt.task.Stage = DownloadStageResolving
			mt.task.SpeedBytesPerSec = 0
			mt.task.ETASeconds = 0
		})

		cdnOpts := CDNOptions{
			EnableMirrorFallback: snapshot.cdnMirrorFallback,
			PreferMirror:         snapshot.preferMirror,
		}
		qStr := snapshot.requestedQuality
		if snapshot.requestedQN > 0 {
			qStr = strconv.Itoa(snapshot.requestedQN)
		}
		rm, resolveErr := m.parser.ResolveMediaForDownload(ctx, snapshot.rawURL, DownloadResolveOptions{
			Cookie:       snapshot.cookie,
			Quality:      qStr,
			Codec:        snapshot.requestedCodec,
			AudioQuality: snapshot.requestedAudioID,
			CDN:          &cdnOpts,
			ProbeStreams: false,
		})
		if resolveErr != nil {
			return resolveErr
		}
		resolved = rm

		// Record resolved metadata onto task DTO.
		cachedMeta := cloneResolvedMediaWithoutCookie(rm)
		m.updateTaskState(taskID, func(mt *managedTask) {
			mt.resolvedMeta = cachedMeta
			mt.task.ContentType = string(rm.ContentType)
			mt.task.Title = rm.Title
			mt.task.Part = rm.Part
			mt.task.Author = rm.Author
			mt.task.BVID = rm.BVID
			mt.task.AID = rm.AID
			mt.task.CID = rm.CID
			mt.task.EPID = rm.EPID
			mt.task.Page = rm.Page
			mt.task.TotalPages = rm.TotalPages
			mt.task.CoverURL = rm.CoverURL
			mt.task.Quality = rm.Quality
			mt.task.QN = rm.QualityID
			mt.task.Codec = rm.Codec
			if rm.Audio != nil {
				mt.task.AudioID = rm.Audio.ID
			}
		})
		_ = m.persistState()

		// Determine required tracks based on mode & stream_mode.
		downloadErr := func() error {
			m.updateTaskState(taskID, func(mt *managedTask) {
				mt.task.Status = DownloadStatusDownloading
			})

			switch {
			case rm.StreamMode == "dash":
				needVideo := snapshot.mode == DownloadModeVideoAudio || snapshot.mode == DownloadModeVideoOnly
				needAudio := snapshot.mode == DownloadModeVideoAudio || snapshot.mode == DownloadModeAudioOnly

				if needVideo && (rm.Video == nil || len(rm.Video.Candidates) == 0) {
					return contract.ErrNotFound("未找到可下载的 DASH 视频流")
				}
				if needAudio && (rm.Audio == nil || len(rm.Audio.Candidates) == 0) {
					if snapshot.mode == DownloadModeAudioOnly {
						return contract.ErrNotFound("当前视频未提供可下载的独立 DASH 音频流")
					}
					// Silent video edge case: degrade gracefully to video-only with warning.
					m.appendTaskWarning(taskID, "当前视频未提供独立音轨，已自动切换为仅视频下载")
					needAudio = false
				}

				if needVideo {
					videoPartPath = filepath.Join(workDirAbs, "video.m4s.part")
					m.updateTaskState(taskID, func(mt *managedTask) {
						mt.task.Stage = DownloadStageVideo
					})
					speedTracker.Reset(m.getTaskTrackDownloaded(taskID, "video"))
					vRes, vErr := downloadStreamWithIntegrity(ctx, streamDownloadRequest{
						PartPath:         videoPartPath,
						Candidates:       rm.Video.Candidates,
						Referer:          rm.Referer,
						Threads:          snapshot.threads,
						ChunkSize:        m.cfg.ChunkSizeBytes,
						HostHealth:       m.parser.HostHealth(),
						SpeedLimiter:     limiter,
						ProbeClient:      m.probeClient,
						StreamClient:     m.streamClient,
						RetryBaseDelay:   m.cfg.RetryBaseDelay,
						ReadStallTimeout: m.cfg.ReadStallTimeout,
						ExistingState:    m.getTaskTrackState(taskID, "video"),
						OnProgress: func(done, total int64, host string) {
							progMu.Lock()
							videoSize = total
							effTotal := total + audioSize
							progMu.Unlock()
							m.reportTaskProgress(taskID, done, effTotal, host, speedTracker)
						},
						OnPersist: func(st *trackTransferState) {
							m.saveTaskTrackState(taskID, "video", st)
						},
					})
					if vErr != nil {
						return vErr
					}
					progMu.Lock()
					videoSize = vRes.TotalBytes
					progMu.Unlock()
				}

				if needAudio {
					activeAudio = rm.Audio
					audioPartPath = filepath.Join(workDirAbs, "audio.m4s.part")
					m.updateTaskState(taskID, func(mt *managedTask) {
						mt.task.Stage = DownloadStageAudio
					})
					progMu.Lock()
					baseDone := videoSize
					progMu.Unlock()
					speedTracker.Reset(baseDone + m.getTaskTrackDownloaded(taskID, "audio"))
					aRes, aErr := downloadStreamWithIntegrity(ctx, streamDownloadRequest{
						PartPath:         audioPartPath,
						Candidates:       activeAudio.Candidates,
						Referer:          rm.Referer,
						Threads:          snapshot.threads,
						ChunkSize:        m.cfg.ChunkSizeBytes,
						HostHealth:       m.parser.HostHealth(),
						SpeedLimiter:     limiter,
						ProbeClient:      m.probeClient,
						StreamClient:     m.streamClient,
						RetryBaseDelay:   m.cfg.RetryBaseDelay,
						ReadStallTimeout: m.cfg.ReadStallTimeout,
						ExistingState:    m.getTaskTrackState(taskID, "audio"),
						OnProgress: func(done, total int64, host string) {
							progMu.Lock()
							audioSize = total
							progMu.Unlock()
							m.reportTaskProgress(taskID, baseDone+done, baseDone+total, host, speedTracker)
						},
						OnPersist: func(st *trackTransferState) {
							m.saveTaskTrackState(taskID, "audio", st)
						},
					})
					if aErr != nil {
						return aErr
					}
					progMu.Lock()
					audioSize = aRes.TotalBytes
					progMu.Unlock()
				}
				return nil

			case len(rm.DurlSegments) > 0:
				durlPartPaths = make([]string, len(rm.DurlSegments))
				durlSizes = make([]int64, len(rm.DurlSegments))
				var sumKnown int64
				for i, seg := range rm.DurlSegments {
					if seg.Size > 0 {
						durlSizes[i] = seg.Size
						sumKnown += seg.Size
					}
				}
				var completedPrev int64
				for i, seg := range rm.DurlSegments {
					segIdx := i
					prevBase := completedPrev
					trackKey := fmt.Sprintf("durl_%d", segIdx)
					partPath := filepath.Join(workDirAbs, fmt.Sprintf("seg_%03d.part", segIdx))
					durlPartPaths[segIdx] = partPath
					m.updateTaskState(taskID, func(mt *managedTask) {
						mt.task.Stage = DownloadStageVideo
					})
					speedTracker.Reset(prevBase + m.getTaskTrackDownloaded(taskID, trackKey))
					sRes, sErr := downloadStreamWithIntegrity(ctx, streamDownloadRequest{
						PartPath:         partPath,
						Candidates:       seg.Candidates,
						Referer:          rm.Referer,
						Threads:          snapshot.threads,
						ChunkSize:        m.cfg.ChunkSizeBytes,
						HostHealth:       m.parser.HostHealth(),
						SpeedLimiter:     limiter,
						ProbeClient:      m.probeClient,
						StreamClient:     m.streamClient,
						RetryBaseDelay:   m.cfg.RetryBaseDelay,
						ReadStallTimeout: m.cfg.ReadStallTimeout,
						ExistingState:    m.getTaskTrackState(taskID, trackKey),
						OnProgress: func(done, total int64, host string) {
							progMu.Lock()
							if total > durlSizes[segIdx] {
								sumKnown += total - durlSizes[segIdx]
								durlSizes[segIdx] = total
							}
							effTotal := sumKnown
							progMu.Unlock()
							if effTotal < prevBase+total {
								effTotal = prevBase + total
							}
							m.reportTaskProgress(taskID, prevBase+done, effTotal, host, speedTracker)
						},
						OnPersist: func(st *trackTransferState) {
							m.saveTaskTrackState(taskID, trackKey, st)
						},
					})
					if sErr != nil {
						return sErr
					}
					progMu.Lock()
					if sRes.TotalBytes > durlSizes[segIdx] {
						sumKnown += sRes.TotalBytes - durlSizes[segIdx]
						durlSizes[segIdx] = sRes.TotalBytes
					}
					progMu.Unlock()
					completedPrev += sRes.TotalBytes
				}
				return nil

			default:
				return contract.ErrNotFound("无法获取哔哩哔哩可下载媒体流")
			}
		}()

		if downloadErr == nil {
			break
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if errors.Is(downloadErr, ErrStreamURLExpired) && resolveAttempt+1 < maxTaskPlayURLResolves {
			m.appendTaskWarning(taskID, "媒体直链签名已过期，正在自动刷新并断点续传")
			continue
		}
		return downloadErr
	}

	if resolved == nil {
		return contract.ErrInternal("未能解析哔哩哔哩视频信息")
	}

	// Render safe output filename stem via Bili23 template engine.
	renderedStem := assets.RenderFilename(snapshot.filenameTemplate, buildTemplateVars(resolved))
	videoMeta := buildAssetsVideoMetadata(resolved)

	// Pre-merge asset preparation (fetch PlayerV2 once if subtitles or chapters requested; fetch cover if cover or embed_cover requested).
	var (
		playerV2      *assets.PlayerV2Data
		tempCoverPath string
		tempCoverMIME string
		tempFFMeta    string
	)
	if (snapshot.extras.Subtitles || snapshot.extras.Chapters) && resolved.CID > 0 && (resolved.BVID != "" || resolved.AID > 0) {
		p2, p2Err := assets.FetchPlayerV2(ctx, m.probeClient, assets.PlayerV2Request{
			BVID:   resolved.BVID,
			AID:    resolved.AID,
			CID:    resolved.CID,
			EPID:   resolved.EPID,
			Cookie: resolved.Cookie,
		}, m.parser.SignWBI)
		if p2Err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			m.appendTaskWarning(taskID, "获取字幕/章节列表失败（已跳过）："+sanitizeDownloadError(p2Err, m.store.RootDir()))
		} else {
			playerV2 = p2
		}
	}

	if (snapshot.extras.Cover || snapshot.extras.EmbedCover) && resolved.CoverURL != "" {
		cPath, cMIME, cErr := assets.DownloadCover(ctx, m.probeClient, resolved.CoverURL, filepath.Join(workDirAbs, "cover"))
		if cErr != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			m.appendTaskWarning(taskID, "封面下载失败（已跳过）："+sanitizeDownloadError(cErr, m.store.RootDir()))
		} else {
			tempCoverPath = cPath
			tempCoverMIME = cMIME
		}
	}

	if snapshot.extras.Chapters && playerV2 != nil && len(playerV2.Chapters) > 0 {
		ffmetaContent := assets.FormatFFMetadata(videoMeta, playerV2.Chapters)
		metaFile := filepath.Join(workDirAbs, "ffmetadata.txt")
		if wErr := writeFileAtomic(metaFile, []byte(ffmetaContent), 0o600); wErr == nil {
			tempFFMeta = metaFile
		} else {
			m.appendTaskWarning(taskID, "写入章节元数据临时文件失败（已跳过）")
		}
	}

	// Stage 3: Merging / Remuxing (bounded by MergeConcurrency semaphore).
	m.updateTaskState(taskID, func(mt *managedTask) {
		mt.task.Status = DownloadStatusMerging
		mt.task.Stage = DownloadStageMerging
		mt.task.SpeedBytesPerSec = 0
		mt.task.ETASeconds = 0
	})
	_ = m.persistState()

	select {
	case m.mergeSem <- struct{}{}:
	case <-ctx.Done():
		return ctx.Err()
	}

	outputBasename, outputAbsPath, usedMuxer, mergeErr := m.performMergeOrOutput(
		ctx,
		taskID,
		snapshot,
		resolved,
		activeAudio,
		workDirAbs,
		renderedStem,
		videoPartPath,
		audioPartPath,
		durlPartPaths,
		tempFFMeta,
		tempCoverPath,
		tempCoverMIME,
		limiter,
		speedTracker,
		videoSize,
	)
	<-m.mergeSem
	if mergeErr != nil {
		return mergeErr
	}

	var outputSize int64
	if info, statErr := os.Stat(outputAbsPath); statErr == nil {
		outputSize = info.Size()
	}

	outputStem := strings.TrimSuffix(outputBasename, filepath.Ext(outputBasename))
	m.updateTaskState(taskID, func(mt *managedTask) {
		mt.task.Muxer = usedMuxer
		mt.task.OutputFile = outputBasename
		mt.task.OutputSize = outputSize
		mt.task.FileReady = true
	})
	_ = m.persistState()

	// Stage 4: Companion assets pipeline (strictly non-fatal graceful degradation!).
	if hasAnyExternalAssetRequested(snapshot.extras, m.ffmpeg.Available) {
		m.updateTaskState(taskID, func(mt *managedTask) {
			mt.task.Status = DownloadStatusAssets
			mt.task.Stage = DownloadStageAssets
		})
		_ = m.persistState()

		if err := m.runAssetsPipeline(
			ctx,
			taskID,
			snapshot.extras,
			resolved,
			videoMeta,
			playerV2,
			outputStem,
			tempCoverPath,
		); err != nil && ctx.Err() != nil {
			return ctx.Err()
		}
	}

	// Clean up per-task temporary working directory now that final output & assets are safely committed.
	_ = m.store.RemoveTaskWorkDir(snapshot.workDir)
	return nil
}

func (m *DownloadManager) executeAssetsOnlyResume(
	ctx context.Context,
	taskID string,
	snapshot taskExecSnapshot,
	workDirAbs string,
) error {
	if err := ctx.Err(); err != nil {
		return err
	}

	if hasAnyExternalAssetRequested(snapshot.extras, m.ffmpeg.Available) {
		m.updateTaskState(taskID, func(mt *managedTask) {
			mt.task.Status = DownloadStatusAssets
			mt.task.Stage = DownloadStageAssets
			mt.task.SpeedBytesPerSec = 0
			mt.task.ETASeconds = 0
		})
		_ = m.persistState()

		resolved := snapshot.resolvedMeta
		if resolved != nil {
			resolved.Cookie = m.parser.ResolveCookie(snapshot.cookie)
		} else {
			cdnOpts := CDNOptions{
				EnableMirrorFallback: snapshot.cdnMirrorFallback,
				PreferMirror:         snapshot.preferMirror,
			}
			qStr := snapshot.requestedQuality
			if snapshot.requestedQN > 0 {
				qStr = strconv.Itoa(snapshot.requestedQN)
			}
			rm, resolveErr := m.parser.ResolveMediaForDownload(ctx, snapshot.rawURL, DownloadResolveOptions{
				Cookie:       snapshot.cookie,
				Quality:      qStr,
				Codec:        snapshot.requestedCodec,
				AudioQuality: snapshot.requestedAudioID,
				CDN:          &cdnOpts,
				ProbeStreams: false,
			})
			if resolveErr != nil {
				return resolveErr
			}
			resolved = rm
			cachedMeta := cloneResolvedMediaWithoutCookie(rm)
			m.updateTaskState(taskID, func(mt *managedTask) {
				mt.resolvedMeta = cachedMeta
			})
		}

		videoMeta := buildAssetsVideoMetadata(resolved)
		outputStem := strings.TrimSuffix(snapshot.outputFile, filepath.Ext(snapshot.outputFile))

		var (
			playerV2      *assets.PlayerV2Data
			tempCoverPath string
		)
		if (snapshot.extras.Subtitles || (snapshot.extras.Chapters && !m.ffmpeg.Available)) && resolved.CID > 0 && (resolved.BVID != "" || resolved.AID > 0) {
			p2, p2Err := assets.FetchPlayerV2(ctx, m.probeClient, assets.PlayerV2Request{
				BVID:   resolved.BVID,
				AID:    resolved.AID,
				CID:    resolved.CID,
				EPID:   resolved.EPID,
				Cookie: resolved.Cookie,
			}, m.parser.SignWBI)
			if p2Err != nil {
				if ctx.Err() != nil {
					return ctx.Err()
				}
				m.appendTaskWarning(taskID, "获取字幕/章节列表失败（已跳过）："+sanitizeDownloadError(p2Err, m.store.RootDir()))
			} else {
				playerV2 = p2
			}
		}

		if snapshot.extras.Cover && resolved.CoverURL != "" {
			cPath, _, cErr := assets.DownloadCover(ctx, m.probeClient, resolved.CoverURL, filepath.Join(workDirAbs, "cover"))
			if cErr != nil {
				if ctx.Err() != nil {
					return ctx.Err()
				}
				m.appendTaskWarning(taskID, "封面下载失败（已跳过）："+sanitizeDownloadError(cErr, m.store.RootDir()))
			} else {
				tempCoverPath = cPath
			}
		}

		if err := m.runAssetsPipeline(
			ctx,
			taskID,
			snapshot.extras,
			resolved,
			videoMeta,
			playerV2,
			outputStem,
			tempCoverPath,
		); err != nil && ctx.Err() != nil {
			return ctx.Err()
		}
	}

	_ = m.store.RemoveTaskWorkDir(snapshot.workDir)
	return nil
}

func (m *DownloadManager) performMergeOrOutput(
	ctx context.Context,
	taskID string,
	snapshot taskExecSnapshot,
	rm *ResolvedDownloadMedia,
	activeAudio *ResolvedStream,
	workDirAbs string,
	renderedStem string,
	videoPartPath string,
	audioPartPath string,
	durlPartPaths []string,
	tempFFMeta string,
	tempCoverPath string,
	tempCoverMIME string,
	limiter *SpeedLimiter,
	speedTracker *SpeedTracker,
	videoSize int64,
) (outputBasename string, outputAbsPath string, muxer string, err error) {
	embedCoverPath := ""
	if snapshot.extras.EmbedCover && tempCoverPath != "" {
		embedCoverPath = tempCoverPath
	}

	// Progressive durl path
	if rm.StreamMode == "progressive" && len(durlPartPaths) > 0 {
		srcExt := ".mp4"
		if rm.Video != nil && strings.EqualFold(rm.Video.Format, "flv") {
			srcExt = ".flv"
		}
		if len(durlPartPaths) == 1 && snapshot.mode != DownloadModeAudioOnly &&
			(!m.ffmpeg.Available || (snapshot.container == DownloadContainerMP4 && srcExt == ".mp4" && tempFFMeta == "" && embedCoverPath == "" && snapshot.audioFormat == DownloadAudioFormatOriginal)) {
			if !m.ffmpeg.Available && snapshot.container == DownloadContainerMKV {
				m.appendTaskWarning(taskID, "未检测到 FFmpeg，直出流无法重封装为 MKV，已输出原格式")
			}
			base, abs, allocErr := m.store.AllocateUniqueFilename(renderedStem, srcExt, taskID)
			if allocErr != nil {
				return "", "", "", allocErr
			}
			if cpErr := copyFileAtomic(ctx, durlPartPaths[0], abs); cpErr != nil {
				return "", "", "", cpErr
			}
			return base, abs, DownloadMuxerDirect, nil
		}

		if !m.ffmpeg.Available {
			if len(durlPartPaths) > 1 {
				return "", "", "", contract.ErrInternal("多段 FLV/MP4 合并需要 FFmpeg，请在环境中安装 ffmpeg 或配置 FFMPEG_PATH")
			}
			if snapshot.mode == DownloadModeAudioOnly {
				return "", "", "", contract.ErrInternal("从单文件视频提取纯音频需要 FFmpeg，请在环境中安装 ffmpeg 或配置 FFMPEG_PATH")
			}
		}

		outExt := "." + snapshot.container
		if snapshot.mode == DownloadModeAudioOnly {
			outExt = ".m4a"
			if snapshot.audioFormat == DownloadAudioFormatMP3 {
				outExt = ".mp3"
			}
		}
		base, abs, allocErr := m.store.AllocateUniqueFilename(renderedStem, outExt, taskID)
		if allocErr != nil {
			return "", "", "", allocErr
		}
		spec := FFmpegMuxSpec{
			Mode:           snapshot.mode,
			Container:      snapshot.container,
			AudioFormat:    snapshot.audioFormat,
			VideoCodec:     rm.Codec,
			AudioTrackFmt:  "m4a",
			VideoPath:      durlPartPaths[0],
			FFMetadataPath: tempFFMeta,
			CoverPath:      embedCoverPath,
			CoverMIME:      tempCoverMIME,
			OutputPath:     abs,
		}
		if len(durlPartPaths) > 1 {
			concatList := filepath.Join(workDirAbs, "concat.txt")
			if err := writeFFConcatListFile(concatList, durlPartPaths); err != nil {
				return "", "", "", err
			}
			spec.ConcatSegments = durlPartPaths
			spec.ConcatListPath = concatList
		}
		if err := runFFmpegToAtomicOutput(ctx, m.ffmpeg.Path, spec, m.cfg.WatchdogTimeout); err != nil {
			return "", "", "", err
		}
		return base, abs, DownloadMuxerFFmpeg, nil
	}

	// DASH path
	trackAudioFmt := "m4a"
	if activeAudio != nil && activeAudio.Format != "" {
		trackAudioFmt = strings.ToLower(activeAudio.Format)
	}

	// Case A: External FFmpeg is available.
	if m.ffmpeg.Available {
		outExt := "." + snapshot.container
		if snapshot.mode == DownloadModeAudioOnly {
			if snapshot.audioFormat == DownloadAudioFormatMP3 {
				outExt = ".mp3"
			} else {
				outExt = audioExtensionForFormat(trackAudioFmt)
			}
		}
		base, abs, allocErr := m.store.AllocateUniqueFilename(renderedStem, outExt, taskID)
		if allocErr != nil {
			return "", "", "", allocErr
		}
		spec := FFmpegMuxSpec{
			Mode:           snapshot.mode,
			Container:      snapshot.container,
			AudioFormat:    snapshot.audioFormat,
			VideoCodec:     rm.Codec,
			AudioTrackFmt:  trackAudioFmt,
			VideoPath:      videoPartPath,
			AudioPath:      audioPartPath,
			FFMetadataPath: tempFFMeta,
			CoverPath:      embedCoverPath,
			CoverMIME:      tempCoverMIME,
			OutputPath:     abs,
		}
		if err := runFFmpegToAtomicOutput(ctx, m.ffmpeg.Path, spec, m.cfg.WatchdogTimeout); err != nil {
			return "", "", "", err
		}
		return base, abs, DownloadMuxerFFmpeg, nil
	}

	// Case B: FFmpeg unavailable -> seamless pure-Go fMP4 / direct fallback!
	if snapshot.extras.EmbedCover {
		m.appendTaskWarning(taskID, "当前环境未检测到 FFmpeg，已跳过封面内嵌")
	}
	if snapshot.extras.Chapters {
		m.appendTaskWarning(taskID, "当前环境未检测到 FFmpeg，已跳过章节内嵌（将输出独立章节文件）")
	}

	switch snapshot.mode {
	case DownloadModeVideoOnly:
		if snapshot.container == DownloadContainerMKV {
			m.appendTaskWarning(taskID, "当前环境未检测到 FFmpeg，纯视频模式已自动输出 .mp4 格式")
		}
		base, abs, allocErr := m.store.AllocateUniqueFilename(renderedStem, ".mp4", taskID)
		if allocErr != nil {
			return "", "", "", allocErr
		}
		if err := copyFileAtomic(ctx, videoPartPath, abs); err != nil {
			return "", "", "", err
		}
		return base, abs, DownloadMuxerDirect, nil

	case DownloadModeAudioOnly:
		if snapshot.audioFormat == DownloadAudioFormatMP3 {
			m.appendTaskWarning(taskID, "当前环境未检测到 FFmpeg，无法转码为 MP3，已保留原始音轨格式")
		}
		ext := audioExtensionForFormat(trackAudioFmt)
		base, abs, allocErr := m.store.AllocateUniqueFilename(renderedStem, ext, taskID)
		if allocErr != nil {
			return "", "", "", allocErr
		}
		if err := copyFileAtomic(ctx, audioPartPath, abs); err != nil {
			return "", "", "", err
		}
		return base, abs, DownloadMuxerDirect, nil

	default: // video_audio
		if snapshot.container == DownloadContainerMKV {
			m.appendTaskWarning(taskID, "当前环境未检测到 FFmpeg，已自动降级为纯 Go fMP4 封装并输出 .mp4 格式")
		}
		if snapshot.audioFormat == DownloadAudioFormatMP3 {
			m.appendTaskWarning(taskID, "当前环境未检测到 FFmpeg，无法转码为 MP3，将使用原音轨进行 fMP4 封装")
		}
		base, abs, allocErr := m.store.AllocateUniqueFilename(renderedStem, ".mp4", taskID)
		if allocErr != nil {
			return "", "", "", allocErr
		}

		// Silent video fallback (no audio track downloaded).
		if audioPartPath == "" {
			if err := copyFileAtomic(ctx, videoPartPath, abs); err != nil {
				return "", "", "", err
			}
			return base, abs, DownloadMuxerDirect, nil
		}

		muxErr := muxWithPureGoFMP4(ctx, videoPartPath, audioPartPath, abs)
		if muxErr == nil {
			return base, abs, DownloadMuxerFMP4, nil
		}

		// Seamless AAC fallback when user picked FLAC (30251) / Dolby (30250) without FFmpeg!
		if errors.Is(muxErr, proxy.ErrUnsupportedFMP4Codec) {
			failedAudioID := 0
			if activeAudio != nil {
				failedAudioID = activeAudio.ID
			}
			aacFallback := findBestAACFallbackStream(rm.AllAudios, failedAudioID)
			if aacFallback != nil && len(aacFallback.Candidates) > 0 {
				m.appendTaskWarning(taskID, "纯 Go fMP4 封装不支持当前高解析度/杜比音轨，已自动切换为 AAC 音轨完成封装")
				aacPath := filepath.Join(workDirAbs, "audio_aac_fallback.m4s.part")
				m.updateTaskState(taskID, func(mt *managedTask) {
					mt.task.Status = DownloadStatusDownloading
					mt.task.Stage = DownloadStageAudio
					mt.task.AudioID = aacFallback.ID
				})
				speedTracker.Reset(videoSize)
				_, dlErr := downloadStreamWithIntegrity(ctx, streamDownloadRequest{
					PartPath:         aacPath,
					Candidates:       aacFallback.Candidates,
					Referer:          rm.Referer,
					Threads:          snapshot.threads,
					ChunkSize:        m.cfg.ChunkSizeBytes,
					HostHealth:       m.parser.HostHealth(),
					SpeedLimiter:     limiter,
					ProbeClient:      m.probeClient,
					StreamClient:     m.streamClient,
					RetryBaseDelay:   m.cfg.RetryBaseDelay,
					ReadStallTimeout: m.cfg.ReadStallTimeout,
					OnProgress: func(done, total int64, host string) {
						m.reportTaskProgress(taskID, videoSize+done, videoSize+total, host, speedTracker)
					},
				})
				if dlErr != nil {
					return "", "", "", dlErr
				}
				m.updateTaskState(taskID, func(mt *managedTask) {
					mt.task.Status = DownloadStatusMerging
					mt.task.Stage = DownloadStageMerging
				})
				if retryMuxErr := muxWithPureGoFMP4(ctx, videoPartPath, aacPath, abs); retryMuxErr != nil {
					return "", "", "", fmt.Errorf("纯 Go fMP4 封装失败（请安装 FFmpeg 以支持该视频/音频编码）：%w", retryMuxErr)
				}
				return base, abs, DownloadMuxerFMP4, nil
			}
			return "", "", "", contract.ErrInternal("当前音视频编码不被纯 Go fMP4 封装器支持且无可用 AAC 回退音轨，请安装 FFmpeg 或配置 FFMPEG_PATH")
		}
		return "", "", "", muxErr
	}
}

func findBestAACFallbackStream(allAudios []ResolvedStream, excludeID int) *ResolvedStream {
	// Prefer highest-bitrate AAC tracks: 30280 (192K) > 30232 (132K) > 30216 (64K), or any m4a/aac track.
	preferredOrder := []int{30280, 30232, 30216}
	for _, wantID := range preferredOrder {
		if wantID == excludeID {
			continue
		}
		for i := range allAudios {
			if allAudios[i].ID == wantID && len(allAudios[i].Candidates) > 0 {
				cp := allAudios[i]
				return &cp
			}
		}
	}
	for i := range allAudios {
		a := allAudios[i]
		if a.ID == excludeID || len(a.Candidates) == 0 {
			continue
		}
		f := strings.ToLower(a.Format)
		if f == "m4a" || f == "m4s" || f == "aac" || strings.EqualFold(a.Codec, "aac") {
			cp := a
			return &cp
		}
	}
	return nil
}

func (m *DownloadManager) runAssetsPipeline(
	ctx context.Context,
	taskID string,
	extras DownloadExtrasOptions,
	rm *ResolvedDownloadMedia,
	videoMeta assets.VideoMetadata,
	playerV2 *assets.PlayerV2Data,
	outputStem string,
	tempCoverPath string,
) error {
	// 1. Standalone cover image
	if extras.Cover && tempCoverPath != "" {
		ext := filepath.Ext(tempCoverPath)
		if ext == "" {
			ext = ".jpg"
		}
		base, abs, err := m.store.AllocateUniqueFilename(outputStem, ext, taskID)
		if err != nil {
			m.appendTaskWarning(taskID, "保存封面文件失败："+sanitizeDownloadError(err, m.store.RootDir()))
		} else if err := copyFileAtomic(ctx, tempCoverPath, abs); err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			m.appendTaskWarning(taskID, "保存封面文件失败："+sanitizeDownloadError(err, m.store.RootDir()))
		} else {
			m.recordTaskAsset(taskID, "cover", base, abs)
		}
	}

	// 2. Standalone chapters file when FFmpeg is unavailable (so user still gets chapters)
	if extras.Chapters && !m.ffmpeg.Available && playerV2 != nil && len(playerV2.Chapters) > 0 {
		ffmeta := assets.FormatFFMetadata(videoMeta, playerV2.Chapters)
		base, abs, err := m.store.AllocateUniqueFilename(outputStem+".chapters", ".txt", taskID)
		if err != nil {
			m.appendTaskWarning(taskID, "保存章节文件失败："+sanitizeDownloadError(err, m.store.RootDir()))
		} else if err := writeFileAtomic(abs, []byte(ffmeta), 0o644); err != nil {
			m.appendTaskWarning(taskID, "保存章节文件失败："+sanitizeDownloadError(err, m.store.RootDir()))
		} else {
			m.recordTaskAsset(taskID, "chapters", base, abs)
		}
	}

	// 3. Subtitles
	if extras.Subtitles && playerV2 != nil {
		if len(playerV2.Subtitles) == 0 {
			m.appendTaskWarning(taskID, "该视频未提供可用字幕轨")
		}
		for idx, tr := range playerV2.Subtitles {
			if err := ctx.Err(); err != nil {
				return err
			}
			cues, dlErr := assets.DownloadSubtitleJSON(ctx, m.probeClient, tr.URL)
			if dlErr != nil {
				if ctx.Err() != nil {
					return ctx.Err()
				}
				m.appendTaskWarning(taskID, fmt.Sprintf("下载字幕 %s 失败：%s", tr.Language, sanitizeDownloadError(dlErr, m.store.RootDir())))
				continue
			}

			var (
				payload []byte
				ext     string
				fmtErr  error
			)
			switch extras.SubtitleFormat {
			case "ass":
				w, h := 1920, 1080
				if rm.Video != nil && rm.Video.Width > 0 && rm.Video.Height > 0 {
					w, h = rm.Video.Width, rm.Video.Height
				}
				payload = []byte(assets.FormatASS(cues, w, h))
				ext = ".ass"
			case "json":
				payload, fmtErr = assets.FormatSubtitleJSON(cues)
				ext = ".json"
			default:
				payload = []byte(assets.FormatSRT(cues))
				ext = ".srt"
			}
			if fmtErr != nil {
				m.appendTaskWarning(taskID, fmt.Sprintf("格式化字幕 %s 失败：%s", tr.Language, sanitizeDownloadError(fmtErr, m.store.RootDir())))
				continue
			}
			lanTag := assets.SanitizePathSegment(tr.Language)
			if lanTag == "" {
				lanTag = fmt.Sprintf("sub%d", idx+1)
			}
			base, abs, allocErr := m.store.AllocateUniqueFilename(outputStem+"."+lanTag, ext, taskID)
			if allocErr != nil {
				m.appendTaskWarning(taskID, "分配字幕文件名失败："+sanitizeDownloadError(allocErr, m.store.RootDir()))
				continue
			}
			if wErr := writeFileAtomic(abs, payload, 0o644); wErr != nil {
				m.appendTaskWarning(taskID, "写入字幕文件失败："+sanitizeDownloadError(wErr, m.store.RootDir()))
				continue
			}
			m.recordTaskAsset(taskID, "subtitle", base, abs)
		}
	}

	// 4. Danmaku
	if extras.Danmaku && rm.CID > 0 {
		if err := ctx.Err(); err != nil {
			return err
		}
		elems, dmErr := assets.FetchDanmaku(ctx, m.probeClient, assets.DanmakuRequest{
			CID:         rm.CID,
			AID:         rm.AID,
			DurationSec: int64(math.Ceil(rm.DurationSec)),
			Cookie:      rm.Cookie,
		}, m.parser.SignWBI)
		if dmErr != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			m.appendTaskWarning(taskID, "获取弹幕失败（已跳过）："+sanitizeDownloadError(dmErr, m.store.RootDir()))
		} else {
			var (
				payload []byte
				ext     string
				fmtErr  error
			)
			if extras.DanmakuFormat == "ass" {
				w, h := 1920, 1080
				if rm.Video != nil && rm.Video.Width > 0 && rm.Video.Height > 0 {
					w, h = rm.Video.Width, rm.Video.Height
				}
				payload = []byte(assets.FormatDanmakuASS(elems, w, h))
				ext = ".ass"
			} else {
				payload, fmtErr = assets.FormatDanmakuXML(rm.CID, elems)
				ext = ".xml"
			}
			if fmtErr != nil {
				m.appendTaskWarning(taskID, "格式化弹幕失败："+sanitizeDownloadError(fmtErr, m.store.RootDir()))
			} else {
				base, abs, allocErr := m.store.AllocateUniqueFilename(outputStem+".danmaku", ext, taskID)
				if allocErr != nil {
					m.appendTaskWarning(taskID, "分配弹幕文件名失败："+sanitizeDownloadError(allocErr, m.store.RootDir()))
				} else if wErr := writeFileAtomic(abs, payload, 0o644); wErr != nil {
					m.appendTaskWarning(taskID, "写入弹幕文件失败："+sanitizeDownloadError(wErr, m.store.RootDir()))
				} else {
					m.recordTaskAsset(taskID, "danmaku", base, abs)
				}
			}
		}
	}

	// 5. Metadata (NFO or JSON)
	if extras.Metadata {
		var (
			payload []byte
			ext     string
			fmtErr  error
		)
		if extras.MetadataFormat == "json" {
			payload, fmtErr = assets.FormatMetadataJSON(videoMeta)
			ext = ".info.json"
		} else {
			payload, fmtErr = assets.FormatNFO(videoMeta)
			ext = ".nfo"
		}
		if fmtErr != nil {
			m.appendTaskWarning(taskID, "生成元数据失败："+sanitizeDownloadError(fmtErr, m.store.RootDir()))
		} else {
			base, abs, allocErr := m.store.AllocateUniqueFilename(outputStem, ext, taskID)
			if allocErr != nil {
				m.appendTaskWarning(taskID, "分配元数据文件名失败："+sanitizeDownloadError(allocErr, m.store.RootDir()))
			} else if wErr := writeFileAtomic(abs, payload, 0o644); wErr != nil {
				m.appendTaskWarning(taskID, "写入元数据文件失败："+sanitizeDownloadError(wErr, m.store.RootDir()))
			} else {
				m.recordTaskAsset(taskID, "metadata", base, abs)
			}
		}
	}

	return nil
}

type taskExecSnapshot struct {
	rawURL            string
	requestedQuality  string
	requestedQN       int
	requestedCodec    string
	requestedAudioID  int
	mode              string
	container         string
	audioFormat       string
	filenameTemplate  string
	threads           int
	speedLimitKB      int64
	cdnMirrorFallback bool
	preferMirror      bool
	extras            DownloadExtrasOptions
	workDir           string
	cookie            string
	fileReady         bool
	outputFile        string
	outputSize        int64
	existingAssets    []DownloadAssetFile
	resolvedMeta      *ResolvedDownloadMedia
}

func (m *DownloadManager) snapshotTaskExecConfig(taskID string) (taskExecSnapshot, bool) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	mt, ok := m.tasks[taskID]
	if !ok || mt.deleted {
		return taskExecSnapshot{}, false
	}
	existingAssets := make([]DownloadAssetFile, len(mt.task.Assets))
	copy(existingAssets, mt.task.Assets)
	return taskExecSnapshot{
		rawURL:            mt.task.URL,
		requestedQuality:  mt.requestedQuality,
		requestedQN:       mt.requestedQN,
		requestedCodec:    mt.requestedCodec,
		requestedAudioID:  mt.requestedAudioID,
		mode:              mt.task.Mode,
		container:         mt.task.Container,
		audioFormat:       mt.task.AudioFormat,
		filenameTemplate:  mt.task.FilenameTemplate,
		threads:           mt.task.Threads,
		speedLimitKB:      mt.task.SpeedLimitKB,
		cdnMirrorFallback: mt.cdnMirrorFallback,
		preferMirror:      mt.preferMirror,
		extras:            mt.extras,
		workDir:           mt.workDir,
		cookie:            mt.ephemeralCookie,
		fileReady:         mt.task.FileReady,
		outputFile:        mt.task.OutputFile,
		outputSize:        mt.task.OutputSize,
		existingAssets:    existingAssets,
		resolvedMeta:      cloneResolvedMediaWithoutCookie(mt.resolvedMeta),
	}, true
}

func cloneResolvedMediaWithoutCookie(rm *ResolvedDownloadMedia) *ResolvedDownloadMedia {
	if rm == nil {
		return nil
	}
	cp := *rm
	cp.Cookie = ""
	if rm.Video != nil {
		v := *rm.Video
		v.BackupURLs = slices.Clone(rm.Video.BackupURLs)
		v.Candidates = slices.Clone(rm.Video.Candidates)
		cp.Video = &v
	}
	if rm.Audio != nil {
		a := *rm.Audio
		a.BackupURLs = slices.Clone(rm.Audio.BackupURLs)
		a.Candidates = slices.Clone(rm.Audio.Candidates)
		cp.Audio = &a
	}
	cp.DurlSegments = slices.Clone(rm.DurlSegments)
	cp.AllVideos = slices.Clone(rm.AllVideos)
	cp.AllAudios = slices.Clone(rm.AllAudios)
	cp.AvailableQualities = slices.Clone(rm.AvailableQualities)
	cp.AvailableCodecs = slices.Clone(rm.AvailableCodecs)
	return &cp
}

func (m *DownloadManager) updateTaskState(taskID string, fn func(mt *managedTask)) {
	m.mu.Lock()
	if mt, ok := m.tasks[taskID]; ok && !mt.deleted {
		fn(mt)
		mt.task.UpdatedAt = formatShanghaiTimestamp(time.Now())
	}
	m.mu.Unlock()
}

func (m *DownloadManager) appendTaskWarning(taskID, msg string) {
	msg = strings.TrimSpace(msg)
	if msg == "" {
		return
	}
	m.mu.Lock()
	if mt, ok := m.tasks[taskID]; ok && !mt.deleted {
		if !slices.Contains(mt.task.Warnings, msg) {
			mt.task.Warnings = append(mt.task.Warnings, msg)
			mt.task.UpdatedAt = formatShanghaiTimestamp(time.Now())
		}
	}
	m.mu.Unlock()
}

func (m *DownloadManager) recordTaskAsset(taskID, kind, basename, absPath string) {
	var sz int64
	if info, err := os.Stat(absPath); err == nil {
		sz = info.Size()
	}
	m.mu.Lock()
	if mt, ok := m.tasks[taskID]; ok && !mt.deleted {
		mt.task.Assets = append(mt.task.Assets, DownloadAssetFile{
			Kind: kind,
			Name: basename,
			Size: sz,
		})
		mt.task.UpdatedAt = formatShanghaiTimestamp(time.Now())
	}
	m.mu.Unlock()
	_ = m.persistState()
}

func (m *DownloadManager) reportTaskProgress(taskID string, downloaded, total int64, cdnHost string, tracker *SpeedTracker) {
	speedBps, etaSec := tracker.Sample(downloaded, total)
	var pct float64
	if total > 0 {
		pct = float64(downloaded) * 100.0 / float64(total)
		if pct > 99.9 {
			pct = 99.9
		}
		if pct < 0 {
			pct = 0
		}
		pct = math.Round(pct*100) / 100
	}
	m.mu.Lock()
	if mt, ok := m.tasks[taskID]; ok && !mt.deleted {
		mt.task.DownloadedBytes = downloaded
		if total > 0 {
			mt.task.TotalBytes = total
		}
		mt.task.Progress = pct
		mt.task.SpeedBytesPerSec = speedBps
		mt.task.ETASeconds = etaSec
		if cdnHost != "" {
			mt.task.CDNHost = cdnHost
		}
		mt.task.UpdatedAt = formatShanghaiTimestamp(time.Now())
	}
	m.mu.Unlock()
}

func (m *DownloadManager) getTaskTrackState(taskID, key string) *trackTransferState {
	m.mu.RLock()
	defer m.mu.RUnlock()
	mt, ok := m.tasks[taskID]
	if !ok || mt.tracks == nil {
		return nil
	}
	return mt.tracks[key].clone()
}

func (m *DownloadManager) getTaskTrackDownloaded(taskID, key string) int64 {
	st := m.getTaskTrackState(taskID, key)
	if st == nil {
		return 0
	}
	return st.downloadedBytes()
}

func (m *DownloadManager) saveTaskTrackState(taskID, key string, st *trackTransferState) {
	m.mu.Lock()
	if mt, ok := m.tasks[taskID]; ok && !mt.deleted {
		if mt.tracks == nil {
			mt.tracks = make(map[string]*trackTransferState)
		}
		if st == nil {
			delete(mt.tracks, key)
		} else {
			mt.tracks[key] = st.clone()
		}
	}
	m.mu.Unlock()
	_ = m.persistState()
}

func (m *DownloadManager) persistState() error {
	m.persistMu.Lock()
	defer m.persistMu.Unlock()

	m.mu.RLock()
	st := &persistedDownloadState{
		Version: downloadStateVersion,
		Order:   make([]string, len(m.order)),
		Tasks:   make([]persistedTaskRecord, 0, len(m.order)),
	}
	copy(st.Order, m.order)
	for _, id := range m.order {
		if mt, ok := m.tasks[id]; ok && !mt.deleted {
			st.Tasks = append(st.Tasks, mt.toPersistedRecord())
		}
	}
	m.mu.RUnlock()
	return m.store.Save(st)
}

func hasAnyExternalAssetRequested(ex DownloadExtrasOptions, ffmpegAvail bool) bool {
	return ex.Cover || ex.Subtitles || ex.Danmaku || ex.Metadata || (ex.Chapters && !ffmpegAvail)
}

func audioExtensionForFormat(fmtName string) string {
	switch strings.ToLower(strings.TrimSpace(fmtName)) {
	case "flac":
		return ".flac"
	case "ec3", "eac3":
		return ".eac3"
	case "mp3":
		return ".mp3"
	default:
		return ".m4a"
	}
}

func detectDownloadContentType(filename string) string {
	switch strings.ToLower(filepath.Ext(filename)) {
	case ".mp4":
		return "video/mp4"
	case ".mkv":
		return "video/x-matroska"
	case ".flv":
		return "video/x-flv"
	case ".m4a":
		return "audio/mp4"
	case ".mp3":
		return "audio/mpeg"
	case ".flac":
		return "audio/flac"
	case ".eac3":
		return "audio/eac3"
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".png":
		return "image/png"
	case ".webp":
		return "image/webp"
	case ".gif":
		return "image/gif"
	case ".avif":
		return "image/avif"
	case ".srt":
		return "application/x-subrip; charset=utf-8"
	case ".ass", ".txt":
		return "text/plain; charset=utf-8"
	case ".xml", ".nfo":
		return "application/xml; charset=utf-8"
	case ".json":
		return "application/json; charset=utf-8"
	default:
		return "application/octet-stream"
	}
}

func buildTemplateVars(rm *ResolvedDownloadMedia) assets.TemplateVars {
	return assets.TemplateVars{
		Title:       rm.Title,
		Part:        rm.Part,
		BVID:        rm.BVID,
		AID:         int64ToNonZeroString(rm.AID),
		CID:         int64ToNonZeroString(rm.CID),
		EPID:        int64ToNonZeroString(rm.EPID),
		SSID:        int64ToNonZeroString(rm.SSID),
		Page:        rm.Page,
		TotalPages:  rm.TotalPages,
		Quality:     rm.Quality,
		Codec:       rm.Codec,
		Author:      rm.Author,
		SeriesTitle: rm.SeriesTitle,
		PublishDate: rm.PublishDate,
		Index:       rm.Page,
	}
}

func buildAssetsVideoMetadata(rm *ResolvedDownloadMedia) assets.VideoMetadata {
	var mid int64
	if rm.AuthorID != "" {
		mid, _ = strconv.ParseInt(rm.AuthorID, 10, 64)
	}
	return assets.VideoMetadata{
		Title:       rm.Title,
		Part:        rm.Part,
		SeriesTitle: rm.SeriesTitle,
		BVID:        rm.BVID,
		AID:         rm.AID,
		CID:         rm.CID,
		EPID:        rm.EPID,
		SSID:        rm.SSID,
		Page:        rm.Page,
		TotalPages:  rm.TotalPages,
		Author:      rm.Author,
		Mid:         mid,
		AuthorFace:  rm.AuthorAvatar,
		Desc:        rm.Desc,
		PublishTime: rm.PublishTime,
		PublishDate: rm.PublishDate,
		DurationSec: rm.DurationSec,
		CoverURL:    rm.CoverURL,
		WebpageURL:  rm.WebpageURL,
		Quality:     rm.Quality,
		Codec:       rm.Codec,
	}
}

func validateBiliDownloadInput(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", contract.ErrBadRequest("下载链接不能为空")
	}
	if uStr, ok := httpx.ExtractURL(trimmed); ok {
		parsed, err := shareurl.ParseForPlatform(uStr, "bilibili")
		if err != nil {
			return "", contract.ErrBadRequest("不支持的哔哩哔哩链接或域名")
		}
		if parsed.IsShort {
			return parsed.URL, nil
		}
		if parseBiliURLTarget(parsed.Parsed) == nil {
			return "", contract.ErrBadRequest("不支持下载该哔哩哔哩页面（仅支持视频/番剧/课堂/收藏夹/合集/空间）")
		}
		return parsed.URL, nil
	}
	if strings.Contains(trimmed, "://") {
		return "", contract.ErrBadRequest("无效的下载链接协议")
	}
	if parsed, ok := shareurl.ExtractBareURL(trimmed, "bilibili"); ok && parsed != nil {
		if parsed.IsShort {
			return parsed.URL, nil
		}
		if parseBiliURLTarget(parsed.Parsed) == nil {
			return "", contract.ErrBadRequest("不支持下载该哔哩哔哩页面（仅支持视频/番剧/课堂/收藏夹/合集/空间）")
		}
		return parsed.URL, nil
	}
	if parseBareBiliTarget(trimmed) != nil {
		return trimmed, nil
	}
	return "", contract.ErrBadRequest("无法识别的哔哩哔哩链接或视频 ID")
}

func generateDownloadTaskID() (string, error) {
	var buf [8]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return "", err
	}
	return "bili_dl_" + hex.EncodeToString(buf[:]), nil
}

// sanitizeDownloadError strips signed query URLs, cookies, and host absolute paths from user-facing errors.
func sanitizeDownloadError(err error, rootDir string) string {
	if err == nil {
		return ""
	}
	var appErr *contract.AppError
	if errors.As(err, &appErr) && appErr != nil && strings.TrimSpace(appErr.Msg) != "" {
		return strings.TrimSpace(appErr.Msg)
	}
	var urlErr *url.Error
	if errors.As(err, &urlErr) && urlErr != nil && urlErr.Err != nil {
		err = urlErr.Err
	}
	msg := strings.TrimSpace(err.Error())
	if rootDir != "" {
		msg = strings.ReplaceAll(msg, rootDir, "<downloads>")
		msg = strings.ReplaceAll(msg, filepath.ToSlash(rootDir), "<downloads>")
	}
	if len(msg) > 240 {
		msg = msg[:240] + "..."
	}
	return msg
}
