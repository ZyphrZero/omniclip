package bilibili

import (
	"fmt"
	"log/slog"
	"strconv"
	"strings"
	"time"

	"github.com/ZyphrZero/omniclip/internal/contract"
	"github.com/ZyphrZero/omniclip/internal/httpx"
	"github.com/ZyphrZero/omniclip/internal/platforms/bilibili/assets"
)

// DownloadStatus represents the lifecycle status of a server-side Bilibili download task.
type DownloadStatus string

const (
	DownloadStatusQueued      DownloadStatus = "queued"
	DownloadStatusResolving   DownloadStatus = "resolving"
	DownloadStatusDownloading DownloadStatus = "downloading"
	DownloadStatusMerging     DownloadStatus = "merging"
	DownloadStatusAssets      DownloadStatus = "assets"
	DownloadStatusPaused      DownloadStatus = "paused"
	DownloadStatusCompleted   DownloadStatus = "completed"
	DownloadStatusFailed      DownloadStatus = "failed"
)

// DownloadStage represents the granular execution stage of a download task.
type DownloadStage string

const (
	DownloadStageQueued    DownloadStage = "queued"
	DownloadStageResolving DownloadStage = "resolving"
	DownloadStageVideo     DownloadStage = "video"
	DownloadStageAudio     DownloadStage = "audio"
	DownloadStageMerging   DownloadStage = "merging"
	DownloadStageAssets    DownloadStage = "assets"
	DownloadStageDone      DownloadStage = "done"
	DownloadStagePaused    DownloadStage = "paused"
	DownloadStageFailed    DownloadStage = "failed"
)

// Download mode, container, audio format, and muxer constants.
const (
	DownloadModeVideoAudio = "video_audio"
	DownloadModeVideoOnly  = "video_only"
	DownloadModeAudioOnly  = "audio_only"

	DownloadContainerMP4 = "mp4"
	DownloadContainerMKV = "mkv"

	DownloadAudioFormatOriginal = "original"
	DownloadAudioFormatMP3      = "mp3"

	DownloadMuxerFFmpeg = "ffmpeg"
	DownloadMuxerFMP4   = "fmp4"
	DownloadMuxerDirect = "direct"
)

// Default and bounding constants for DownloadConfig and CreateDownloadRequest.
const (
	DefaultDownloadDir              = ".downloads/bilibili"
	DefaultDownloadMaxConcurrency   = 2
	MinDownloadConcurrency          = 1
	MaxDownloadConcurrency          = 8
	DefaultDownloadThreads          = 4
	MinDownloadThreads              = 1
	MaxDownloadThreads              = 10
	DefaultDownloadChunkSizeMB      = 4
	MinDownloadChunkSizeMB          = 1
	MaxDownloadChunkSizeMB          = 32
	DefaultDownloadMergeConcurrency = 1
	MinDownloadMergeConcurrency     = 1
	MaxDownloadMergeConcurrency     = 4
	MaxBatchDownloadURLs            = 50
	DefaultDownloadRetryBaseDelay   = 1 * time.Second
	DefaultDownloadWatchdogTimeout  = 300 * time.Second
	DefaultChunkReadStallTimeout    = 30 * time.Second
)

