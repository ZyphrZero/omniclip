package bilibili

import (
	"bytes"
	"context"
	"crypto/md5"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ZyphrZero/omniclip/internal/contract"
	"github.com/ZyphrZero/omniclip/internal/httpx/httpxtest"
)

// --- Synthetic valid fMP4 test fixture builder (zero external dependencies) ---

func makeDLBox(boxType string, payload []byte) []byte {
	out := make([]byte, 8+len(payload))
	binary.BigEndian.PutUint32(out[0:4], uint32(len(out)))
	copy(out[4:8], boxType)
	copy(out[8:], payload)
	return out
}

func makeDLFullBox(boxType string, version byte, flags uint32, body []byte) []byte {
	p := make([]byte, 4+len(body))
	p[0] = version
	p[1] = byte(flags >> 16)
	p[2] = byte(flags >> 8)
	p[3] = byte(flags)
	copy(p[4:], body)
	return makeDLBox(boxType, p)
}

func wrapDLContainer(boxType string, children ...[]byte) []byte {
	var body bytes.Buffer
	for _, c := range children {
		body.Write(c)
	}
	return makeDLBox(boxType, body.Bytes())
}

func buildTestFMP4Stream(trackID, timescale uint32, fragCount, fragPayloadBytes int, seed byte) []byte {
	ftyp := makeDLBox("ftyp", append([]byte("iso5\x00\x00\x02\x00"), []byte("iso5mp41")...))

	mvhdBody := make([]byte, 96)
	binary.BigEndian.PutUint32(mvhdBody[8:12], 1000)
	binary.BigEndian.PutUint32(mvhdBody[12:16], uint32(fragCount*1000))
	binary.BigEndian.PutUint32(mvhdBody[92:96], trackID+1)
	mvhd := makeDLFullBox("mvhd", 0, 0, mvhdBody)

	tkhdBody := make([]byte, 80)
	binary.BigEndian.PutUint32(tkhdBody[8:12], trackID)
	tkhd := makeDLFullBox("tkhd", 0, 3, tkhdBody)

	mdhdBody := make([]byte, 20)
	binary.BigEndian.PutUint32(mdhdBody[8:12], timescale)
	mdhd := makeDLFullBox("mdhd", 0, 0, mdhdBody)
	mdia := wrapDLContainer("mdia", mdhd)
	trak := wrapDLContainer("trak", tkhd, mdia)

	trexBody := make([]byte, 20)
	binary.BigEndian.PutUint32(trexBody[0:4], trackID)
	binary.BigEndian.PutUint32(trexBody[4:8], 1)
	trex := makeDLFullBox("trex", 0, 0, trexBody)
	mvex := wrapDLContainer("mvex", trex)

	moov := wrapDLContainer("moov", mvhd, trak, mvex)
	sidx := makeDLBox("sidx", make([]byte, 24))

	var out bytes.Buffer
	out.Write(ftyp)
	out.Write(moov)
	out.Write(sidx)

	for i := 0; i < fragCount; i++ {
		mfhdBody := make([]byte, 4)
		binary.BigEndian.PutUint32(mfhdBody[0:4], uint32(i+1))
		mfhd := makeDLFullBox("mfhd", 0, 0, mfhdBody)

		tfhdBody := make([]byte, 4)
		binary.BigEndian.PutUint32(tfhdBody[0:4], trackID)
		tfhd := makeDLFullBox("tfhd", 0, 0x020000, tfhdBody)

		tfdtBody := make([]byte, 4)
		binary.BigEndian.PutUint32(tfdtBody[0:4], uint32(i*1000))
		tfdt := makeDLFullBox("tfdt", 0, 0, tfdtBody)

		trunBody := make([]byte, 8)
		binary.BigEndian.PutUint32(trunBody[0:4], 1)
		binary.BigEndian.PutUint32(trunBody[4:8], 128)
		trun := makeDLFullBox("trun", 0, 0x000001, trunBody)

		traf := wrapDLContainer("traf", tfhd, tfdt, trun)
		moof := wrapDLContainer("moof", mfhd, traf)

		payload := make([]byte, fragPayloadBytes)
		for j := range payload {
			payload[j] = byte((int(seed) + i*31 + j) % 251)
		}
		mdat := makeDLBox("mdat", payload)
		out.Write(moof)
		out.Write(mdat)
	}
	return out.Bytes()
}

func md5Hex(data []byte) string {
	sum := md5.Sum(data)
	return hex.EncodeToString(sum[:])
}

func serveRangedBytes(w http.ResponseWriter, r *http.Request, data []byte, contentType, etag string) {
	if contentType != "" {
		w.Header().Set("Content-Type", contentType)
	}
	if etag != "" {
		w.Header().Set("ETag", etag)
	}
	w.Header().Set("Accept-Ranges", "bytes")

	rangeHdr := r.Header.Get("Range")
	if rangeHdr == "" {
		w.Header().Set("Content-Length", strconv.Itoa(len(data)))
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(data)
		return
	}
	// Parse bytes=start-end
	spec := strings.TrimPrefix(rangeHdr, "bytes=")
	parts := strings.SplitN(spec, "-", 2)
	start, err1 := strconv.Atoi(parts[0])
	end := len(data) - 1
	if len(parts) == 2 && parts[1] != "" {
		if parsedEnd, err2 := strconv.Atoi(parts[1]); err2 == nil && parsedEnd < len(data) {
			end = parsedEnd
		}
	}
	if err1 != nil || start < 0 || start >= len(data) || end < start {
		w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
		return
	}
	slice := data[start : end+1]
	w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, end, len(data)))
	w.Header().Set("Content-Length", strconv.Itoa(len(slice)))
	w.WriteHeader(http.StatusPartialContent)
	_, _ = w.Write(slice)
}

func waitForTaskStatus(t *testing.T, dm *DownloadManager, id string, want DownloadStatus, timeout time.Duration) *DownloadTask {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		task, err := dm.GetTask(id)
		if err != nil {
			t.Fatalf("GetTask(%q) error: %v", id, err)
		}
		if task.Status == want {
			return task
		}
		if want == DownloadStatusCompleted && task.Status == DownloadStatusFailed {
			t.Fatalf("task %s failed unexpectedly: %s (warnings=%v)", id, task.Error, task.Warnings)
		}
		time.Sleep(15 * time.Millisecond)
	}
	task, _ := dm.GetTask(id)
	t.Fatalf("timed out waiting for task %s status=%s (last=%+v)", id, want, task)
	return nil
}

// --- 1. Config & Request Validation Tests ---

func TestDownloadConfigAndRequestValidation(t *testing.T) {
	cfg := normalizeDownloadConfig(DownloadConfig{
		MaxConcurrency:   99,
		DefaultThreads:   99,
		ChunkSizeMB:      99,
		MergeConcurrency: 99,
		SpeedLimitKB:     -5,
	})
	if cfg.MaxConcurrency != MaxDownloadConcurrency ||
		cfg.DefaultThreads != MaxDownloadThreads ||
		cfg.ChunkSizeMB != MaxDownloadChunkSizeMB ||
		cfg.MergeConcurrency != MaxDownloadMergeConcurrency ||
		cfg.SpeedLimitKB != 0 ||
		!cfg.cdnMirrorFallbackEnabled() {
		t.Fatalf("unexpected clamped DownloadConfig: %+v", cfg)
	}

	p := New(nil)
	dm, err := NewDownloadManager(p, DownloadConfig{
		DownloadDir:   t.TempDir(),
		DisableFFmpeg: true,
	})
	if err != nil {
		t.Fatalf("NewDownloadManager failed: %v", err)
	}
	defer func() { _ = dm.Close() }()

	info := dm.ConfigInfo()
	if !info.Enabled || info.FFmpegAvailable || info.MuxMode != DownloadMuxerFMP4 || info.MaxThreads != MaxDownloadThreads || !info.CDNMirrorFallback {
		t.Fatalf("unexpected ConfigInfo: %+v", info)
	}

	badReqs := []struct {
		name string
		req  CreateDownloadRequest
	}{
		{"empty", CreateDownloadRequest{}},
		{"too many urls", CreateDownloadRequest{URLs: slices.Repeat([]string{"BV1xx411c7mD"}, MaxBatchDownloadURLs+1)}},
		{"bad mode", CreateDownloadRequest{URL: "BV1xx411c7mD", Mode: "invalid"}},
		{"bad container", CreateDownloadRequest{URL: "BV1xx411c7mD", Container: "avi"}},
		{"bad audio format", CreateDownloadRequest{URL: "BV1xx411c7mD", AudioFormat: "wav"}},
		{"bad codec", CreateDownloadRequest{URL: "BV1xx411c7mD", Codec: "vp9"}},
		{"threads > 10", CreateDownloadRequest{URL: "BV1xx411c7mD", Threads: 11}},
		{"negative speed", CreateDownloadRequest{URL: "BV1xx411c7mD", SpeedLimitKB: -1}},
		{"bad subtitle fmt", CreateDownloadRequest{URL: "BV1xx411c7mD", Extras: DownloadExtrasOptions{SubtitleFormat: "vtt"}}},
		{"bad danmaku fmt", CreateDownloadRequest{URL: "BV1xx411c7mD", Extras: DownloadExtrasOptions{DanmakuFormat: "json"}}},
		{"bad metadata fmt", CreateDownloadRequest{URL: "BV1xx411c7mD", Extras: DownloadExtrasOptions{MetadataFormat: "yaml"}}},
		{"evil host", CreateDownloadRequest{URL: "https://evil.example.com/video/BV1xx411c7mD"}},
		{"unsupported opus", CreateDownloadRequest{URL: "https://www.bilibili.com/opus/123456"}},
		{"unknown bare id", CreateDownloadRequest{URL: "not-a-bilibili-id"}},
	}
	for _, tc := range badReqs {
		t.Run(tc.name, func(t *testing.T) {
			_, err := dm.CreateTasks(context.Background(), tc.req)
			var appErr *contract.AppError
			if !errors.As(err, &appErr) || appErr.Code != contract.CodeBadRequest {
				t.Fatalf("expected 400 AppError for %s, got %v", tc.name, err)
			}
		})
	}

	if _, err := dm.GetTask("nonexistent"); err == nil {
		t.Fatal("expected 404 on GetTask(nonexistent)")
	}

	// Scheme-less Bilibili share URLs are accepted via shareurl.ExtractBareURL, while non-video paths stay rejected.
	for _, tc := range []struct {
		in   string
		want string
	}{
		{"b23.tv/BV1xx411c7mD", "https://b23.tv/BV1xx411c7mD"},
		{"看这个视频 www.bilibili.com/video/BV1xx411c7mD?p=2 太强了", "https://www.bilibili.com/video/BV1xx411c7mD?p=2"},
		{"space.bilibili.com/12345", "https://space.bilibili.com/12345"},
		{"BV1xx411c7mD", "BV1xx411c7mD"},
	} {
		got, err := validateBiliDownloadInput(tc.in)
		if err != nil || got != tc.want {
			t.Errorf("validateBiliDownloadInput(%q) = (%q, %v), want (%q, nil)", tc.in, got, err, tc.want)
		}
	}
	if _, err := validateBiliDownloadInput("www.bilibili.com/opus/123456"); err == nil {
		t.Error("validateBiliDownloadInput must reject scheme-less /opus/ URL")
	}
}

// --- 2. Integrity Helpers (SpeedLimiter, Content-Range, ETag-MD5, SpeedTracker) ---