// DownloadConfig configures a Bilibili server-side DownloadManager.
type DownloadConfig struct {
	// DownloadDir is the jailed root directory for outputs, assets, and `.state/` metadata.
	// Defaults to `.downloads/bilibili`.
	DownloadDir string
	// MaxConcurrency bounds simultaneous downloading tasks (default 2, clamp 1..8).
	MaxConcurrency int
	// DefaultThreads is the default per-file Range worker thread count (default 4, clamp 1..10).
	DefaultThreads int
	// ChunkSizeMB sets the Range chunk size in MiB (default 4, clamp 1..32).
	ChunkSizeMB int
	// ChunkSizeBytes optionally overrides ChunkSizeMB with an exact byte count (useful for fast offline tests).
	ChunkSizeBytes int64
	// MergeConcurrency bounds simultaneous FFmpeg/fMP4 mux jobs (default 1, clamp 1..4).
	MergeConcurrency int
	// SpeedLimitKB sets the default per-task speed limit in KB/s (0 = unlimited).
	SpeedLimitKB int64
	// DefaultFilenameTemplate sets the Bili23-style output template (defaults to assets.DefaultFilenameTemplate).
	DefaultFilenameTemplate string
	// FFmpegPath optionally specifies an explicit ffmpeg executable path; otherwise exec.LookPath("ffmpeg") is used.
	FFmpegPath string
	// DisableFFmpeg disables external ffmpeg probing/execution and forces pure-Go fMP4 fallback (useful in tests).
	DisableFFmpeg bool
	// CDNMirrorFallback enables Layer 2 official UPOS host rewriting (nil defaults to true).
	CDNMirrorFallback *bool
	// PreferMirror places Layer 2 official UPOS mirrors before Layer 1 native URLs (default false).
	PreferMirror bool
	// RetryBaseDelay controls exponential backoff base delay for retries (default 1s; injectable in tests).
	RetryBaseDelay time.Duration
	// WatchdogTimeout bounds idle FFmpeg execution before termination (default 300s; injectable in tests).
	WatchdogTimeout time.Duration
	// ReadStallTimeout bounds silent stalls on a single HTTP chunk read before retrying (default 30s; injectable in tests).
	ReadStallTimeout time.Duration
	// Client overrides the HTTP client used for media downloads (defaults to parser.Client()).
	Client *httpx.Client
	// ProbeClient overrides the HTTP client used for Range 0-0 probing and asset fetches (defaults to Client).
	ProbeClient *httpx.Client
	// Logger overrides structured logging (defaults to slog.Default()).
	Logger *slog.Logger
}

// DefaultDownloadConfig returns a DownloadConfig populated with production-safe defaults.
func DefaultDownloadConfig() DownloadConfig {
	mirror := true
	return DownloadConfig{
		DownloadDir:             DefaultDownloadDir,
		MaxConcurrency:          DefaultDownloadMaxConcurrency,
		DefaultThreads:          DefaultDownloadThreads,
		ChunkSizeMB:             DefaultDownloadChunkSizeMB,
		MergeConcurrency:        DefaultDownloadMergeConcurrency,
		SpeedLimitKB:            0,
		DefaultFilenameTemplate: assets.DefaultFilenameTemplate,
		CDNMirrorFallback:       &mirror,
		PreferMirror:            false,
		RetryBaseDelay:          DefaultDownloadRetryBaseDelay,
		WatchdogTimeout:         DefaultDownloadWatchdogTimeout,
		ReadStallTimeout:        DefaultChunkReadStallTimeout,
	}
}

func normalizeDownloadConfig(cfg DownloadConfig) DownloadConfig {
	out := cfg
	out.DownloadDir = strings.TrimSpace(out.DownloadDir)
	if out.DownloadDir == "" {
		out.DownloadDir = DefaultDownloadDir
	}
	if out.MaxConcurrency <= 0 {
		out.MaxConcurrency = DefaultDownloadMaxConcurrency
	}
	out.MaxConcurrency = clampInt(out.MaxConcurrency, MinDownloadConcurrency, MaxDownloadConcurrency)

	if out.DefaultThreads <= 0 {
		out.DefaultThreads = DefaultDownloadThreads
	}
	out.DefaultThreads = clampInt(out.DefaultThreads, MinDownloadThreads, MaxDownloadThreads)

	if out.ChunkSizeMB <= 0 {
		out.ChunkSizeMB = DefaultDownloadChunkSizeMB
	}
	out.ChunkSizeMB = clampInt(out.ChunkSizeMB, MinDownloadChunkSizeMB, MaxDownloadChunkSizeMB)
	if out.ChunkSizeBytes <= 0 {
		out.ChunkSizeBytes = int64(out.ChunkSizeMB) << 20
	}

	if out.MergeConcurrency <= 0 {
		out.MergeConcurrency = DefaultDownloadMergeConcurrency
	}
	out.MergeConcurrency = clampInt(out.MergeConcurrency, MinDownloadMergeConcurrency, MaxDownloadMergeConcurrency)

	if out.SpeedLimitKB < 0 {
		out.SpeedLimitKB = 0
	}
	out.DefaultFilenameTemplate = strings.TrimSpace(out.DefaultFilenameTemplate)
	if out.DefaultFilenameTemplate == "" {
		out.DefaultFilenameTemplate = assets.DefaultFilenameTemplate
	}
	if out.CDNMirrorFallback == nil {
		v := true
		out.CDNMirrorFallback = &v
	}
	if out.RetryBaseDelay <= 0 {
		out.RetryBaseDelay = DefaultDownloadRetryBaseDelay
	}
	if out.WatchdogTimeout <= 0 {
		out.WatchdogTimeout = DefaultDownloadWatchdogTimeout
	}
	if out.ReadStallTimeout <= 0 {
		out.ReadStallTimeout = DefaultChunkReadStallTimeout
	}
	if out.Logger == nil {
		out.Logger = slog.Default()
	}
	return out
}

func (c DownloadConfig) cdnMirrorFallbackEnabled() bool {
	if c.CDNMirrorFallback == nil {
		return true
	}
	return *c.CDNMirrorFallback
}

// DownloadConfigInfo is the public capability snapshot returned by GET /api/v1/bilibili/downloads/config.
type DownloadConfigInfo struct {
	Enabled                 bool   `json:"enabled"`
	FFmpegAvailable         bool   `json:"ffmpeg_available"`
	FFmpegVersion           string `json:"ffmpeg_version"`
	MuxMode                 string `json:"mux_mode"`
	DefaultThreads          int    `json:"default_threads"`
	MaxThreads              int    `json:"max_threads"`
	ChunkSizeMB             int    `json:"chunk_size_mb"`
	MaxConcurrency          int    `json:"max_concurrency"`
	MergeConcurrency        int    `json:"merge_concurrency"`
	SpeedLimitKB            int64  `json:"speed_limit_kb"`
	DefaultFilenameTemplate string `json:"default_filename_template"`
	CDNMirrorFallback       bool   `json:"cdn_mirror_fallback"`
}

// DownloadExtrasOptions configures companion assets generated alongside a media download.
type DownloadExtrasOptions struct {
	Cover          bool   `json:"cover"`
	EmbedCover     bool   `json:"embed_cover"`
	Subtitles      bool   `json:"subtitles"`
	SubtitleFormat string `json:"subtitle_format"`
	Danmaku        bool   `json:"danmaku"`
	DanmakuFormat  string `json:"danmaku_format"`
	Chapters       bool   `json:"chapters"`
	Metadata       bool   `json:"metadata"`
	MetadataFormat string `json:"metadata_format"`
}

// CreateDownloadRequest is the JSON request payload for POST /api/v1/bilibili/downloads.
type CreateDownloadRequest struct {
	URL               string                `json:"url"`
	URLs              []string              `json:"urls"`
	Quality           string                `json:"quality"`
	QN                int                   `json:"qn"`
	Codec             string                `json:"codec"`
	AudioID           int                   `json:"audio_id"`
	Mode              string                `json:"mode"`
	Container         string                `json:"container"`
	AudioFormat       string                `json:"audio_format"`
	FilenameTemplate  string                `json:"filename_template"`
	Threads           int                   `json:"threads"`
	SpeedLimitKB      int64                 `json:"speed_limit_kb"`
	CDNMirrorFallback *bool                 `json:"cdn_mirror_fallback"`
	PreferMirror      *bool                 `json:"prefer_mirror"`
	Extras            DownloadExtrasOptions `json:"extras"`
	Cookie            string                `json:"cookie,omitempty"` // Ephemeral in-memory only; never persisted or returned.
}

// DownloadAssetFile describes a companion asset file stored inside the jailed DownloadDir.
type DownloadAssetFile struct {
	Kind string `json:"kind"`
	Name string `json:"name"`
	Size int64  `json:"size"`
}

// DownloadSummary aggregates counts across all tasks in the download manager.
type DownloadSummary struct {
	Total     int `json:"total"`
	Queued    int `json:"queued"`
	Active    int `json:"active"`
	Paused    int `json:"paused"`
	Completed int `json:"completed"`
	Failed    int `json:"failed"`
}