func TestDownloadIntegrityHelpers(t *testing.T) {
	// 1. SpeedLimiter respects rate and context cancellation.
	lim := NewSpeedLimiter(20 * 1024) // 20 KB/s (burst ~16 KiB)
	start := time.Now()
	if err := lim.WaitN(context.Background(), 20*1024); err != nil {
		t.Fatalf("SpeedLimiter.WaitN failed: %v", err)
	}
	if elapsed := time.Since(start); elapsed < 100*time.Millisecond {
		t.Fatalf("expected SpeedLimiter to throttle 20KB over 16KB burst, took %v", elapsed)
	}

	cancelCtx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := lim.WaitN(cancelCtx, 100*1024); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled from SpeedLimiter, got %v", err)
	}

	// 2. Strict 206 Content-Range verification.
	if s, e, tot, err := verifyContentRange206("bytes 4096-8191/16384", 4096, 16384); err != nil || s != 4096 || e != 8191 || tot != 16384 {
		t.Fatalf("valid Content-Range failed: %d-%d/%d err=%v", s, e, tot, err)
	}
	if _, _, _, err := verifyContentRange206("bytes 0-4095/16384", 4096, 16384); !errors.Is(err, ErrInvalidContentRange) {
		t.Fatalf("expected ErrInvalidContentRange on start mismatch, got %v", err)
	}
	if _, _, _, err := verifyContentRange206("bytes 4096-8191/20000", 4096, 16384); !errors.Is(err, ErrRemoteSizeChanged) {
		t.Fatalf("expected ErrRemoteSizeChanged on total mismatch, got %v", err)
	}
	if _, _, _, err := verifyContentRange206("bytes 0-0/*", 0, 100); !errors.Is(err, ErrInvalidContentRange) {
		t.Fatalf("expected ErrInvalidContentRange on wildcard total, got %v", err)
	}

	// 3. ETag-MD5 extraction, consistency tracking, and full-file MD5 check.
	if got := extractMD5FromETag(`W/"D41D8CD98F00B204E9800998ECF8427E"`); got != "d41d8cd98f00b204e9800998ecf8427e" {
		t.Fatalf("unexpected 32-hex ETag MD5: %q", got)
	}
	if got := extractMD5FromETag(`"d41d8cd98f00b204e9800998ecf8427e-4"`); got != "" {
		t.Fatalf("multipart ETag must be ignored, got %q", got)
	}

	tracker := NewETagMD5Tracker("")
	if err := tracker.Observe(`"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"`); err != nil {
		t.Fatalf("first Observe failed: %v", err)
	}
	if err := tracker.Observe(`"non-md5-etag-ignored"`); err != nil {
		t.Fatalf("non-md5 Observe should be ignored: %v", err)
	}
	if err := tracker.Observe(`"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"`); !errors.Is(err, ErrETagMismatch) {
		t.Fatalf("expected ErrETagMismatch on conflicting MD5 ETag, got %v", err)
	}

	tmpFile := filepath.Join(t.TempDir(), "sample.bin")
	payload := []byte("hello bilibili integrity test payload")
	if err := os.WriteFile(tmpFile, payload, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := VerifyFileMD5(context.Background(), tmpFile, md5Hex(payload)); err != nil {
		t.Fatalf("VerifyFileMD5 valid failed: %v", err)
	}
	if err := VerifyFileMD5(context.Background(), tmpFile, "00000000000000000000000000000000"); !errors.Is(err, ErrMD5ChecksumMismatch) {
		t.Fatalf("expected ErrMD5ChecksumMismatch, got %v", err)
	}

	// 4. EMA SpeedTracker with mock clock.
	now := time.Unix(1_700_000_000, 0)
	st := newSpeedTrackerWithClock(func() time.Time { return now })
	st.Reset(0)
	now = now.Add(1 * time.Second)
	spd, eta := st.Sample(1000, 5000)
	if spd != 1000 || eta != 4 {
		t.Fatalf("expected speed=1000 eta=4, got speed=%v eta=%d", spd, eta)
	}
	now = now.Add(1 * time.Second)
	spd2, eta2 := st.Sample(3000, 5000) // inst=2000, ema=0.3*2000 + 0.7*1000 = 1300
	if spd2 != 1300 || eta2 != 2 {
		t.Fatalf("expected ema speed=1300 eta=2, got speed=%v eta=%d", spd2, eta2)
	}
}

// --- 3. Store Jail & Collision Safety Tests ---

func TestDownloadStoreJailAndUniqueNames(t *testing.T) {
	root := t.TempDir()
	store, err := newDownloadStore(root)
	if err != nil {
		t.Fatalf("newDownloadStore failed: %v", err)
	}

	for _, unsafe := range []string{
		"", ".", "..", "../escape.mp4", `..\escape.mp4`, "sub/file.mp4", ".state", ".hidden.mp4", "a\x00b.mp4",
		"C:escape.mp4", `C:\escape.mp4`, "video.mp4:stream", "video.mp4:Zone.Identifier",
	} {
		if _, err := store.ResolveOutputPath(unsafe, false); err == nil {
			t.Errorf("ResolveOutputPath(%q) unexpectedly succeeded", unsafe)
		}
	}

	// Symlink escape guard (skip cleanly if OS blocks unprivileged symlink creation).
	outsideFile := filepath.Join(t.TempDir(), "secret.txt")
	_ = os.WriteFile(outsideFile, []byte("secret"), 0o600)
	symPath := filepath.Join(root, "escape_link.mp4")
	if symErr := os.Symlink(outsideFile, symPath); symErr == nil {
		if _, err := store.ResolveOutputPath("escape_link.mp4", true); err == nil {
			t.Fatal("ResolveOutputPath must reject symlink pointing outside DownloadDir")
		}
	}

	// Unique filename allocation avoids collisions cleanly.
	b1, a1, err := store.AllocateUniqueFilename("demo", ".mp4", "bili_dl_1111aaaa")
	if err != nil || b1 != "demo.mp4" {
		t.Fatalf("first alloc = (%q, %v)", b1, err)
	}
	_ = os.WriteFile(a1, []byte("1"), 0o644)

	b2, a2, err := store.AllocateUniqueFilename("demo", ".mp4", "bili_dl_1111aaaa")
	if err != nil || b2 != "demo_1111aaaa.mp4" {
		t.Fatalf("second alloc = (%q, %v)", b2, err)
	}
	_ = os.WriteFile(a2, []byte("2"), 0o644)

	b3, _, err := store.AllocateUniqueFilename("demo", ".mp4", "bili_dl_1111aaaa")
	if err != nil || b3 != "demo_(2).mp4" {
		t.Fatalf("third alloc = (%q, %v)", b3, err)
	}
}

// --- 4. FFmpeg Bili23 Command Matrix & Watchdog Subprocess Tests ---

func TestBuildFFmpegArgsBili23Matrix(t *testing.T) {
	// 1. MP4 H.264 + FLAC -> includes -strict unofficial & +faststart & -c:v:0 copy & -c:a copy.
	args1, err := BuildFFmpegArgs(FFmpegMuxSpec{
		Mode:           DownloadModeVideoAudio,
		Container:      DownloadContainerMP4,
		AudioFormat:    DownloadAudioFormatOriginal,
		VideoCodec:     "h264",
		AudioTrackFmt:  "flac",
		VideoPath:      "v.m4s",
		AudioPath:      "a.m4s",
		FFMetadataPath: "meta.txt",
		CoverPath:      "cover.jpg",
		CoverMIME:      "image/jpeg",
		OutputPath:     "out.mp4",
	})
	if err != nil {
		t.Fatalf("BuildFFmpegArgs MP4+FLAC failed: %v", err)
	}
	joined1 := strings.Join(args1, " ")
	for _, want := range []string{"-c:v:0 copy", "-c:a copy", "-strict unofficial", "-movflags +faststart", "-map_chapters 2", "-disposition:v:1 attached_pic"} {
		if !strings.Contains(joined1, want) {
			t.Errorf("MP4+FLAC args missing %q: %s", want, joined1)
		}
	}

	// 2. MKV HEVC + cover -> includes -tag:v:0 hvc1 & -attach, no +faststart.
	args2, err := BuildFFmpegArgs(FFmpegMuxSpec{
		Mode:          DownloadModeVideoAudio,
		Container:     DownloadContainerMKV,
		VideoCodec:    "h265",
		AudioTrackFmt: "m4a",
		VideoPath:     "v.m4s",
		AudioPath:     "a.m4s",
		CoverPath:     "cover.png",
		CoverMIME:     "image/png",
		OutputPath:    "out.mkv",
	})
	if err != nil {
		t.Fatalf("BuildFFmpegArgs MKV+HEVC failed: %v", err)
	}
	joined2 := strings.Join(args2, " ")
	for _, want := range []string{"-tag:v:0 hvc1", "-attach cover.png", "mimetype=image/png"} {
		if !strings.Contains(joined2, want) {
			t.Errorf("MKV+HEVC args missing %q: %s", want, joined2)
		}
	}
	if strings.Contains(joined2, "+faststart") {
		t.Errorf("MKV args must not include +faststart: %s", joined2)
	}

	// 3. Audio-only MP3 / FLAC / EAC3.
	argsMP3, err := BuildFFmpegArgs(FFmpegMuxSpec{
		Mode: DownloadModeAudioOnly, AudioFormat: DownloadAudioFormatMP3, AudioPath: "a.m4s", OutputPath: "out.mp3",
	})
	if err != nil || !strings.Contains(strings.Join(argsMP3, " "), "-c:a libmp3lame") {
		t.Fatalf("unexpected MP3 args: %v err=%v", argsMP3, err)
	}
	argsFLAC, err := BuildFFmpegArgs(FFmpegMuxSpec{
		Mode: DownloadModeAudioOnly, AudioFormat: DownloadAudioFormatOriginal, AudioTrackFmt: "flac", AudioPath: "a.m4s", OutputPath: "out.flac",
	})
	if err != nil || !strings.Contains(strings.Join(argsFLAC, " "), "-f flac") {
		t.Fatalf("unexpected FLAC args: %v err=%v", argsFLAC, err)
	}
	argsEAC3, err := BuildFFmpegArgs(FFmpegMuxSpec{
		Mode: DownloadModeAudioOnly, AudioFormat: DownloadAudioFormatOriginal, AudioTrackFmt: "ec3", AudioPath: "a.m4s", OutputPath: "out.eac3",
	})
	if err != nil || !strings.Contains(strings.Join(argsEAC3, " "), "-f eac3") {
		t.Fatalf("unexpected EAC3 args: %v err=%v", argsEAC3, err)
	}

	// 3b. Audio-only DASH AAC (`m4s`) with cover embedding + findBestAACFallbackStream with `m4s`/`aac`.
	argsM4SCover, err := BuildFFmpegArgs(FFmpegMuxSpec{
		Mode:          DownloadModeAudioOnly,
		AudioFormat:   DownloadAudioFormatOriginal,
		AudioTrackFmt: "m4s",
		AudioPath:     "a.m4s",
		CoverPath:     "cover.jpg",
		CoverMIME:     "image/jpeg",
		OutputPath:    "out.m4a",
	})
	if err != nil {
		t.Fatalf("BuildFFmpegArgs audio_only m4s+cover failed: %v", err)
	}
	joinedM4S := strings.Join(argsM4SCover, " ")
	for _, want := range []string{"-i cover.jpg", "-map 0:a:0", "-map 1:v:0", "-c:a copy", "-c:v copy", "-disposition:v:0 attached_pic", "-movflags +faststart"} {
		if !strings.Contains(joinedM4S, want) {
			t.Errorf("audio_only m4s+cover args missing %q: %s", want, joinedM4S)
		}
	}
	fbM4S := findBestAACFallbackStream([]ResolvedStream{
		{ID: 30251, Format: "flac", Codec: "flac", Candidates: []CDNCandidate{{URL: "https://a/f"}}},
		{ID: 30299, Format: "m4s", Codec: "aac", Candidates: []CDNCandidate{{URL: "https://a/m"}}},
	}, 30251)
	if fbM4S == nil || fbM4S.ID != 30299 {
		t.Fatalf("findBestAACFallbackStream missed m4s/aac stream: %+v", fbM4S)
	}

	// 4. Multi-segment FLV/MP4 concat honoring mode, audio_format, and cover embedding.
	argsConcat, err := BuildFFmpegArgs(FFmpegMuxSpec{
		Mode:           DownloadModeVideoAudio,
		Container:      DownloadContainerMP4,
		ConcatSegments: []string{"s0.flv", "s1.flv"},
		ConcatListPath: "concat.txt",
		CoverPath:      "cover.jpg",
		CoverMIME:      "image/jpeg",
		OutputPath:     "joined.mp4",
	})
	joinedConcat := strings.Join(argsConcat, " ")
	if err != nil || !strings.Contains(joinedConcat, "-f concat -safe 0 -i concat.txt") || !strings.Contains(joinedConcat, "-map 0:v:0 -map 0:a?") || !strings.Contains(joinedConcat, "-disposition:v:1 attached_pic") {
		t.Fatalf("unexpected concat video_audio args: %v err=%v", argsConcat, err)
	}

	argsConcatMP3, err := BuildFFmpegArgs(FFmpegMuxSpec{
		Mode:           DownloadModeAudioOnly,
		AudioFormat:    DownloadAudioFormatMP3,
		ConcatSegments: []string{"s0.flv", "s1.flv"},
		ConcatListPath: "concat.txt",
		CoverPath:      "cover.jpg",
		CoverMIME:      "image/jpeg",
		OutputPath:     "joined.mp3",
	})
	joinedConcatMP3 := strings.Join(argsConcatMP3, " ")
	for _, want := range []string{"-map 0:a:0", "-map 1:v:0", "-c:a libmp3lame", "-id3v2_version 3", "-disposition:v:0 attached_pic"} {
		if err != nil || !strings.Contains(joinedConcatMP3, want) {
			t.Fatalf("concat audio_only mp3 missing %q: %s (err=%v)", want, joinedConcatMP3, err)
		}
	}
	if strings.Contains(joinedConcatMP3, "+faststart") {
		t.Errorf("concat audio_only mp3 must not emit +faststart: %s", joinedConcatMP3)
	}

	argsConcatAudOrig, err := BuildFFmpegArgs(FFmpegMuxSpec{
		Mode:           DownloadModeAudioOnly,
		AudioFormat:    DownloadAudioFormatOriginal,
		ConcatSegments: []string{"s0.flv", "s1.flv"},
		ConcatListPath: "concat.txt",
		OutputPath:     "joined.m4a",
	})
	joinedConcatAudOrig := strings.Join(argsConcatAudOrig, " ")
	for _, want := range []string{"-map 0:a:0", "-vn", "-c:a copy", "-movflags +faststart"} {
		if err != nil || !strings.Contains(joinedConcatAudOrig, want) {
			t.Fatalf("concat audio_only original missing %q: %s (err=%v)", want, joinedConcatAudOrig, err)
		}
	}

	argsConcatVidOnly, err := BuildFFmpegArgs(FFmpegMuxSpec{
		Mode:           DownloadModeVideoOnly,
		Container:      DownloadContainerMKV,
		VideoCodec:     "h265",
		ConcatSegments: []string{"s0.flv", "s1.flv"},
		ConcatListPath: "concat.txt",
		CoverPath:      "cover.png",
		CoverMIME:      "image/png",
		OutputPath:     "joined.mkv",
	})
	joinedConcatVidOnly := strings.Join(argsConcatVidOnly, " ")
	for _, want := range []string{"-map 0:v:0", "-c:v:0 copy -an", "-tag:v:0 hvc1", "-attach cover.png"} {
		if err != nil || !strings.Contains(joinedConcatVidOnly, want) {
			t.Fatalf("concat video_only mkv missing %q: %s (err=%v)", want, joinedConcatVidOnly, err)
		}
	}
	if strings.Contains(joinedConcatVidOnly, "+faststart") {
		t.Errorf("concat video_only mkv must not emit +faststart: %s", joinedConcatVidOnly)
	}
}

func TestFFmpegHelperSubprocess(t *testing.T) {
	mode := os.Getenv("OMNICLIP_FFMPEG_HELPER")
	if mode == "" {
		return
	}
	switch mode {
	case "pipes":
		// Emit >128 KiB on BOTH stdout and stderr simultaneously to prove concurrent draining never deadlocks.
		line := strings.Repeat("X", 1024) + "\n"
		for i := 0; i < 160; i++ {
			_, _ = os.Stdout.WriteString(line)
			_, _ = os.Stderr.WriteString(line)
		}
		os.Exit(0)
	case "hang":
		time.Sleep(10 * time.Second)
		os.Exit(0)
	case "fail":
		_, _ = os.Stderr.WriteString("synthetic ffmpeg mux error detail")
		os.Exit(1)
	}
}

func TestFFmpegWatchdogAndConcurrentPipes(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable failed: %v", err)
	}
	helperArgs := []string{"-test.run=^TestFFmpegHelperSubprocess$"}

	// 1. Heavy simultaneous stdout + stderr completes without deadlock.
	t.Setenv("OMNICLIP_FFMPEG_HELPER", "pipes")
	if err := runFFmpegWithWatchdog(context.Background(), exe, helperArgs, 5*time.Second); err != nil {
		t.Fatalf("concurrent pipe drain failed: %v", err)
	}

	// 2. Watchdog kills hung process cleanly.
	t.Setenv("OMNICLIP_FFMPEG_HELPER", "hang")
	start := time.Now()
	err = runFFmpegWithWatchdog(context.Background(), exe, helperArgs, 150*time.Millisecond)
	if err == nil || !strings.Contains(err.Error(), "timed out") {
		t.Fatalf("expected watchdog timeout error, got %v", err)
	}
	if elapsed := time.Since(start); elapsed > 4*time.Second {
		t.Fatalf("watchdog took too long to terminate hung child: %v", elapsed)
	}

	// 3. Non-zero exit captures stderr tail.
	t.Setenv("OMNICLIP_FFMPEG_HELPER", "fail")
	err = runFFmpegWithWatchdog(context.Background(), exe, helperArgs, 5*time.Second)
	if err == nil || !strings.Contains(err.Error(), "synthetic ffmpeg mux error detail") {
		t.Fatalf("expected stderr detail in error, got %v", err)
	}
}

// --- 5. Worker Range Chunking, Progress Continuation, CDN Rotation, MD5 Auto-Redownload, 200 Fallback ---

func TestDownloadWorkerChunkingRetriesMD5AndFallbacks(t *testing.T) {
	payload := make([]byte, 20*1024) // 20 KiB -> 5 chunks of 4 KiB
	for i := range payload {
		payload[i] = byte((i*7 + 13) % 251)
	}
	wantMD5 := md5Hex(payload)

	t.Run("range_chunks_rotation_progress_continuation_and_cookie_isolation", func(t *testing.T) {
		var (
			cookieLeaks      atomic.Int32
			chunk1Primary403 atomic.Bool
			chunk2Drops      atomic.Int32
			mirrorHits       atomic.Int32
		)

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Header.Get("Cookie") != "" {
				cookieLeaks.Add(1)
			}
			if r.Header.Get("Accept-Encoding") != "identity" {
				t.Errorf("expected Accept-Encoding: identity, got %q", r.Header.Get("Accept-Encoding"))
			}
			origHost := r.Header.Get(httpxtest.HeaderOriginalHost)
			rangeHdr := r.Header.Get("Range")

			// Primary host fails chunk 1 (offset 4096) with 403 to trigger Tier 2 CDN rotation to mirror!
			if origHost == "upos-sz-mirrorhw.bilivideo.com" && strings.HasPrefix(rangeHdr, "bytes=4096-") {
				chunk1Primary403.Store(true)
				w.WriteHeader(http.StatusForbidden)
				return
			}
			if origHost == "upos-sz-mirrorcos.bilivideo.com" {
				mirrorHits.Add(1)
			}

			// Chunk 2 (offset 8192): deliver only first 1024 bytes then truncate body to trigger progress-aware continuation!
			if strings.HasPrefix(rangeHdr, "bytes=8192-12287") && chunk2Drops.Add(1) == 1 {
				w.Header().Set("Content-Type", "video/mp4")
				w.Header().Set("ETag", `"`+wantMD5+`"`)
				w.Header().Set("Content-Range", fmt.Sprintf("bytes 8192-12287/%d", len(payload)))
				w.Header().Set("Content-Length", "4096")
				w.WriteHeader(http.StatusPartialContent)
				_, _ = w.Write(payload[8192 : 8192+1024])
				if fl, ok := w.(http.Flusher); ok {
					fl.Flush()
				}
				// Force abrupt close mid-chunk via hijack!
				if hj, ok := w.(http.Hijacker); ok {
					if conn, _, err := hj.Hijack(); err == nil {
						_ = conn.Close()
					}
				}
				return
			}

			serveRangedBytes(w, r, payload, "video/mp4", `"`+wantMD5+`"`)
		}))
		defer srv.Close()

		client := httpxtest.NewHostRewriteClient(srv)
		hh := NewHostHealth()
		partPath := filepath.Join(t.TempDir(), "video.part")
		cands := []CDNCandidate{
			{URL: "https://upos-sz-mirrorhw.bilivideo.com/v.m4s", Host: "upos-sz-mirrorhw.bilivideo.com", IsOriginal: true},
			{URL: "https://upos-sz-mirrorcos.bilivideo.com/v.m4s", Host: "upos-sz-mirrorcos.bilivideo.com", IsOriginal: false},
		}

		res, err := downloadStreamWithIntegrity(context.Background(), streamDownloadRequest{
			PartPath:         partPath,
			Candidates:       cands,
			Referer:          "https://www.bilibili.com/video/BV1xx411c7mD",
			Threads:          4,
			ChunkSize:        4096,
			HostHealth:       hh,
			ProbeClient:      client,
			StreamClient:     newStreamingHTTPClient(client),
			RetryBaseDelay:   10 * time.Millisecond,
			ReadStallTimeout: 5 * time.Second,
		})
		if err != nil {
			t.Fatalf("downloadStreamWithIntegrity failed: %v", err)
		}
		if cookieLeaks.Load() != 0 {
			t.Fatalf("CDN requests leaked Cookie header %d times!", cookieLeaks.Load())
		}
		if !chunk1Primary403.Load() || mirrorHits.Load() == 0 {
			t.Fatalf("expected 403 rotation to mirror host, primary403=%v mirrorHits=%d", chunk1Primary403.Load(), mirrorHits.Load())
		}
		if chunk2Drops.Load() != 1 {
			t.Fatalf("expected chunk 2 progress-aware continuation after 1 drop, drops=%d", chunk2Drops.Load())
		}
		if res.TotalBytes != int64(len(payload)) || res.MD5 != wantMD5 {
			t.Fatalf("unexpected download result: %+v", res)
		}
		gotBytes, err := os.ReadFile(partPath)
		if err != nil || !bytes.Equal(gotBytes, payload) {
			t.Fatalf("downloaded bytes mismatch (len=%d want=%d err=%v)", len(gotBytes), len(payload), err)
		}
	})

	t.Run("md5_mismatch_demotes_host_and_auto_redownloads", func(t *testing.T) {
		corrupt := slices.Clone(payload)
		corrupt[len(corrupt)-1] ^= 0xFF
		var goodHostHits atomic.Int32

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			origHost := r.Header.Get(httpxtest.HeaderOriginalHost)
			if origHost == "corrupt.bilivideo.com" {
				// Advertise valid MD5 ETag while serving corrupted body!
				serveRangedBytes(w, r, corrupt, "video/mp4", `"`+wantMD5+`"`)
				return
			}
			goodHostHits.Add(1)
			serveRangedBytes(w, r, payload, "video/mp4", `"`+wantMD5+`"`)
		}))
		defer srv.Close()

		client := httpxtest.NewHostRewriteClient(srv)
		hh := NewHostHealth()
		partPath := filepath.Join(t.TempDir(), "md5.part")
		cands := []CDNCandidate{
			{URL: "https://corrupt.bilivideo.com/v.m4s", Host: "corrupt.bilivideo.com", IsOriginal: true},
			{URL: "https://good.bilivideo.com/v.m4s", Host: "good.bilivideo.com", IsOriginal: true},
		}

		res, err := downloadStreamWithIntegrity(context.Background(), streamDownloadRequest{
			PartPath:         partPath,
			Candidates:       cands,
			Threads:          2,
			ChunkSize:        4096,
			HostHealth:       hh,
			ProbeClient:      client,
			StreamClient:     newStreamingHTTPClient(client),
			RetryBaseDelay:   10 * time.Millisecond,
			ReadStallTimeout: 5 * time.Second,
		})
		if err != nil {
			t.Fatalf("expected auto-redownload to recover from MD5 mismatch, got %v", err)
		}
		if !hh.IsDemoted("corrupt.bilivideo.com", true) {
			t.Fatal("expected corrupt host to be demoted in HostHealth")
		}
		if goodHostHits.Load() == 0 || res.CDNHost != "good.bilivideo.com" {
			t.Fatalf("expected recovery from good.bilivideo.com, got %+v", res)
		}
		got, _ := os.ReadFile(partPath)
		if !bytes.Equal(got, payload) {
			t.Fatal("recovered file bytes do not match clean payload")
		}
	})

	t.Run("remote_size_change_resets_stale_part_and_200_fallback", func(t *testing.T) {
		// Server ignores Range on chunk requests (returns 200 OK full body).
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "video/mp4")
			w.Header().Set("ETag", `"`+wantMD5+`"`)
			w.Header().Set("Content-Length", strconv.Itoa(len(payload)))
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(payload)
		}))
		defer srv.Close()

		client := httpxtest.NewHostRewriteClient(srv)
		partPath := filepath.Join(t.TempDir(), "stale.part")
		_ = os.WriteFile(partPath, []byte("old stale bytes"), 0o600)
		staleState := &trackTransferState{
			TotalSize: 999999,
			ChunkSize: 4096,
			Chunks:    []chunkRange{{Index: 0, Start: 0, End: 4095, Current: 2000}},
		}

		res, err := downloadStreamWithIntegrity(context.Background(), streamDownloadRequest{
			PartPath:         partPath,
			Candidates:       []CDNCandidate{{URL: "https://upos-sz-mirrorhw.bilivideo.com/no_range.mp4", Host: "upos-sz-mirrorhw.bilivideo.com", IsOriginal: true}},
			Threads:          4,
			ChunkSize:        4096,
			HostHealth:       NewHostHealth(),
			ProbeClient:      client,
			StreamClient:     newStreamingHTTPClient(client),
			ExistingState:    staleState,
			RetryBaseDelay:   10 * time.Millisecond,
			ReadStallTimeout: 5 * time.Second,
		})
		if err != nil {
			t.Fatalf("200 fallback with stale state failed: %v", err)
		}
		if res.TotalBytes != int64(len(payload)) {
			t.Fatalf("unexpected total bytes: %d", res.TotalBytes)
		}
		got, _ := os.ReadFile(partPath)
		if !bytes.Equal(got, payload) {
			t.Fatal("200 fallback output mismatch")
		}
	})
}