// DownloadTask is the public JSON DTO representing a Bilibili download task.
// Sensitive credentials (Cookie/SESSDATA) and host absolute paths are strictly excluded.
type DownloadTask struct {
	ID               string              `json:"id"`
	URL              string              `json:"url"`
	ContentType      string              `json:"content_type"`
	Title            string              `json:"title"`
	Part             string              `json:"part"`
	Author           string              `json:"author"`
	BVID             string              `json:"bvid"`
	AID              int64               `json:"aid"`
	CID              int64               `json:"cid"`
	EPID             int64               `json:"ep_id"`
	Page             int                 `json:"page"`
	TotalPages       int                 `json:"total_pages"`
	CoverURL         string              `json:"cover_url"`
	Status           DownloadStatus      `json:"status"`
	Stage            DownloadStage       `json:"stage"`
	Mode             string              `json:"mode"`
	Container        string              `json:"container"`
	AudioFormat      string              `json:"audio_format"`
	Quality          string              `json:"quality"`
	QN               int                 `json:"qn"`
	Codec            string              `json:"codec"`
	AudioID          int                 `json:"audio_id"`
	Muxer            string              `json:"muxer"`
	Threads          int                 `json:"threads"`
	SpeedLimitKB     int64               `json:"speed_limit_kb"`
	FilenameTemplate string              `json:"filename_template"`
	TotalBytes       int64               `json:"total_bytes"`
	DownloadedBytes  int64               `json:"downloaded_bytes"`
	Progress         float64             `json:"progress"`
	SpeedBytesPerSec float64             `json:"speed_bytes_per_sec"`
	ETASeconds       int64               `json:"eta_seconds"`
	CDNHost          string              `json:"cdn_host"`
	OutputFile       string              `json:"output_file"`
	OutputSize       int64               `json:"output_size"`
	FileReady        bool                `json:"file_ready"`
	Assets           []DownloadAssetFile `json:"assets"`
	Warnings         []string            `json:"warnings"`
	Error            string              `json:"error"`
	CreatedAt        string              `json:"created_at"`
	UpdatedAt        string              `json:"updated_at"`
	CompletedAt      string              `json:"completed_at"`
}

// Clone returns a deep copy of DownloadTask with non-nil slices for safe concurrent serialization.
func (t *DownloadTask) Clone() *DownloadTask {
	if t == nil {
		return nil
	}
	cp := *t
	cp.Assets = make([]DownloadAssetFile, len(t.Assets))
	copy(cp.Assets, t.Assets)
	cp.Warnings = make([]string, len(t.Warnings))
	copy(cp.Warnings, t.Warnings)
	return &cp
}

func (s DownloadStatus) isActive() bool {
	switch s {
	case DownloadStatusResolving, DownloadStatusDownloading, DownloadStatusMerging, DownloadStatusAssets:
		return true
	default:
		return false
	}
}

func formatShanghaiTimestamp(t time.Time) string {
	if t.IsZero() {
		return ""
	}
	return t.In(contract.ShanghaiZone).Format(contract.PublishTimeLayout)
}