// --- 6. End-to-End Manager: DASH + Pure-Go fMP4 Fallback (FLAC->AAC, MKV->MP4), Assets, Graceful Degradation, Security ---

func TestDownloadManagerEndToEndFMP4FallbackAssetsAndSecurity(t *testing.T) {
	videoBytes := buildTestFMP4Stream(1, 1000, 3, 4096, 0x11)
	aacAudioBytes := buildTestFMP4Stream(1, 48000, 3, 2048, 0x55)
	rawFLACBytes := append([]byte("fLaC\x00\x00\x00\x22"), bytes.Repeat([]byte{0xAB}, 4096)...)
	tinyJPEG := []byte{0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 'J', 'F', 'I', 'F', 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xFF, 0xD9}

	const secretSess = "SESSDATA=ultra_secret_sess_987654321"
	var (
		cdnCookieLeaks atomic.Int32
		failDanmaku    atomic.Bool
	)
	failDanmaku.Store(true) // Verify graceful degradation: danmaku failure warns but does NOT fail primary download!

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origHost := r.Header.Get(httpxtest.HeaderOriginalHost)
		switch {
		case origHost == "api.bilibili.com" && r.URL.Path == "/x/web-interface/nav":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"wbi_img": map[string]any{
						"img_url": "https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png",
						"sub_url": "https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png",
					},
				},
			})

		case origHost == "api.bilibili.com" && r.URL.Path == "/x/web-interface/view":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"bvid":     "BV17x411w7KC",
					"aid":      170001,
					"title":    "纯Go fMP4降级与附属资源测试",
					"desc":     "视频简介",
					"pic":      "https://i0.hdslb.com/bfs/archive/test_cover.jpg",
					"pubdate":  1735660800,
					"duration": 180,
					"owner":    map[string]any{"mid": 42, "name": "测试UP主", "face": "https://i0.hdslb.com/face.jpg"},
					"pages": []map[string]any{
						{"cid": 5001, "page": 1, "part": "第一讲", "duration": 180, "dimension": map[string]any{"width": 1920, "height": 1080}},
					},
				},
			})

		case origHost == "api.bilibili.com" && r.URL.Path == "/x/player/wbi/playurl":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"quality": 80,
					"dash": map[string]any{
						"duration": 180,
						"video": []map[string]any{
							{"id": 80, "baseUrl": "https://upos-sz-mirrorhw.bilivideo.com/dash_v.m4s", "bandwidth": 2000000, "codecid": 7, "codecs": "avc1.640032", "width": 1920, "height": 1080},
						},
						"audio": []map[string]any{
							{"id": 30280, "baseUrl": "https://upos-sz-mirrorhw.bilivideo.com/dash_aac.m4s", "bandwidth": 192000, "codecs": "mp4a.40.2"},
						},
						"flac": map[string]any{
							"display": true,
							"audio":   map[string]any{"id": 30251, "baseUrl": "https://upos-sz-mirrorhw.bilivideo.com/dash_flac.m4s", "bandwidth": 900000, "codecs": "fLaC"},
						},
					},
				},
			})

		case origHost == "api.bilibili.com" && r.URL.Path == "/x/player/wbi/v2":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"subtitle": map[string]any{
						"subtitles": []map[string]any{
							{"id": 1, "lan": "zh-CN", "lan_doc": "中文（简体）", "subtitle_url": "//aisubtitle.hdslb.com/bfs/subtitle/sub1.json"},
						},
					},
					"view_points": []map[string]any{
						{"content": "开场", "from": 0, "to": 60},
						{"content": "正片", "from": 60, "to": 180},
					},
				},
			})

		case origHost == "aisubtitle.hdslb.com" && r.URL.Path == "/bfs/subtitle/sub1.json":
			if r.Header.Get("Cookie") != "" {
				cdnCookieLeaks.Add(1)
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"body": []map[string]any{
					{"from": 1.0, "to": 3.5, "location": 2, "content": "欢迎观看 OmniClip 测试字幕"},
				},
			})

		case origHost == "i0.hdslb.com" && r.URL.Path == "/bfs/archive/test_cover.jpg":
			if r.Header.Get("Cookie") != "" {
				cdnCookieLeaks.Add(1)
			}
			w.Header().Set("Content-Type", "image/jpeg")
			_, _ = w.Write(tinyJPEG)

		case (origHost == "api.bilibili.com" && r.URL.Path == "/x/v2/dm/web/seg.so") || origHost == "comment.bilibili.com":
			if failDanmaku.Load() {
				w.WriteHeader(http.StatusInternalServerError)
				return
			}
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`<i><d p="1.5,1,25,16777215,1735660800,0,abc,101">高能弹幕</d></i>`))

		case origHost == "upos-sz-mirrorhw.bilivideo.com":
			if r.Header.Get("Cookie") != "" {
				cdnCookieLeaks.Add(1)
			}
			switch r.URL.Path {
			case "/dash_v.m4s":
				serveRangedBytes(w, r, videoBytes, "video/mp4", `"`+md5Hex(videoBytes)+`"`)
			case "/dash_flac.m4s":
				serveRangedBytes(w, r, rawFLACBytes, "audio/flac", `"`+md5Hex(rawFLACBytes)+`"`)
			case "/dash_aac.m4s":
				serveRangedBytes(w, r, aacAudioBytes, "audio/mp4", `"`+md5Hex(aacAudioBytes)+`"`)
			default:
				http.NotFound(w, r)
			}

		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	dlDir := t.TempDir()
	client := httpxtest.NewHostRewriteClient(srv)
	parser := New(client)
	dm, err := NewDownloadManager(parser, DownloadConfig{
		DownloadDir:    dlDir,
		DisableFFmpeg:  true, // force pure-Go fMP4 fallback!
		ChunkSizeBytes: 4096,
		RetryBaseDelay: 10 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewDownloadManager failed: %v", err)
	}
	defer func() { _ = dm.Close() }()

	created, err := dm.CreateTasks(context.Background(), CreateDownloadRequest{
		URL:       "https://www.bilibili.com/video/BV17x411w7KC",
		Container: "mkv", // should degrade to .mp4 with warning!
		AudioID:   30251, // FLAC raw stream -> should trigger ErrUnsupportedFMP4Codec -> auto-fallback to AAC 30280!
		Threads:   3,
		Cookie:    secretSess,
		Extras: DownloadExtrasOptions{
			Cover:          true,
			EmbedCover:     true,
			Subtitles:      true,
			SubtitleFormat: "srt",
			Danmaku:        true,
			DanmakuFormat:  "xml",
			Chapters:       true,
			Metadata:       true,
			MetadataFormat: "nfo",
		},
	})
	if err != nil || len(created) != 1 {
		t.Fatalf("CreateTasks failed: created=%v err=%v", created, err)
	}
	taskID := created[0].ID

	done := waitForTaskStatus(t, dm, taskID, DownloadStatusCompleted, 10*time.Second)
	if cdnCookieLeaks.Load() != 0 {
		t.Fatalf("CDN/asset endpoints leaked Cookie header %d times!", cdnCookieLeaks.Load())
	}
	if done.Muxer != DownloadMuxerFMP4 || !done.FileReady || !strings.HasSuffix(done.OutputFile, ".mp4") || done.OutputSize <= 0 {
		t.Fatalf("unexpected completed task: %+v", done)
	}
	if filepath.IsAbs(done.OutputFile) || strings.ContainsAny(done.OutputFile, `/\`) {
		t.Fatalf("OutputFile must be a relative basename, got %q", done.OutputFile)
	}
	if done.AudioID != 30280 {
		t.Fatalf("expected AudioID updated to AAC fallback 30280, got %d", done.AudioID)
	}

	// Verify warnings cover MKV->MP4, FLAC->AAC fallback, and danmaku graceful degradation.
	warnBlob := strings.Join(done.Warnings, " | ")
	for _, wantSub := range []string{"fMP4", "AAC", "弹幕"} {
		if !strings.Contains(warnBlob, wantSub) {
			t.Errorf("expected warning containing %q, got warnings: %v", wantSub, done.Warnings)
		}
	}

	// Verify companion assets: cover, chapters, subtitle, metadata (4 files; danmaku degraded gracefully).
	assetKinds := map[string]string{}
	for _, a := range done.Assets {
		assetKinds[a.Kind] = a.Name
	}
	for _, wantKind := range []string{"cover", "chapters", "subtitle", "metadata"} {
		if assetKinds[wantKind] == "" {
			t.Errorf("missing expected asset kind %q in %+v", wantKind, done.Assets)
		}
	}

	// Verify muxed output file is genuine fMP4 with ftyp + moov + both video & audio fragments.
	absOut, dlName, ct, err := dm.ResolveTaskFile(taskID, "")
	if err != nil || dlName != done.OutputFile || ct != "video/mp4" {
		t.Fatalf("ResolveTaskFile primary failed: abs=%q name=%q ct=%q err=%v", absOut, dlName, ct, err)
	}
	muxBytes, err := os.ReadFile(absOut)
	if err != nil || !bytes.Contains(muxBytes[:32], []byte("ftyp")) || !bytes.Contains(muxBytes, []byte("moov")) || !bytes.Contains(muxBytes, []byte("moof")) {
		t.Fatalf("muxed output does not look like valid fMP4 (len=%d err=%v)", len(muxBytes), err)
	}

	// Verify ResolveTaskFile for subtitle asset and path-traversal rejection.
	subAbs, subName, subCT, err := dm.ResolveTaskFile(taskID, assetKinds["subtitle"])
	if err != nil || subName != assetKinds["subtitle"] || !strings.Contains(subCT, "subrip") {
		t.Fatalf("ResolveTaskFile subtitle failed: abs=%q name=%q ct=%q err=%v", subAbs, subName, subCT, err)
	}
	subData, _ := os.ReadFile(subAbs)
	if !strings.Contains(string(subData), "OmniClip 测试字幕") {
		t.Fatalf("unexpected SRT content: %q", string(subData))
	}
	if _, _, _, err := dm.ResolveTaskFile(taskID, "../.state/tasks.json"); err == nil {
		t.Fatal("ResolveTaskFile must reject path traversal!")
	}

	// Security: persisted tasks.json and serialized Task JSON must NEVER contain SESSDATA or abs download dir!
	stateBytes, err := os.ReadFile(filepath.Join(dlDir, downloadStateDirName, downloadStateFileName))
	if err != nil {
		t.Fatalf("read persisted tasks.json failed: %v", err)
	}
	if strings.Contains(string(stateBytes), "ultra_secret_sess") || strings.Contains(string(stateBytes), "SESSDATA") {
		t.Fatalf("tasks.json leaked secret cookie: %s", string(stateBytes))
	}
	taskJSON, _ := json.Marshal(done)
	if strings.Contains(string(taskJSON), "ultra_secret_sess") || strings.Contains(string(taskJSON), dlDir) {
		t.Fatalf("DownloadTask JSON leaked secret or absolute host path: %s", string(taskJSON))
	}

	// DeleteTask(id, true) removes output & all companion assets cleanly.
	removed, err := dm.DeleteTask(taskID, true)
	if err != nil || !removed {
		t.Fatalf("DeleteTask(deleteFiles=true) = (%v, %v)", removed, err)
	}
	if _, err := os.Stat(absOut); !os.IsNotExist(err) {
		t.Fatalf("expected output file removed after DeleteTask, stat err=%v", err)
	}
	if _, err := os.Stat(subAbs); !os.IsNotExist(err) {
		t.Fatalf("expected subtitle asset removed after DeleteTask, stat err=%v", err)
	}
}

// --- 7. Pause / Cold Restart / Resume from Chunk Offsets + Tier 3 PlayURL Refresh + Concurrency Cap ---

func TestDownloadManagerPauseResumeColdRestartAndTier3Refresh(t *testing.T) {
	t.Run("pause_cold_restart_resume_preserves_completed_chunks", func(t *testing.T) {
		videoBytes := buildTestFMP4Stream(1, 1000, 4, 4096, 0x33) // >16 KiB -> >=5 chunks at 4096B
		audioBytes := buildTestFMP4Stream(1, 48000, 2, 2048, 0x77)

		var (
			chunk0Hits atomic.Int32
			gateMu     sync.Mutex
			blockLate  = true
			reachedCh  = make(chan struct{}, 1)
			unblockCh  = make(chan struct{})
		)

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			origHost := r.Header.Get(httpxtest.HeaderOriginalHost)
			switch {
			case origHost == "api.bilibili.com" && r.URL.Path == "/x/web-interface/view":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"code": 0,
					"data": map[string]any{
						"bvid": "BV1xx411c7mD", "aid": 2, "title": "断点续传冷启动测试",
						"pages": []map[string]any{{"cid": 1001, "page": 1, "part": "P1", "duration": 60}},
					},
				})
			case origHost == "api.bilibili.com" && r.URL.Path == "/x/player/playurl":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"code": 0,
					"data": map[string]any{
						"quality": 80,
						"dash": map[string]any{
							"duration": 60,
							"video":    []map[string]any{{"id": 80, "baseUrl": "https://upos-sz-mirrorhw.bilivideo.com/res_v.m4s", "codecid": 7, "codecs": "avc1"}},
							"audio":    []map[string]any{{"id": 30280, "baseUrl": "https://upos-sz-mirrorhw.bilivideo.com/res_a.m4s", "codecs": "mp4a.40.2"}},
						},
					},
				})
			case origHost == "upos-sz-mirrorhw.bilivideo.com" && r.URL.Path == "/res_v.m4s":
				rh := r.Header.Get("Range")
				if rh == "bytes=0-4095" {
					chunk0Hits.Add(1)
					serveRangedBytes(w, r, videoBytes, "video/mp4", `"`+md5Hex(videoBytes)+`"`)
					return
				}
				if strings.HasPrefix(rh, "bytes=4096-") {
					gateMu.Lock()
					shouldBlock := blockLate
					gateMu.Unlock()
					if shouldBlock {
						select {
						case reachedCh <- struct{}{}:
						default:
						}
						select {
						case <-r.Context().Done():
							return
						case <-unblockCh:
						}
					}
				}
				serveRangedBytes(w, r, videoBytes, "video/mp4", `"`+md5Hex(videoBytes)+`"`)
			case origHost == "upos-sz-mirrorhw.bilivideo.com" && r.URL.Path == "/res_a.m4s":
				serveRangedBytes(w, r, audioBytes, "audio/mp4", `"`+md5Hex(audioBytes)+`"`)
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()

		dlDir := t.TempDir()
		client := httpxtest.NewHostRewriteClient(srv)
		dm1, err := NewDownloadManager(New(client), DownloadConfig{
			DownloadDir:    dlDir,
			DisableFFmpeg:  true,
			DefaultThreads: 1, // deterministic chunk 0 -> chunk 1 order
			ChunkSizeBytes: 4096,
			RetryBaseDelay: 10 * time.Millisecond,
		})
		if err != nil {
			t.Fatalf("NewDownloadManager #1 failed: %v", err)
		}

		tasks, err := dm1.CreateTasks(context.Background(), CreateDownloadRequest{
			URL:     "BV1xx411c7mD",
			Threads: 1,
		})
		if err != nil {
			t.Fatalf("CreateTasks failed: %v", err)
		}
		taskID := tasks[0].ID

		// Wait until chunk 0 finishes and chunk 1 enters the gate.
		select {
		case <-reachedCh:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for chunk 1 gate")
		}

		paused, err := dm1.PauseTask(taskID)
		if err != nil || paused.Status != DownloadStatusPaused {
			t.Fatalf("PauseTask failed: task=%+v err=%v", paused, err)
		}
		if chunk0Hits.Load() != 1 {
			t.Fatalf("expected chunk 0 fetched exactly once before pause, got %d", chunk0Hits.Load())
		}

		// Cold-restart DownloadManager on the same DownloadDir!
		if err := dm1.Close(); err != nil {
			t.Fatalf("dm1.Close failed: %v", err)
		}

		gateMu.Lock()
		blockLate = false
		gateMu.Unlock()
		close(unblockCh)

		dm2, err := NewDownloadManager(New(client), DownloadConfig{
			DownloadDir:    dlDir,
			DisableFFmpeg:  true,
			DefaultThreads: 2,
			ChunkSizeBytes: 4096,
			RetryBaseDelay: 10 * time.Millisecond,
		})
		if err != nil {
			t.Fatalf("NewDownloadManager #2 failed: %v", err)
		}
		defer func() { _ = dm2.Close() }()

		reloaded, err := dm2.GetTask(taskID)
		if err != nil || reloaded.Status != DownloadStatusPaused || reloaded.DownloadedBytes < 4096 {
			t.Fatalf("unexpected reloaded paused task: %+v err=%v", reloaded, err)
		}

		if _, err := dm2.ResumeTask(taskID, ""); err != nil {
			t.Fatalf("ResumeTask failed: %v", err)
		}
		done := waitForTaskStatus(t, dm2, taskID, DownloadStatusCompleted, 10*time.Second)
		if !done.FileReady || done.OutputSize <= 0 {
			t.Fatalf("resumed task not ready: %+v", done)
		}
		if chunk0Hits.Load() != 1 {
			t.Fatalf("chunk 0 must NOT be re-downloaded on resume (expected 1 hit, got %d)", chunk0Hits.Load())
		}
	})

	t.Run("tier3_playurl_refresh_on_expired_urls_and_list_summary", func(t *testing.T) {
		progBytes := append([]byte{0x00, 0x00, 0x00, 0x18, 'f', 't', 'y', 'p', 'i', 's', 'o', 'm'}, bytes.Repeat([]byte{0x42}, 8192)...)
		var playResolveCount atomic.Int32

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			origHost := r.Header.Get(httpxtest.HeaderOriginalHost)
			switch {
			case origHost == "api.bilibili.com" && r.URL.Path == "/x/web-interface/view":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"code": 0,
					"data": map[string]any{
						"bvid": "BV1xx411c7mD", "aid": 2, "title": "签名过期自动刷新测试",
						"pages": []map[string]any{{"cid": 1001, "page": 1, "part": "P1", "duration": 30}},
					},
				})
			case origHost == "api.bilibili.com" && r.URL.Path == "/x/player/playurl":
				n := playResolveCount.Add(1)
				token := "expired"
				if n >= 2 {
					token = "fresh"
				}
				_ = json.NewEncoder(w).Encode(map[string]any{
					"code": 0,
					"data": map[string]any{
						"quality": 80,
						"format":  "mp4",
						"durl": []map[string]any{
							{"order": 1, "length": 30000, "size": len(progBytes), "url": "https://upos-sz-mirrorhw.bilivideo.com/prog.mp4?tok=" + token},
						},
					},
				})
			case strings.HasSuffix(origHost, ".bilivideo.com") && r.URL.Path == "/prog.mp4":
				if r.URL.Query().Get("tok") == "expired" {
					w.WriteHeader(http.StatusForbidden)
					return
				}
				serveRangedBytes(w, r, progBytes, "video/mp4", `"`+md5Hex(progBytes)+`"`)
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()

		mirrorOff := false
		client := httpxtest.NewHostRewriteClient(srv)
		dm, err := NewDownloadManager(New(client), DownloadConfig{
			DownloadDir:       t.TempDir(),
			DisableFFmpeg:     true,
			MaxConcurrency:    1,
			ChunkSizeBytes:    4096,
			CDNMirrorFallback: &mirrorOff,
			RetryBaseDelay:    10 * time.Millisecond,
		})
		if err != nil {
			t.Fatalf("NewDownloadManager failed: %v", err)
		}
		defer func() { _ = dm.Close() }()

		tasks, err := dm.CreateTasks(context.Background(), CreateDownloadRequest{
			URLs: []string{"BV1xx411c7mD", "https://www.bilibili.com/video/BV1xx411c7mD"},
		})
		if err != nil || len(tasks) != 2 {
			t.Fatalf("CreateTasks batch failed: len=%d err=%v", len(tasks), err)
		}

		t1 := waitForTaskStatus(t, dm, tasks[0].ID, DownloadStatusCompleted, 10*time.Second)
		t2 := waitForTaskStatus(t, dm, tasks[1].ID, DownloadStatusCompleted, 10*time.Second)
		if t1.Muxer != DownloadMuxerDirect || t2.Muxer != DownloadMuxerDirect {
			t.Fatalf("expected direct muxer for single progressive mp4, got t1=%q t2=%q", t1.Muxer, t2.Muxer)
		}
		if t1.OutputFile == t2.OutputFile {
			t.Fatalf("concurrent duplicate titles must allocate unique filenames, both got %q", t1.OutputFile)
		}
		if playResolveCount.Load() < 3 {
			t.Fatalf("expected Tier 3 playurl refresh on first task (>=3 total resolves), got %d", playResolveCount.Load())
		}

		all, summary := dm.ListTasks("")
		if len(all) != 2 || summary.Total != 2 || summary.Completed != 2 || summary.Failed != 0 {
			t.Fatalf("unexpected ListTasks summary: len=%d summary=%+v", len(all), summary)
		}
		pausedOnly, summaryPaused := dm.ListTasks("paused")
		if len(pausedOnly) != 0 || summaryPaused.Completed != 2 {
			t.Fatalf("filtered ListTasks must keep global summary intact: len=%d summary=%+v", len(pausedOnly), summaryPaused)
		}

		// Ensure runtime check doesn't skip unused import warnings.
		_ = runtime.GOOS
	})
}

// --- 8. Review #31 Regression & Concurrency Tests (Worker Counter Decoupling, HostHealth Demotion, SSRF Guard, Resume Races, Assets Resume) ---

func TestNewStreamingHTTPClientNilEnforcesSSRFGuard(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	hc := newStreamingHTTPClient(nil)
	if hc == nil {
		t.Fatal("newStreamingHTTPClient(nil) returned nil")
	}
	if hc.Timeout != 0 {
		t.Fatalf("expected Timeout=0 on streaming client, got %v", hc.Timeout)
	}
	if hc.Transport == nil || hc.Transport == http.DefaultTransport {
		t.Fatalf("newStreamingHTTPClient(nil) must not use bare http.DefaultTransport: %#v", hc.Transport)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL+"/stream.m4s", nil)
	if err != nil {
		t.Fatalf("NewRequestWithContext failed: %v", err)
	}
	resp, err := hc.Do(req)
	if resp != nil {
		_ = resp.Body.Close()
	}
	if err == nil {
		t.Fatal("expected newStreamingHTTPClient(nil) to block loopback 127.0.0.1 via SSRF guard, but request succeeded")
	}
	if hits.Load() != 0 {
		t.Fatalf("loopback server was contacted %d times despite SSRF guard!", hits.Load())
	}
}

func TestDownloadWorkerDecoupledSizeResetsMD5AndHostDemotion(t *testing.T) {
	payload := make([]byte, 12*1024) // 12 KiB -> 3 chunks of 4 KiB
	for i := range payload {
		payload[i] = byte((i*11 + 5) % 251)
	}
	wantMD5 := md5Hex(payload)
	altMD5 := "ffffffffffffffffffffffffffffffff"

	t.Run("double_etag_mismatch_returns_true_error_and_demotes_host", func(t *testing.T) {
		var chunk1Calls atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if strings.HasPrefix(r.Header.Get("Range"), "bytes=4096-") {
				chunk1Calls.Add(1)
				serveRangedBytes(w, r, payload, "video/mp4", `"`+altMD5+`"`)
				return
			}
			serveRangedBytes(w, r, payload, "video/mp4", `"`+wantMD5+`"`)
		}))
		defer srv.Close()

		client := httpxtest.NewHostRewriteClient(srv)
		hh := NewHostHealth()
		partPath := filepath.Join(t.TempDir(), "etag_mismatch.part")

		_, err := downloadStreamWithIntegrity(context.Background(), streamDownloadRequest{
			PartPath:         partPath,
			Candidates:       []CDNCandidate{{URL: "https://splitbrain.bilivideo.com/v.m4s", Host: "splitbrain.bilivideo.com", IsOriginal: true}},
			Threads:          1,
			ChunkSize:        4096,
			HostHealth:       hh,
			ProbeClient:      client,
			StreamClient:     newStreamingHTTPClient(client),
			RetryBaseDelay:   5 * time.Millisecond,
			ReadStallTimeout: 5 * time.Second,
		})
		if !errors.Is(err, ErrETagMismatch) {
			t.Fatalf("expected ErrETagMismatch after exhausting sizeResets, got %v", err)
		}
		if errors.Is(err, ErrMD5ChecksumMismatch) {
			t.Fatalf("must NOT misreport ErrMD5ChecksumMismatch on ETag mismatch: %v", err)
		}
		if chunk1Calls.Load() != 3 {
			t.Fatalf("expected initial attempt + 2 sizeResets (3 chunk1 calls), got %d", chunk1Calls.Load())
		}
		if !hh.IsDemoted("splitbrain.bilivideo.com", true) {
			t.Fatal("expected offending host splitbrain.bilivideo.com to be demoted in HostHealth")
		}
	})

	t.Run("double_remote_size_changed_returns_true_error_and_demotes_host", func(t *testing.T) {
		biggerPayload := make([]byte, 16*1024)
		copy(biggerPayload, payload)
		var chunk1Calls atomic.Int32

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if strings.HasPrefix(r.Header.Get("Range"), "bytes=4096-") {
				chunk1Calls.Add(1)
				serveRangedBytes(w, r, biggerPayload, "video/mp4", `"`+wantMD5+`"`)
				return
			}
			serveRangedBytes(w, r, payload, "video/mp4", `"`+wantMD5+`"`)
		}))
		defer srv.Close()

		client := httpxtest.NewHostRewriteClient(srv)
		hh := NewHostHealth()
		partPath := filepath.Join(t.TempDir(), "size_changed.part")

		_, err := downloadStreamWithIntegrity(context.Background(), streamDownloadRequest{
			PartPath:         partPath,
			Candidates:       []CDNCandidate{{URL: "https://resizing.bilivideo.com/v.m4s", Host: "resizing.bilivideo.com", IsOriginal: true}},
			Threads:          1,
			ChunkSize:        4096,
			HostHealth:       hh,
			ProbeClient:      client,
			StreamClient:     newStreamingHTTPClient(client),
			RetryBaseDelay:   5 * time.Millisecond,
			ReadStallTimeout: 5 * time.Second,
		})
		if !errors.Is(err, ErrRemoteSizeChanged) {
			t.Fatalf("expected ErrRemoteSizeChanged after exhausting sizeResets, got %v", err)
		}
		if errors.Is(err, ErrMD5ChecksumMismatch) {
			t.Fatalf("must NOT misreport ErrMD5ChecksumMismatch on remote size change: %v", err)
		}
		if chunk1Calls.Load() != 3 {
			t.Fatalf("expected initial attempt + 2 sizeResets (3 chunk1 calls), got %d", chunk1Calls.Load())
		}
		if !hh.IsDemoted("resizing.bilivideo.com", true) {
			t.Fatal("expected offending host resizing.bilivideo.com to be demoted in HostHealth")
		}
	})

	t.Run("etag_mismatch_demotes_conflicting_cdn_and_rotates_to_healthy_node", func(t *testing.T) {
		var badChunk1Hits, goodHits atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			origHost := r.Header.Get(httpxtest.HeaderOriginalHost)
			if origHost == "bad-etag.bilivideo.com" {
				if strings.HasPrefix(r.Header.Get("Range"), "bytes=4096-") {
					badChunk1Hits.Add(1)
					serveRangedBytes(w, r, payload, "video/mp4", `"`+altMD5+`"`)
					return
				}
				serveRangedBytes(w, r, payload, "video/mp4", `"`+wantMD5+`"`)
				return
			}
			goodHits.Add(1)
			serveRangedBytes(w, r, payload, "video/mp4", `"`+wantMD5+`"`)
		}))
		defer srv.Close()

		client := httpxtest.NewHostRewriteClient(srv)
		hh := NewHostHealth()
		partPath := filepath.Join(t.TempDir(), "rotate_etag.part")

		res, err := downloadStreamWithIntegrity(context.Background(), streamDownloadRequest{
			PartPath: partPath,
			Candidates: []CDNCandidate{
				{URL: "https://bad-etag.bilivideo.com/v.m4s", Host: "bad-etag.bilivideo.com", IsOriginal: true},
				{URL: "https://good-etag.bilivideo.com/v.m4s", Host: "good-etag.bilivideo.com", IsOriginal: true},
			},
			Threads:          1,
			ChunkSize:        4096,
			HostHealth:       hh,
			ProbeClient:      client,
			StreamClient:     newStreamingHTTPClient(client),
			RetryBaseDelay:   5 * time.Millisecond,
			ReadStallTimeout: 5 * time.Second,
		})
		if err != nil {
			t.Fatalf("expected recovery after rotating away from bad-etag host, got %v", err)
		}
		if !hh.IsDemoted("bad-etag.bilivideo.com", true) {
			t.Fatal("expected bad-etag.bilivideo.com to be demoted in HostHealth")
		}
		if badChunk1Hits.Load() != 1 || goodHits.Load() == 0 || res.CDNHost != "good-etag.bilivideo.com" {
			t.Fatalf("expected 1 bad hit then rotation to good-etag.bilivideo.com, bad=%d good=%d res=%+v",
				badChunk1Hits.Load(), goodHits.Load(), res)
		}
	})

	t.Run("remote_size_changed_followed_by_md5_mismatch_succeeds_on_md5_redownload", func(t *testing.T) {
		biggerPayload := make([]byte, 16*1024)
		copy(biggerPayload, payload)
		corruptPayload := slices.Clone(payload)
		corruptPayload[len(corruptPayload)-1] ^= 0xFF

		var probeRound atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			rh := r.Header.Get("Range")
			if rh == "bytes=0-0" {
				probeRound.Add(1)
				serveRangedBytes(w, r, payload, "video/mp4", `"`+wantMD5+`"`)
				return
			}
			switch probeRound.Load() {
			case 1:
				// Attempt 1: trigger ErrRemoteSizeChanged on chunk 1 (consumes 1 sizeReset, 0 md5Attempts).
				if strings.HasPrefix(rh, "bytes=4096-") {
					serveRangedBytes(w, r, biggerPayload, "video/mp4", `"`+wantMD5+`"`)
					return
				}
				serveRangedBytes(w, r, payload, "video/mp4", `"`+wantMD5+`"`)
			case 2:
				// Attempt 2: serve corrupted payload with wantMD5 ETag -> triggers ErrMD5ChecksumMismatch!
				serveRangedBytes(w, r, corruptPayload, "video/mp4", `"`+wantMD5+`"`)
			default:
				// Attempt 3: MD5 auto-redownload attempt -> serve clean payload!
				serveRangedBytes(w, r, payload, "video/mp4", `"`+wantMD5+`"`)
			}
		}))
		defer srv.Close()

		client := httpxtest.NewHostRewriteClient(srv)
		partPath := filepath.Join(t.TempDir(), "size_then_md5.part")

		res, err := downloadStreamWithIntegrity(context.Background(), streamDownloadRequest{
			PartPath:         partPath,
			Candidates:       []CDNCandidate{{URL: "https://recover.bilivideo.com/v.m4s", Host: "recover.bilivideo.com", IsOriginal: true}},
			Threads:          1,
			ChunkSize:        4096,
			HostHealth:       NewHostHealth(),
			ProbeClient:      client,
			StreamClient:     newStreamingHTTPClient(client),
			RetryBaseDelay:   5 * time.Millisecond,
			ReadStallTimeout: 5 * time.Second,
		})
		if err != nil {
			t.Fatalf("expected 1 sizeReset + 1 MD5 mismatch to succeed on MD5 auto-redownload, got %v", err)
		}
		if probeRound.Load() != 3 {
			t.Fatalf("expected 3 probe rounds (sizeReset -> MD5 mismatch -> clean redownload), got %d", probeRound.Load())
		}
		got, err := os.ReadFile(partPath)
		if err != nil || !bytes.Equal(got, payload) || res.MD5 != wantMD5 {
			t.Fatalf("recovered payload mismatch (len=%d err=%v res=%+v)", len(got), err, res)
		}
	})
}

func TestDownloadManagerConcurrentResumeAndAssetsStageResume(t *testing.T) {
	t.Run("concurrent_resume_calls_racing_on_prev_done_unwind", func(t *testing.T) {
		videoBytes := buildTestFMP4Stream(1, 1000, 3, 4096, 0x21)
		audioBytes := buildTestFMP4Stream(1, 48000, 2, 2048, 0x61)

		var (
			blockChunk1        atomic.Bool
			reachedChunk1Ch    = make(chan struct{}, 1)
			cancelObservedOnce sync.Once
			cancelObservedCh   = make(chan struct{})
			releaseUnwindCh    = make(chan struct{})
		)
		blockChunk1.Store(true)

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			origHost := r.Header.Get(httpxtest.HeaderOriginalHost)
			switch {
			case origHost == "api.bilibili.com" && r.URL.Path == "/x/web-interface/view":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"code": 0,
					"data": map[string]any{
						"bvid": "BV1xx411c7mD", "aid": 2, "title": "并发恢复竞态测试",
						"pages": []map[string]any{{"cid": 1001, "page": 1, "part": "P1", "duration": 60}},
					},
				})
			case origHost == "api.bilibili.com" && r.URL.Path == "/x/player/playurl":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"code": 0,
					"data": map[string]any{
						"quality": 80,
						"dash": map[string]any{
							"duration": 60,
							"video":    []map[string]any{{"id": 80, "baseUrl": "https://upos-sz-mirrorhw.bilivideo.com/race_v.m4s", "codecid": 7, "codecs": "avc1"}},
							"audio":    []map[string]any{{"id": 30280, "baseUrl": "https://upos-sz-mirrorhw.bilivideo.com/race_a.m4s", "codecs": "mp4a.40.2"}},
						},
					},
				})
			case origHost == "upos-sz-mirrorhw.bilivideo.com" && r.URL.Path == "/race_v.m4s":
				if strings.HasPrefix(r.Header.Get("Range"), "bytes=4096-") && blockChunk1.Load() {
					select {
					case reachedChunk1Ch <- struct{}{}:
					default:
					}
					<-r.Context().Done()
					cancelObservedOnce.Do(func() { close(cancelObservedCh) })
					<-releaseUnwindCh
					return
				}
				serveRangedBytes(w, r, videoBytes, "video/mp4", `"`+md5Hex(videoBytes)+`"`)
			case origHost == "upos-sz-mirrorhw.bilivideo.com" && r.URL.Path == "/race_a.m4s":
				serveRangedBytes(w, r, audioBytes, "audio/mp4", `"`+md5Hex(audioBytes)+`"`)
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()

		client := httpxtest.NewHostRewriteClient(srv)
		dm, err := NewDownloadManager(New(client), DownloadConfig{
			DownloadDir:    t.TempDir(),
			DisableFFmpeg:  true,
			DefaultThreads: 1,
			ChunkSizeBytes: 4096,
			RetryBaseDelay: 5 * time.Millisecond,
		})
		if err != nil {
			t.Fatalf("NewDownloadManager failed: %v", err)
		}
		defer func() { _ = dm.Close() }()

		tasks, err := dm.CreateTasks(context.Background(), CreateDownloadRequest{
			URL:     "BV1xx411c7mD",
			Threads: 1,
		})
		if err != nil {
			t.Fatalf("CreateTasks failed: %v", err)
		}
		taskID := tasks[0].ID

		select {
		case <-reachedChunk1Ch:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for chunk 1 gate")
		}

		// Start PauseTask in background: it marks Status=Paused, unlocks m.mu, cancels ctx, and waits on <-doneCh.
		pauseErrCh := make(chan error, 1)
		go func() {
			_, pErr := dm.PauseTask(taskID)
			pauseErrCh <- pErr
		}()

		// Wait until handler observes ctx cancellation (so Status == Paused AND prevDone != nil is unwinding).
		select {
		case <-cancelObservedCh:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for PauseTask cancellation")
		}
		blockChunk1.Store(false)

		// Launch 8 concurrent ResumeTask calls that all park on <-prevDone and then race on re-locking m.mu!
		const racers = 8
		var wg sync.WaitGroup
		resumeErrs := make(chan error, racers)
		for i := 0; i < racers; i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				snap, rErr := dm.ResumeTask(taskID, "")
				if rErr != nil {
					resumeErrs <- rErr
					return
				}
				if snap == nil {
					resumeErrs <- errors.New("ResumeTask returned nil snapshot")
				}
			}()
		}

		// Give racers a brief moment to enter <-prevDone wait, then release the unwinding Gen 1 worker.
		time.Sleep(25 * time.Millisecond)
		close(releaseUnwindCh)

		if pErr := <-pauseErrCh; pErr != nil {
			t.Fatalf("PauseTask returned error: %v", pErr)
		}
		wg.Wait()
		close(resumeErrs)
		for rErr := range resumeErrs {
			t.Fatalf("concurrent ResumeTask error: %v", rErr)
		}

		done := waitForTaskStatus(t, dm, taskID, DownloadStatusCompleted, 10*time.Second)
		if !done.FileReady || done.OutputSize <= 0 {
			t.Fatalf("expected task to complete cleanly after concurrent ResumeTask race: %+v", done)
		}
	})

	t.Run("pause_and_resume_during_assets_reuses_primary_mp4_without_orphans_or_duplicate_assets", func(t *testing.T) {
		videoBytes := buildTestFMP4Stream(1, 1000, 2, 4096, 0x41)
		audioBytes := buildTestFMP4Stream(1, 48000, 2, 2048, 0x81)
		tinyJPEG := []byte{0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 'J', 'F', 'I', 'F', 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xFF, 0xD9}

		var (
			videoHits     atomic.Int32
			audioHits     atomic.Int32
			blockDanmaku  atomic.Bool
			inDanmakuGate = make(chan struct{}, 1)
			unblockDmCh   = make(chan struct{})
		)
		blockDanmaku.Store(true)

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			origHost := r.Header.Get(httpxtest.HeaderOriginalHost)
			switch {
			case origHost == "api.bilibili.com" && r.URL.Path == "/x/web-interface/nav":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"code": 0,
					"data": map[string]any{
						"wbi_img": map[string]any{
							"img_url": "https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png",
							"sub_url": "https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png",
						},
					},
				})
			case origHost == "api.bilibili.com" && r.URL.Path == "/x/web-interface/view":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"code": 0,
					"data": map[string]any{
						"bvid":     "BV17x411w7KC",
						"aid":      170001,
						"title":    "附属资源阶段暂停恢复测试",
						"desc":     "不重复封装测试",
						"pic":      "https://i0.hdslb.com/bfs/archive/assets_resume.jpg",
						"pubdate":  1735660800,
						"duration": 60,
						"owner":    map[string]any{"mid": 42, "name": "测试UP", "face": "https://i0.hdslb.com/face.jpg"},
						"pages":    []map[string]any{{"cid": 5001, "page": 1, "part": "P1", "duration": 60}},
					},
				})
			case origHost == "api.bilibili.com" && (r.URL.Path == "/x/player/playurl" || r.URL.Path == "/x/player/wbi/playurl"):
				_ = json.NewEncoder(w).Encode(map[string]any{
					"code": 0,
					"data": map[string]any{
						"quality": 80,
						"dash": map[string]any{
							"duration": 60,
							"video":    []map[string]any{{"id": 80, "baseUrl": "https://upos-sz-mirrorhw.bilivideo.com/ar_v.m4s", "codecid": 7, "codecs": "avc1"}},
							"audio":    []map[string]any{{"id": 30280, "baseUrl": "https://upos-sz-mirrorhw.bilivideo.com/ar_a.m4s", "codecs": "mp4a.40.2"}},
						},
					},
				})
			case origHost == "api.bilibili.com" && r.URL.Path == "/x/player/wbi/v2":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"code": 0,
					"data": map[string]any{
						"subtitle": map[string]any{
							"subtitles": []map[string]any{
								{"id": 1, "lan": "zh-CN", "lan_doc": "中文", "subtitle_url": "//aisubtitle.hdslb.com/bfs/subtitle/ar_sub.json"},
							},
						},
					},
				})
			case origHost == "aisubtitle.hdslb.com" && r.URL.Path == "/bfs/subtitle/ar_sub.json":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"body": []map[string]any{{"from": 0.5, "to": 2.0, "location": 2, "content": "字幕测试"}},
				})
			case origHost == "i0.hdslb.com" && r.URL.Path == "/bfs/archive/assets_resume.jpg":
				w.Header().Set("Content-Type", "image/jpeg")
				_, _ = w.Write(tinyJPEG)
			case (origHost == "api.bilibili.com" && r.URL.Path == "/x/v2/dm/web/seg.so") || origHost == "comment.bilibili.com":
				if blockDanmaku.Load() {
					select {
					case inDanmakuGate <- struct{}{}:
					default:
					}
					select {
					case <-r.Context().Done():
						return
					case <-unblockDmCh:
					}
				}
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte(`<i><d p="1.0,1,25,16777215,1735660800,0,abc,101">弹幕OK</d></i>`))
			case origHost == "upos-sz-mirrorhw.bilivideo.com" && r.URL.Path == "/ar_v.m4s":
				videoHits.Add(1)
				serveRangedBytes(w, r, videoBytes, "video/mp4", `"`+md5Hex(videoBytes)+`"`)
			case origHost == "upos-sz-mirrorhw.bilivideo.com" && r.URL.Path == "/ar_a.m4s":
				audioHits.Add(1)
				serveRangedBytes(w, r, audioBytes, "audio/mp4", `"`+md5Hex(audioBytes)+`"`)
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()

		dlDir := t.TempDir()
		client := httpxtest.NewHostRewriteClient(srv)
		dm, err := NewDownloadManager(New(client), DownloadConfig{
			DownloadDir:    dlDir,
			DisableFFmpeg:  true,
			ChunkSizeBytes: 4096,
			RetryBaseDelay: 5 * time.Millisecond,
		})
		if err != nil {
			t.Fatalf("NewDownloadManager failed: %v", err)
		}
		defer func() { _ = dm.Close() }()

		created, err := dm.CreateTasks(context.Background(), CreateDownloadRequest{
			URL: "https://www.bilibili.com/video/BV17x411w7KC",
			Extras: DownloadExtrasOptions{
				Cover:          true,
				Subtitles:      true,
				SubtitleFormat: "srt",
				Danmaku:        true,
				DanmakuFormat:  "xml",
				Metadata:       true,
				MetadataFormat: "nfo",
			},
		})
		if err != nil {
			t.Fatalf("CreateTasks failed: %v", err)
		}
		taskID := created[0].ID

		// Wait until primary muxing is completely done and runAssetsPipeline blocks at danmaku (after writing cover + subtitle).
		select {
		case <-inDanmakuGate:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for DownloadStatusAssets danmaku gate")
		}

		midSnap, err := dm.GetTask(taskID)
		if err != nil {
			t.Fatalf("GetTask mid-assets failed: %v", err)
		}
		if midSnap.Status != DownloadStatusAssets || !midSnap.FileReady || midSnap.OutputFile == "" {
			t.Fatalf("expected Status=assets and FileReady=true at danmaku gate, got %+v", midSnap)
		}
		if len(midSnap.Assets) < 2 {
			t.Fatalf("expected cover and subtitle already recorded before danmaku gate, got %+v", midSnap.Assets)
		}
		origOutputFile := midSnap.OutputFile
		origOutputSize := midSnap.OutputSize
		vHitsBefore := videoHits.Load()
		aHitsBefore := audioHits.Load()

		paused, err := dm.PauseTask(taskID)
		if err != nil || paused.Status != DownloadStatusPaused {
			t.Fatalf("PauseTask during DownloadStatusAssets failed: task=%+v err=%v", paused, err)
		}

		// Unblock danmaku and resume: must NOT hit CDN video/audio or create a second .mp4!
		blockDanmaku.Store(false)
		close(unblockDmCh)

		if _, err := dm.ResumeTask(taskID, ""); err != nil {
			t.Fatalf("ResumeTask after assets pause failed: %v", err)
		}
		done := waitForTaskStatus(t, dm, taskID, DownloadStatusCompleted, 10*time.Second)

		if done.OutputFile != origOutputFile || done.OutputSize != origOutputSize {
			t.Fatalf("expected primary output reused (%q, %d), got (%q, %d)",
				origOutputFile, origOutputSize, done.OutputFile, done.OutputSize)
		}
		if videoHits.Load() != vHitsBefore || audioHits.Load() != aHitsBefore {
			t.Fatalf("CDN media must NOT be re-downloaded on assets-only resume (video %d->%d, audio %d->%d)",
				vHitsBefore, videoHits.Load(), aHitsBefore, audioHits.Load())
		}

		// Verify zero duplicate Asset kinds and zero orphaned/suffixed .mp4 files on disk.
		seenKinds := map[string]int{}
		for _, a := range done.Assets {
			seenKinds[a.Kind]++
		}
		for _, wantKind := range []string{"cover", "subtitle", "danmaku", "metadata"} {
			if seenKinds[wantKind] != 1 {
				t.Fatalf("expected exactly 1 %q asset after resume, got count=%d in %+v", wantKind, seenKinds[wantKind], done.Assets)
			}
		}

		entries, err := os.ReadDir(dlDir)
		if err != nil {
			t.Fatalf("ReadDir(dlDir) failed: %v", err)
		}
		var mp4Files []string
		for _, e := range entries {
			if !e.IsDir() && strings.HasSuffix(strings.ToLower(e.Name()), ".mp4") {
				mp4Files = append(mp4Files, e.Name())
			}
		}
		if len(mp4Files) != 1 || mp4Files[0] != origOutputFile {
			t.Fatalf("expected sole .mp4 %q in DownloadDir, found %v", origOutputFile, mp4Files)
		}
	})

	t.Run("resume_after_assets_pause_when_primary_mp4_missing_falls_back_to_full_download", func(t *testing.T) {
		videoBytes := buildTestFMP4Stream(1, 1000, 2, 4096, 0x51)
		audioBytes := buildTestFMP4Stream(1, 48000, 2, 2048, 0x91)
		tinyJPEG := []byte{0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 'J', 'F', 'I', 'F', 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xFF, 0xD9}

		var (
			blockDanmaku  atomic.Bool
			inDanmakuGate = make(chan struct{}, 1)
			unblockDmCh   = make(chan struct{})
		)
		blockDanmaku.Store(true)

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			origHost := r.Header.Get(httpxtest.HeaderOriginalHost)
			switch {
			case origHost == "api.bilibili.com" && r.URL.Path == "/x/web-interface/view":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"code": 0,
					"data": map[string]any{
						"bvid": "BV1xx411c7mD", "aid": 2, "title": "丢失主文件自动重下测试",
						"pic":   "https://i0.hdslb.com/bfs/archive/missing_mp4.jpg",
						"pages": []map[string]any{{"cid": 1001, "page": 1, "part": "P1", "duration": 30}},
					},
				})
			case origHost == "api.bilibili.com" && r.URL.Path == "/x/player/playurl":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"code": 0,
					"data": map[string]any{
						"quality": 80,
						"dash": map[string]any{
							"duration": 30,
							"video":    []map[string]any{{"id": 80, "baseUrl": "https://upos-sz-mirrorhw.bilivideo.com/miss_v.m4s", "codecid": 7, "codecs": "avc1"}},
							"audio":    []map[string]any{{"id": 30280, "baseUrl": "https://upos-sz-mirrorhw.bilivideo.com/miss_a.m4s", "codecs": "mp4a.40.2"}},
						},
					},
				})
			case origHost == "i0.hdslb.com" && r.URL.Path == "/bfs/archive/missing_mp4.jpg":
				w.Header().Set("Content-Type", "image/jpeg")
				_, _ = w.Write(tinyJPEG)
			case (origHost == "api.bilibili.com" && r.URL.Path == "/x/v2/dm/web/seg.so") || origHost == "comment.bilibili.com":
				if blockDanmaku.Load() {
					select {
					case inDanmakuGate <- struct{}{}:
					default:
					}
					select {
					case <-r.Context().Done():
						return
					case <-unblockDmCh:
					}
				}
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte(`<i><d p="1.0,1,25,16777215,1735660800,0,abc,101">弹幕恢复</d></i>`))
			case origHost == "upos-sz-mirrorhw.bilivideo.com" && r.URL.Path == "/miss_v.m4s":
				serveRangedBytes(w, r, videoBytes, "video/mp4", `"`+md5Hex(videoBytes)+`"`)
			case origHost == "upos-sz-mirrorhw.bilivideo.com" && r.URL.Path == "/miss_a.m4s":
				serveRangedBytes(w, r, audioBytes, "audio/mp4", `"`+md5Hex(audioBytes)+`"`)
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()

		dlDir := t.TempDir()
		client := httpxtest.NewHostRewriteClient(srv)
		dm, err := NewDownloadManager(New(client), DownloadConfig{
			DownloadDir:    dlDir,
			DisableFFmpeg:  true,
			ChunkSizeBytes: 4096,
			RetryBaseDelay: 5 * time.Millisecond,
		})
		if err != nil {
			t.Fatalf("NewDownloadManager failed: %v", err)
		}
		defer func() { _ = dm.Close() }()

		created, err := dm.CreateTasks(context.Background(), CreateDownloadRequest{
			URL: "BV1xx411c7mD",
			Extras: DownloadExtrasOptions{
				Cover:   true,
				Danmaku: true,
			},
		})
		if err != nil {
			t.Fatalf("CreateTasks failed: %v", err)
		}
		taskID := created[0].ID

		select {
		case <-inDanmakuGate:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for danmaku gate")
		}
		mid, _ := dm.GetTask(taskID)
		if _, err := dm.PauseTask(taskID); err != nil {
			t.Fatalf("PauseTask failed: %v", err)
		}

		// Delete primary .mp4 while paused so ResumeTask must reset FileReady and perform a clean full re-download.
		if err := os.Remove(filepath.Join(dlDir, mid.OutputFile)); err != nil {
			t.Fatalf("remove primary output failed: %v", err)
		}
		blockDanmaku.Store(false)
		close(unblockDmCh)

		if _, err := dm.ResumeTask(taskID, ""); err != nil {
			t.Fatalf("ResumeTask failed: %v", err)
		}
		done := waitForTaskStatus(t, dm, taskID, DownloadStatusCompleted, 10*time.Second)
		if !done.FileReady || len(done.Assets) != 2 {
			t.Fatalf("expected clean full re-download with 2 assets (cover+danmaku), got %+v", done)
		}
		if _, _, _, err := dm.ResolveTaskFile(taskID, ""); err != nil {
			t.Fatalf("ResolveTaskFile primary failed after full re-download: %v", err)
		}
	})

	t.Run("close_cold_restart_during_assets_reuses_primary_mp4", func(t *testing.T) {
		videoBytes := buildTestFMP4Stream(1, 1000, 2, 4096, 0x37)
		audioBytes := buildTestFMP4Stream(1, 48000, 2, 2048, 0x73)
		tinyJPEG := []byte{0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 'J', 'F', 'I', 'F', 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xFF, 0xD9}

		var (
			videoHits     atomic.Int32
			audioHits     atomic.Int32
			blockDanmaku  atomic.Bool
			inDanmakuGate = make(chan struct{}, 1)
		)
		blockDanmaku.Store(true)

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			origHost := r.Header.Get(httpxtest.HeaderOriginalHost)
			switch {
			case origHost == "api.bilibili.com" && r.URL.Path == "/x/web-interface/view":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"code": 0,
					"data": map[string]any{
						"bvid": "BV1xx411c7mD", "aid": 2, "title": "冷启动附属资源恢复测试",
						"pic":   "https://i0.hdslb.com/bfs/archive/cold_assets.jpg",
						"pages": []map[string]any{{"cid": 1001, "page": 1, "part": "P1", "duration": 30}},
					},
				})
			case origHost == "api.bilibili.com" && r.URL.Path == "/x/player/playurl":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"code": 0,
					"data": map[string]any{
						"quality": 80,
						"dash": map[string]any{
							"duration": 30,
							"video":    []map[string]any{{"id": 80, "baseUrl": "https://upos-sz-mirrorhw.bilivideo.com/cold_v.m4s", "codecid": 7, "codecs": "avc1"}},
							"audio":    []map[string]any{{"id": 30280, "baseUrl": "https://upos-sz-mirrorhw.bilivideo.com/cold_a.m4s", "codecs": "mp4a.40.2"}},
						},
					},
				})
			case origHost == "i0.hdslb.com" && r.URL.Path == "/bfs/archive/cold_assets.jpg":
				w.Header().Set("Content-Type", "image/jpeg")
				_, _ = w.Write(tinyJPEG)
			case (origHost == "api.bilibili.com" && r.URL.Path == "/x/v2/dm/web/seg.so") || origHost == "comment.bilibili.com":
				if blockDanmaku.Load() {
					select {
					case inDanmakuGate <- struct{}{}:
					default:
					}
					<-r.Context().Done()
					return
				}
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte(`<i><d p="1.0,1,25,16777215,1735660800,0,abc,101">冷启动弹幕</d></i>`))
			case origHost == "upos-sz-mirrorhw.bilivideo.com" && r.URL.Path == "/cold_v.m4s":
				videoHits.Add(1)
				serveRangedBytes(w, r, videoBytes, "video/mp4", `"`+md5Hex(videoBytes)+`"`)
			case origHost == "upos-sz-mirrorhw.bilivideo.com" && r.URL.Path == "/cold_a.m4s":
				audioHits.Add(1)
				serveRangedBytes(w, r, audioBytes, "audio/mp4", `"`+md5Hex(audioBytes)+`"`)
			default:
				http.NotFound(w, r)
			}
		}))
		defer srv.Close()

		dlDir := t.TempDir()
		client := httpxtest.NewHostRewriteClient(srv)
		dm1, err := NewDownloadManager(New(client), DownloadConfig{
			DownloadDir:    dlDir,
			DisableFFmpeg:  true,
			ChunkSizeBytes: 4096,
			RetryBaseDelay: 5 * time.Millisecond,
		})
		if err != nil {
			t.Fatalf("NewDownloadManager #1 failed: %v", err)
		}

		created, err := dm1.CreateTasks(context.Background(), CreateDownloadRequest{
			URL: "BV1xx411c7mD",
			Extras: DownloadExtrasOptions{
				Cover:    true,
				Danmaku:  true,
				Metadata: true,
			},
		})
		if err != nil {
			t.Fatalf("CreateTasks failed: %v", err)
		}
		taskID := created[0].ID

		select {
		case <-inDanmakuGate:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for danmaku gate before Close()")
		}
		mid, _ := dm1.GetTask(taskID)
		origOutputFile := mid.OutputFile
		vHitsBefore := videoHits.Load()
		aHitsBefore := audioHits.Load()

		// Close() cancels active DownloadStatusAssets worker and persists paused task with FileReady=true.
		if err := dm1.Close(); err != nil {
			t.Fatalf("dm1.Close() failed: %v", err)
		}
		blockDanmaku.Store(false)

		dm2, err := NewDownloadManager(New(client), DownloadConfig{
			DownloadDir:    dlDir,
			DisableFFmpeg:  true,
			ChunkSizeBytes: 4096,
			RetryBaseDelay: 5 * time.Millisecond,
		})
		if err != nil {
			t.Fatalf("NewDownloadManager #2 failed: %v", err)
		}
		defer func() { _ = dm2.Close() }()

		reloaded, err := dm2.GetTask(taskID)
		if err != nil || reloaded.Status != DownloadStatusPaused || !reloaded.FileReady || reloaded.OutputFile != origOutputFile {
			t.Fatalf("unexpected reloaded task after Close() during assets: %+v err=%v", reloaded, err)
		}
		if _, err := dm2.ResumeTask(taskID, ""); err != nil {
			t.Fatalf("dm2.ResumeTask failed: %v", err)
		}
		done := waitForTaskStatus(t, dm2, taskID, DownloadStatusCompleted, 10*time.Second)
		if done.OutputFile != origOutputFile || videoHits.Load() != vHitsBefore || audioHits.Load() != aHitsBefore {
			t.Fatalf("cold-restart assets resume re-downloaded or renamed primary output: file=%q (want %q), videoHits %d->%d, audioHits %d->%d",
				done.OutputFile, origOutputFile, vHitsBefore, videoHits.Load(), aHitsBefore, audioHits.Load())
		}
		if len(done.Assets) != 3 {
			t.Fatalf("expected 3 deduplicated assets (cover, danmaku, metadata), got %+v", done.Assets)
		}
	})

	t.Run("concurrent_persist_state_preserves_monotonic_snapshot_order", func(t *testing.T) {
		blockCh := make(chan struct{})
		defer close(blockCh)
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			select {
			case <-r.Context().Done():
			case <-blockCh:
			}
		}))
		defer srv.Close()

		dlDir := t.TempDir()
		client := httpxtest.NewHostRewriteClient(srv)
		dm, err := NewDownloadManager(New(client), DownloadConfig{
			DownloadDir:    dlDir,
			DisableFFmpeg:  true,
			MaxConcurrency: 2,
		})
		if err != nil {
			t.Fatalf("NewDownloadManager failed: %v", err)
		}
		defer func() { _ = dm.Close() }()

		urls := slices.Repeat([]string{"BV1xx411c7mD"}, 6)
		created, err := dm.CreateTasks(context.Background(), CreateDownloadRequest{URLs: urls})
		if err != nil {
			t.Fatalf("CreateTasks failed: %v", err)
		}

		stopFlusher := make(chan struct{})
		var flushWG sync.WaitGroup
		for w := 0; w < 4; w++ {
			flushWG.Add(1)
			go func(seed int) {
				defer flushWG.Done()
				for {
					select {
					case <-stopFlusher:
						return
					default:
						targetID := created[seed%len(created)].ID
						dm.saveTaskTrackState(targetID, "video", &trackTransferState{
							TotalSize: 8192,
							ChunkSize: 4096,
							Chunks:    []chunkRange{{Index: 0, Start: 0, End: 4095, Current: 1024}},
						})
					}
				}
			}(w)
		}

		for _, task := range created {
			if _, delErr := dm.DeleteTask(task.ID, true); delErr != nil {
				t.Fatalf("DeleteTask(%s) failed: %v", task.ID, delErr)
			}
		}
		close(stopFlusher)
		flushWG.Wait()

		persisted, err := dm.store.Load()
		if err != nil {
			t.Fatalf("store.Load() failed: %v", err)
		}
		if len(persisted.Tasks) != 0 || len(persisted.Order) != 0 {
			t.Fatalf("out-of-order persistState resurrected deleted tasks: order=%v tasks=%d",
				persisted.Order, len(persisted.Tasks))
		}
	})
}