func clampInt(v, lo, hi int) int {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

type normalizedDownloadRequest struct {
	urls              []string
	quality           string
	qn                int
	codec             string
	audioID           int
	mode              string
	container         string
	audioFormat       string
	filenameTemplate  string
	threads           int
	speedLimitKB      int64
	cdnMirrorFallback bool
	preferMirror      bool
	extras            DownloadExtrasOptions
	cookie            string
}

func validateAndNormalizeDownloadRequest(req CreateDownloadRequest, cfg DownloadConfig) (*normalizedDownloadRequest, error) {
	var rawInputs []string
	if u := strings.TrimSpace(req.URL); u != "" {
		rawInputs = append(rawInputs, u)
	}
	for _, u := range req.URLs {
		if trimmed := strings.TrimSpace(u); trimmed != "" {
			rawInputs = append(rawInputs, trimmed)
		}
	}
	if len(rawInputs) == 0 {
		return nil, contract.ErrBadRequest("请提供至少一个哔哩哔哩视频链接或 ID")
	}
	if len(rawInputs) > MaxBatchDownloadURLs {
		return nil, contract.ErrBadRequest(fmt.Sprintf("单次批量提交最多支持 %d 个链接", MaxBatchDownloadURLs))
	}

	mode := strings.ToLower(strings.TrimSpace(req.Mode))
	if mode == "" {
		mode = DownloadModeVideoAudio
	}
	switch mode {
	case DownloadModeVideoAudio, DownloadModeVideoOnly, DownloadModeAudioOnly:
	default:
		return nil, contract.ErrBadRequest(fmt.Sprintf("不支持的下载模式 %q（可选 video_audio / video_only / audio_only）", req.Mode))
	}

	container := strings.ToLower(strings.TrimSpace(req.Container))
	if container == "" {
		container = DownloadContainerMP4
	}
	switch container {
	case DownloadContainerMP4, DownloadContainerMKV:
	default:
		return nil, contract.ErrBadRequest(fmt.Sprintf("不支持的封装容器 %q（可选 mp4 / mkv）", req.Container))
	}

	audioFormat := strings.ToLower(strings.TrimSpace(req.AudioFormat))
	if audioFormat == "" {
		audioFormat = DownloadAudioFormatOriginal
	}
	switch audioFormat {
	case DownloadAudioFormatOriginal, DownloadAudioFormatMP3:
	default:
		return nil, contract.ErrBadRequest(fmt.Sprintf("不支持的音频格式 %q（可选 original / mp3）", req.AudioFormat))
	}

	codecRaw := strings.ToLower(strings.TrimSpace(req.Codec))
	codec := ""
	if codecRaw != "" && codecRaw != "auto" {
		codec = normalizePreferredCodec(codecRaw)
		if codec == "" {
			return nil, contract.ErrBadRequest(fmt.Sprintf("不支持的视频编码 %q（可选 h264 / h265 / av1）", req.Codec))
		}
	}

	if req.QN < 0 {
		return nil, contract.ErrBadRequest("画质编号 qn 不能为负数")
	}
	if req.AudioID < 0 {
		return nil, contract.ErrBadRequest("音轨编号 audio_id 不能为负数")
	}

	quality := strings.ToLower(strings.TrimSpace(req.Quality))
	if quality == "auto" {
		quality = ""
	}
	if req.QN > 0 {
		quality = strconv.Itoa(req.QN)
	}

	threads := req.Threads
	if threads == 0 {
		threads = cfg.DefaultThreads
	} else if threads < MinDownloadThreads || threads > MaxDownloadThreads {
		return nil, contract.ErrBadRequest(fmt.Sprintf("线程数 threads 必须在 %d..%d 之间", MinDownloadThreads, MaxDownloadThreads))
	}

	if req.SpeedLimitKB < 0 {
		return nil, contract.ErrBadRequest("限速 speed_limit_kb 不能为负数")
	}
	speedLimit := req.SpeedLimitKB
	if speedLimit == 0 && cfg.SpeedLimitKB > 0 {
		speedLimit = cfg.SpeedLimitKB
	}

	tmpl := strings.TrimSpace(req.FilenameTemplate)
	if tmpl == "" {
		tmpl = cfg.DefaultFilenameTemplate
	}

	mirrorFallback := cfg.cdnMirrorFallbackEnabled()
	if req.CDNMirrorFallback != nil {
		mirrorFallback = *req.CDNMirrorFallback
	}
	preferMirror := cfg.PreferMirror
	if req.PreferMirror != nil {
		preferMirror = *req.PreferMirror
	}

	extras := req.Extras
	extras.SubtitleFormat = strings.ToLower(strings.TrimSpace(extras.SubtitleFormat))
	if extras.SubtitleFormat == "" {
		extras.SubtitleFormat = "srt"
	}
	switch extras.SubtitleFormat {
	case "srt", "ass", "json":
	default:
		return nil, contract.ErrBadRequest(fmt.Sprintf("不支持的字幕格式 %q（可选 srt / ass / json）", req.Extras.SubtitleFormat))
	}

	extras.DanmakuFormat = strings.ToLower(strings.TrimSpace(extras.DanmakuFormat))
	if extras.DanmakuFormat == "" {
		extras.DanmakuFormat = "xml"
	}
	switch extras.DanmakuFormat {
	case "xml", "ass":
	default:
		return nil, contract.ErrBadRequest(fmt.Sprintf("不支持的弹幕格式 %q（可选 xml / ass）", req.Extras.DanmakuFormat))
	}

	extras.MetadataFormat = strings.ToLower(strings.TrimSpace(extras.MetadataFormat))
	if extras.MetadataFormat == "" {
		extras.MetadataFormat = "nfo"
	}
	switch extras.MetadataFormat {
	case "nfo", "json":
	default:
		return nil, contract.ErrBadRequest(fmt.Sprintf("不支持的元数据格式 %q（可选 nfo / json）", req.Extras.MetadataFormat))
	}

	return &normalizedDownloadRequest{
		urls:              rawInputs,
		quality:           quality,
		qn:                req.QN,
		codec:             codec,
		audioID:           req.AudioID,
		mode:              mode,
		container:         container,
		audioFormat:       audioFormat,
		filenameTemplate:  tmpl,
		threads:           threads,
		speedLimitKB:      speedLimit,
		cdnMirrorFallback: mirrorFallback,
		preferMirror:      preferMirror,
		extras:            extras,
		cookie:            strings.TrimSpace(req.Cookie),
	}, nil
}
