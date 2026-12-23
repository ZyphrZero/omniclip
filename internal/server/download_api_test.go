package server

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ZyphrZero/omniclip/internal/contract"
	"github.com/ZyphrZero/omniclip/internal/httpx/httpxtest"
	"github.com/ZyphrZero/omniclip/internal/platforms/bilibili"
	"github.com/ZyphrZero/omniclip/internal/registry"
)

// --- Shared offline synthetic fMP4 & range test fixtures ---

func makeServerTestBox(boxType string, payload []byte) []byte {
	out := make([]byte, 8+len(payload))
	binary.BigEndian.PutUint32(out[0:4], uint32(len(out)))
	copy(out[4:8], boxType)
	copy(out[8:], payload)
	return out
}

func makeServerTestFullBox(boxType string, version byte, flags uint32, body []byte) []byte {
	p := make([]byte, 4+len(body))
	p[0] = version
	p[1] = byte(flags >> 16)
	p[2] = byte(flags >> 8)
	p[3] = byte(flags)
	copy(p[4:], body)
	return makeServerTestBox(boxType, p)
}

func wrapServerTestContainer(boxType string, children ...[]byte) []byte {
	var body bytes.Buffer
	for _, c := range children {
		body.Write(c)
	}
	return makeServerTestBox(boxType, body.Bytes())
}

func buildServerTestFMP4(trackID, timescale uint32, fragCount, fragPayloadBytes int, seed byte) []byte {
	ftyp := makeServerTestBox("ftyp", append([]byte("iso5\x00\x00\x02\x00"), []byte("iso5mp41")...))

	mvhdBody := make([]byte, 96)
	binary.BigEndian.PutUint32(mvhdBody[8:12], 1000)
	binary.BigEndian.PutUint32(mvhdBody[12:16], uint32(fragCount*1000))
	binary.BigEndian.PutUint32(mvhdBody[92:96], trackID+1)
	mvhd := makeServerTestFullBox("mvhd", 0, 0, mvhdBody)

	tkhdBody := make([]byte, 80)
	binary.BigEndian.PutUint32(tkhdBody[8:12], trackID)
	tkhd := makeServerTestFullBox("tkhd", 0, 3, tkhdBody)

	mdhdBody := make([]byte, 20)
	binary.BigEndian.PutUint32(mdhdBody[8:12], timescale)
	mdhd := makeServerTestFullBox("mdhd", 0, 0, mdhdBody)
	mdia := wrapServerTestContainer("mdia", mdhd)
	trak := wrapServerTestContainer("trak", tkhd, mdia)

	trexBody := make([]byte, 20)
	binary.BigEndian.PutUint32(trexBody[0:4], trackID)
	binary.BigEndian.PutUint32(trexBody[4:8], 1)
	trex := makeServerTestFullBox("trex", 0, 0, trexBody)
	mvex := wrapServerTestContainer("mvex", trex)

	moov := wrapServerTestContainer("moov", mvhd, trak, mvex)
	sidx := makeServerTestBox("sidx", make([]byte, 24))

	var out bytes.Buffer
	out.Write(ftyp)
	out.Write(moov)
	out.Write(sidx)

	for i := 0; i < fragCount; i++ {
		mfhdBody := make([]byte, 4)
		binary.BigEndian.PutUint32(mfhdBody[0:4], uint32(i+1))
		mfhd := makeServerTestFullBox("mfhd", 0, 0, mfhdBody)

		tfhdBody := make([]byte, 4)
		binary.BigEndian.PutUint32(tfhdBody[0:4], trackID)
		tfhd := makeServerTestFullBox("tfhd", 0, 0x020000, tfhdBody)

		tfdtBody := make([]byte, 4)
		binary.BigEndian.PutUint32(tfdtBody[0:4], uint32(i*1000))
		tfdt := makeServerTestFullBox("tfdt", 0, 0, tfdtBody)

		trunBody := make([]byte, 8)
		binary.BigEndian.PutUint32(trunBody[0:4], 1)
		binary.BigEndian.PutUint32(trunBody[4:8], 128)
		trun := makeServerTestFullBox("trun", 0, 0x000001, trunBody)

		traf := wrapServerTestContainer("traf", tfhd, tfdt, trun)
		moof := wrapServerTestContainer("moof", mfhd, traf)

		payload := make([]byte, fragPayloadBytes)
		for j := range payload {
			payload[j] = byte((int(seed) + i*29 + j) % 251)
		}
		mdat := makeServerTestBox("mdat", payload)
		out.Write(moof)
		out.Write(mdat)
	}
	return out.Bytes()
}

func serveTestRangeBytes(w http.ResponseWriter, r *http.Request, data []byte, contentType string) {
	if contentType != "" {
		w.Header().Set("Content-Type", contentType)
	}
	w.Header().Set("Accept-Ranges", "bytes")
	rangeHdr := r.Header.Get("Range")
	if rangeHdr == "" {
		w.Header().Set("Content-Length", strconv.Itoa(len(data)))
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(data)
		return
	}
	spec := strings.TrimPrefix(rangeHdr, "bytes=")
	parts := strings.SplitN(spec, "-", 2)
	start, err := strconv.Atoi(parts[0])
	end := len(data) - 1
	if len(parts) == 2 && parts[1] != "" {
		if parsedEnd, err2 := strconv.Atoi(parts[1]); err2 == nil && parsedEnd < len(data) {
			end = parsedEnd
		}
	}
	if err != nil || start < 0 || start >= len(data) || end < start {
		w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
		return
	}
	slice := data[start : end+1]
	w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, end, len(data)))
	w.Header().Set("Content-Length", strconv.Itoa(len(slice)))
	w.WriteHeader(http.StatusPartialContent)
	_, _ = w.Write(slice)
}

func waitForServerDownloadStatus(t *testing.T, dm *bilibili.DownloadManager, id string, want bilibili.DownloadStatus, timeout time.Duration) *bilibili.DownloadTask {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		task, err := dm.GetTask(id)
		if err != nil {
			t.Fatalf("GetTask(%q) failed: %v", id, err)
		}
		if task.Status == want {
			return task
		}
		if want == bilibili.DownloadStatusCompleted && task.Status == bilibili.DownloadStatusFailed {
			t.Fatalf("task %s failed unexpectedly: %s (warnings=%v)", id, task.Error, task.Warnings)
		}
		time.Sleep(15 * time.Millisecond)
	}
	task, _ := dm.GetTask(id)
	t.Fatalf("timed out waiting for task %s status=%s (last=%+v)", id, want, task)
	return nil
}

// --- 1. Environment Configuration Tests ---

func unsetEnvForTest(t *testing.T, keys ...string) {
	t.Helper()
	for _, key := range keys {
		k := key
		orig, had := os.LookupEnv(k)
		if err := os.Unsetenv(k); err != nil {
			t.Fatalf("os.Unsetenv(%q): %v", k, err)
		}
		t.Cleanup(func() {
			if had {
				_ = os.Setenv(k, orig)
			} else {
				_ = os.Unsetenv(k)
			}
		})
	}
}

func TestConfigFromEnvBilibiliDownloadSettings(t *testing.T) {
	// 1. Default values when genuinely unset in the environment.
	unsetEnvForTest(t,
		"VERCEL",
		"LISTEN_ADDR",
		"ADDR",
		"PORT",
		"PARSE_TIMEOUT_SEC",
		"PROXY_ALLOWED_SUFFIXES",
		"BILIBILI_DOWNLOAD_DIR",
		"BILIBILI_DOWNLOAD_CONCURRENCY",
		"BILIBILI_DOWNLOAD_THREADS",
		"BILIBILI_DOWNLOAD_CHUNK_MB",
		"BILIBILI_DOWNLOAD_MERGE_CONCURRENCY",
		"BILIBILI_DOWNLOAD_SPEED_LIMIT_KB",
		"BILIBILI_DOWNLOAD_FILENAME_TEMPLATE",
		"BILIBILI_DOWNLOAD_CDN_MIRROR_FALLBACK",
		"FFMPEG_PATH",
	)

	defCfg := ConfigFromEnv()
	if defCfg.Addr != ":8080" {
		t.Errorf("default Addr = %q, want :8080", defCfg.Addr)
	}
	if defCfg.BilibiliDownloadDir != ".downloads/bilibili" {
		t.Errorf("default BilibiliDownloadDir = %q, want .downloads/bilibili", defCfg.BilibiliDownloadDir)
	}
	if defCfg.BilibiliDownloadConcurrency != 2 {
		t.Errorf("default BilibiliDownloadConcurrency = %d, want 2", defCfg.BilibiliDownloadConcurrency)
	}
	if defCfg.BilibiliDownloadThreads != 4 {
		t.Errorf("default BilibiliDownloadThreads = %d, want 4", defCfg.BilibiliDownloadThreads)
	}
	if defCfg.BilibiliDownloadChunkMB != 4 {
		t.Errorf("default BilibiliDownloadChunkMB = %d, want 4", defCfg.BilibiliDownloadChunkMB)
	}
	if defCfg.BilibiliDownloadMergeConcurrency != 1 {
		t.Errorf("default BilibiliDownloadMergeConcurrency = %d, want 1", defCfg.BilibiliDownloadMergeConcurrency)
	}
	if defCfg.BilibiliDownloadSpeedLimitKB != 0 {
		t.Errorf("default BilibiliDownloadSpeedLimitKB = %d, want 0", defCfg.BilibiliDownloadSpeedLimitKB)
	}
	if defCfg.BilibiliDownloadFilenameTemplate != "" {
		t.Errorf("default BilibiliDownloadFilenameTemplate = %q, want empty", defCfg.BilibiliDownloadFilenameTemplate)
	}
	if defCfg.BilibiliDownloadCDNMirrorFallback == nil || !*defCfg.BilibiliDownloadCDNMirrorFallback {
		t.Errorf("default BilibiliDownloadCDNMirrorFallback = %v, want true", defCfg.BilibiliDownloadCDNMirrorFallback)
	}
	if defCfg.FFmpegPath != "" {
		t.Errorf("default FFmpegPath = %q, want empty", defCfg.FFmpegPath)
	}

	// 2. Explicit disablement tokens ("" / whitespace / off / false / none / disabled) set BilibiliDownloadDir = "".
	for _, disableVal := range []string{"", "   ", "off", "OFF", "false", "FALSE", "none", "None", "disabled", "DISABLED"} {
		t.Setenv("BILIBILI_DOWNLOAD_DIR", disableVal)
		disCfg := ConfigFromEnv()
		if disCfg.BilibiliDownloadDir != "" {
			t.Errorf("BILIBILI_DOWNLOAD_DIR=%q -> BilibiliDownloadDir = %q, want empty (disabled)", disableVal, disCfg.BilibiliDownloadDir)
		}
	}

	// 3. Invalid non-numeric values fall back cleanly to defaults, plus server env vars parsing.
	t.Setenv("PORT", "9090")
	t.Setenv("PARSE_TIMEOUT_SEC", "45s")
	t.Setenv("PROXY_ALLOWED_SUFFIXES", " bilivideo.com , hdslb.com ,, ")
	t.Setenv("BILIBILI_DOWNLOAD_CONCURRENCY", "not-a-number")
	t.Setenv("BILIBILI_DOWNLOAD_THREADS", "invalid")
	t.Setenv("BILIBILI_DOWNLOAD_CHUNK_MB", "bad")
	t.Setenv("BILIBILI_DOWNLOAD_MERGE_CONCURRENCY", "oops")
	t.Setenv("BILIBILI_DOWNLOAD_SPEED_LIMIT_KB", "nan")
	t.Setenv("BILIBILI_DOWNLOAD_CDN_MIRROR_FALLBACK", "invalid-bool")

	fallbackCfg := ConfigFromEnv()
	if fallbackCfg.Addr != ":9090" {
		t.Errorf("PORT=9090 -> Addr = %q, want :9090", fallbackCfg.Addr)
	}
	if fallbackCfg.ParseTimeout != 45*time.Second {
		t.Errorf("PARSE_TIMEOUT_SEC=45s -> ParseTimeout = %v, want 45s", fallbackCfg.ParseTimeout)
	}
	if len(fallbackCfg.ProxyAllowedSuffixes) != 2 || fallbackCfg.ProxyAllowedSuffixes[0] != "bilivideo.com" || fallbackCfg.ProxyAllowedSuffixes[1] != "hdslb.com" {
		t.Errorf("unexpected ProxyAllowedSuffixes: %v", fallbackCfg.ProxyAllowedSuffixes)
	}
	if fallbackCfg.BilibiliDownloadConcurrency != 2 || fallbackCfg.BilibiliDownloadThreads != 4 ||
		fallbackCfg.BilibiliDownloadChunkMB != 4 || fallbackCfg.BilibiliDownloadMergeConcurrency != 1 ||
		fallbackCfg.BilibiliDownloadSpeedLimitKB != 0 || fallbackCfg.BilibiliDownloadCDNMirrorFallback == nil || !*fallbackCfg.BilibiliDownloadCDNMirrorFallback {
		t.Errorf("invalid non-numeric env vars did not fall back to defaults: %+v", fallbackCfg)
	}

	t.Setenv("ADDR", "127.0.0.1:7070")
	if got := ConfigFromEnv().Addr; got != "127.0.0.1:7070" {
		t.Errorf("ADDR precedence failed: got %q, want 127.0.0.1:7070", got)
	}
	t.Setenv("LISTEN_ADDR", "127.0.0.1:6060")
	if got := ConfigFromEnv().Addr; got != "127.0.0.1:6060" {
		t.Errorf("LISTEN_ADDR precedence failed: got %q, want 127.0.0.1:6060", got)
	}

	// 4. Clamping & custom values
	t.Setenv("BILIBILI_DOWNLOAD_DIR", "/data/bili")
	t.Setenv("BILIBILI_DOWNLOAD_CONCURRENCY", "99")
	t.Setenv("BILIBILI_DOWNLOAD_THREADS", "0")
	t.Setenv("BILIBILI_DOWNLOAD_CHUNK_MB", "64")
	t.Setenv("BILIBILI_DOWNLOAD_MERGE_CONCURRENCY", "-3")
	t.Setenv("BILIBILI_DOWNLOAD_SPEED_LIMIT_KB", "-50")
	t.Setenv("BILIBILI_DOWNLOAD_FILENAME_TEMPLATE", "{bvid}_{title}")
	t.Setenv("BILIBILI_DOWNLOAD_CDN_MIRROR_FALLBACK", "false")
	t.Setenv("FFMPEG_PATH", "/usr/local/bin/ffmpeg")

	custom := ConfigFromEnv()
	if custom.BilibiliDownloadDir != "/data/bili" {
		t.Errorf("BilibiliDownloadDir = %q, want /data/bili", custom.BilibiliDownloadDir)
	}
	if custom.BilibiliDownloadConcurrency != 8 {
		t.Errorf("clamped Concurrency = %d, want 8", custom.BilibiliDownloadConcurrency)
	}
	if custom.BilibiliDownloadThreads != 1 {
		t.Errorf("clamped Threads = %d, want 1", custom.BilibiliDownloadThreads)
	}
	if custom.BilibiliDownloadChunkMB != 32 {
		t.Errorf("clamped ChunkMB = %d, want 32", custom.BilibiliDownloadChunkMB)
	}
	if custom.BilibiliDownloadMergeConcurrency != 1 {
		t.Errorf("clamped MergeConcurrency = %d, want 1", custom.BilibiliDownloadMergeConcurrency)
	}
	if custom.BilibiliDownloadSpeedLimitKB != 0 {
		t.Errorf("clamped SpeedLimitKB = %d, want 0", custom.BilibiliDownloadSpeedLimitKB)
	}
	if custom.BilibiliDownloadFilenameTemplate != "{bvid}_{title}" {
		t.Errorf("FilenameTemplate = %q, want {bvid}_{title}", custom.BilibiliDownloadFilenameTemplate)
	}
	if custom.BilibiliDownloadCDNMirrorFallback == nil || *custom.BilibiliDownloadCDNMirrorFallback {
		t.Errorf("CDNMirrorFallback = %v, want false", custom.BilibiliDownloadCDNMirrorFallback)
	}
	if custom.FFmpegPath != "/usr/local/bin/ffmpeg" {
		t.Errorf("FFmpegPath = %q, want /usr/local/bin/ffmpeg", custom.FFmpegPath)
	}
}

// --- 2. Full Offline E2E Bilibili Download REST API Tests ---

func TestBilibiliDownloadAPIFullLifecycleAndFileServing(t *testing.T) {
	videoBytes := buildServerTestFMP4(1, 90000, 4, 2048, 0x33)
	audioBytes := buildServerTestFMP4(2, 48000, 4, 1024, 0x44)
	coverBytes := append([]byte{0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 'J', 'F', 'I', 'F', 0x00}, bytes.Repeat([]byte{0xCD}, 256)...)

	// Pause gate for deterministic pause/resume testing on BV1pause00001
	pauseEntered := make(chan struct{})
	var pauseEnteredOnce sync.Once
	pauseRelease := make(chan struct{})
	var pauseActive atomic.Bool
	pauseActive.Store(true)
	var resumeSawCookie atomic.Bool

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origHost := r.Header.Get(httpxtest.HeaderOriginalHost)
		switch {
		case origHost == "api.bilibili.com" && r.URL.Path == "/bapis/bilibili.api.ticket.v1.Ticket/GenWebTicket":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"code":0,"data":{"ticket":"mock_ticket","created_at":1735660800,"ttl":259200}}`))
		case origHost == "api.bilibili.com" && r.URL.Path == "/x/web-interface/nav":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"code":0,"data":{"isLogin":true,"wbi_img":{"img_url":"https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png","sub_url":"https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png"}}}`))
		case origHost == "api.bilibili.com" && r.URL.Path == "/x/web-interface/view":
			bvid := r.URL.Query().Get("bvid")
			if strings.Contains(r.Header.Get("Cookie"), "SESSDATA=resumed_cookie_123") {
				resumeSawCookie.Store(true)
			}
			title := "中文测试视频_" + bvid
			cid := int64(20001)
			if bvid == "BV1pau000001" {
				cid = 20002
			} else if bvid == "BV1bat000002" {
				cid = 20003
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code":    0,
				"message": "0",
				"data": map[string]any{
					"bvid":     bvid,
					"aid":      170001,
					"title":    title,
					"desc":     "离线全链路下载API测试",
					"pic":      "https://i0.hdslb.com/bfs/archive/api_cover.jpg",
					"pubdate":  1735660800,
					"duration": 4,
					"cid":      cid,
					"owner":    map[string]any{"mid": 9001, "name": "测试UP主", "face": "https://i1.hdslb.com/face.jpg"},
					"pages":    []map[string]any{{"cid": cid, "page": 1, "part": "第一集", "duration": 4}},
				},
			})
		case origHost == "api.bilibili.com" && (r.URL.Path == "/x/player/wbi/playurl" || r.URL.Path == "/x/player/playurl"):
			cid := r.URL.Query().Get("cid")
			videoPath := "/upgcxcode/video_fast.m4s"
			if cid == "20002" {
				videoPath = "/upgcxcode/video_pause.m4s"
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"quality":    80,
					"format":     "mp4",
					"timelength": 4000,
					"dash": map[string]any{
						"duration": 4,
						"video": []map[string]any{
							{
								"id":       80,
								"baseUrl":  "https://cn-sh-fx-01.bilivideo.com" + videoPath,
								"codecs":   "avc1.64001f",
								"codecid":  7,
								"width":    1920,
								"height":   1080,
								"mimeType": "video/mp4",
							},
						},
						"audio": []map[string]any{
							{
								"id":       30280,
								"baseUrl":  "https://cn-sh-fx-01.bilivideo.com/upgcxcode/audio_fast.m4s",
								"codecs":   "mp4a.40.2",
								"mimeType": "audio/mp4",
							},
						},
					},
				},
			})
		case origHost == "cn-sh-fx-01.bilivideo.com" && r.URL.Path == "/upgcxcode/video_fast.m4s":
			serveTestRangeBytes(w, r, videoBytes, "video/mp4")
		case origHost == "cn-sh-fx-01.bilivideo.com" && r.URL.Path == "/upgcxcode/video_pause.m4s":
			// Allow Range 0-0 probe immediately, hold chunk Range requests while pauseActive is true.
			if r.Header.Get("Range") != "bytes=0-0" && pauseActive.Load() {
				pauseEnteredOnce.Do(func() { close(pauseEntered) })
				select {
				case <-r.Context().Done():
					return
				case <-pauseRelease:
				}
			}
			serveTestRangeBytes(w, r, videoBytes, "video/mp4")
		case origHost == "cn-sh-fx-01.bilivideo.com" && r.URL.Path == "/upgcxcode/audio_fast.m4s":
			serveTestRangeBytes(w, r, audioBytes, "audio/mp4")
		case origHost == "i0.hdslb.com" && r.URL.Path == "/bfs/archive/api_cover.jpg":
			w.Header().Set("Content-Type", "image/jpeg")
			_, _ = w.Write(coverBytes)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer upstream.Close()

	downloadDir := t.TempDir()
	client := httpxtest.NewHostRewriteClient(upstream)
	reg := NewDefaultRegistry(client)
	biliP, _ := reg.Get("bilibili")
	dm, err := bilibili.NewDownloadManager(biliP.(*bilibili.Parser), bilibili.DownloadConfig{
		DownloadDir:      downloadDir,
		MaxConcurrency:   2,
		DefaultThreads:   2,
		ChunkSizeBytes:   2048,
		MergeConcurrency: 1,
		DisableFFmpeg:    true,
		RetryBaseDelay:   5 * time.Millisecond,
		Client:           client,
		ProbeClient:      client,
		Logger:           newSilentLogger(),
	})
	if err != nil {
		t.Fatalf("NewDownloadManager failed: %v", err)
	}

	srv, err := New(Dependencies{
		Config:                  Config{RateLimitRPS: 0},
		Registry:                reg,
		BilibiliDownloadManager: dm,
		Logger:                  newSilentLogger(),
	})
	if err != nil {
		t.Fatalf("server.New failed: %v", err)
	}
	defer func() { _ = srv.Close() }()
	h := srv.Handler()

	// 1. GET /api/v1/bilibili/downloads/config
	cfgEnv := doJSONRequest(t, h, http.MethodGet, "/api/v1/bilibili/downloads/config", nil)
	if cfgEnv.Code != contract.CodeOK || cfgEnv.Msg != "ok" {
		t.Fatalf("GET /config unexpected envelope: %+v", cfgEnv)
	}
	var cfgInfo bilibili.DownloadConfigInfo
	if err := json.Unmarshal(cfgEnv.Data, &cfgInfo); err != nil {
		t.Fatalf("unmarshal config info: %v", err)
	}
	if !cfgInfo.Enabled || cfgInfo.FFmpegAvailable || cfgInfo.MuxMode != bilibili.DownloadMuxerFMP4 ||
		cfgInfo.MaxThreads != bilibili.MaxDownloadThreads || cfgInfo.DefaultThreads != 2 || !cfgInfo.CDNMirrorFallback {
		t.Fatalf("unexpected DownloadConfigInfo: %+v", cfgInfo)
	}

	// 2. GET /api/v1/bilibili/downloads (empty -> non-nil [] JSON array)
	emptyListEnv := doJSONRequest(t, h, http.MethodGet, "/api/v1/bilibili/downloads", nil)
	if emptyListEnv.Code != contract.CodeOK || !strings.Contains(string(emptyListEnv.Data), `"tasks":[]`) {
		t.Fatalf("empty GET /downloads must serialize tasks as [], got %s", string(emptyListEnv.Data))
	}

	// 3. POST /api/v1/bilibili/downloads (single URL with cover + metadata extras)
	singlePayload := []byte(`{
		"url": "https://www.bilibili.com/video/BV1api000001",
		"mode": "video_audio",
		"container": "mp4",
		"threads": 2,
		"extras": {"cover": true, "metadata": true, "metadata_format": "json"}
	}`)
	createEnv := doJSONRequest(t, h, http.MethodPost, "/api/v1/bilibili/downloads", singlePayload)
	if createEnv.Code != contract.CodeOK {
		t.Fatalf("POST /downloads failed: %+v", createEnv)
	}
	var createData struct {
		Task  *bilibili.DownloadTask   `json:"task"`
		Tasks []*bilibili.DownloadTask `json:"tasks"`
	}
	if err := json.Unmarshal(createEnv.Data, &createData); err != nil {
		t.Fatalf("unmarshal create response: %v", err)
	}
	if createData.Task == nil || len(createData.Tasks) != 1 || createData.Task.ID != createData.Tasks[0].ID {
		t.Fatalf("unexpected single create data: %+v", createData)
	}
	singleID := createData.Task.ID

	completed := waitForServerDownloadStatus(t, dm, singleID, bilibili.DownloadStatusCompleted, 5*time.Second)
	if !completed.FileReady || completed.OutputFile == "" || completed.Muxer != bilibili.DownloadMuxerFMP4 {
		t.Fatalf("unexpected completed task: %+v", completed)
	}

	// 4. GET /api/v1/bilibili/downloads/{id}
	getEnv := doJSONRequest(t, h, http.MethodGet, "/api/v1/bilibili/downloads/"+singleID, nil)
	if getEnv.Code != contract.CodeOK {
		t.Fatalf("GET /{id} failed: %+v", getEnv)
	}
	var gotTask bilibili.DownloadTask
	if err := json.Unmarshal(getEnv.Data, &gotTask); err != nil {
		t.Fatalf("unmarshal GET /{id}: %v", err)
	}
	if gotTask.ID != singleID || gotTask.Status != bilibili.DownloadStatusCompleted || len(gotTask.Assets) < 2 {
		t.Fatalf("unexpected GET /{id} task: %+v", gotTask)
	}

	// 5. GET /api/v1/bilibili/downloads?status=completed and ?status=failed
	compListEnv := doJSONRequest(t, h, http.MethodGet, "/api/v1/bilibili/downloads?status=completed", nil)
	var listData struct {
		Summary bilibili.DownloadSummary `json:"summary"`
		Tasks   []*bilibili.DownloadTask `json:"tasks"`
	}
	if err := json.Unmarshal(compListEnv.Data, &listData); err != nil {
		t.Fatalf("unmarshal list data: %v", err)
	}
	if listData.Summary.Total != 1 || listData.Summary.Completed != 1 || len(listData.Tasks) != 1 {
		t.Fatalf("unexpected completed listData: %+v", listData)
	}

	failListEnv := doJSONRequest(t, h, http.MethodGet, "/api/v1/bilibili/downloads?status=failed", nil)
	if !strings.Contains(string(failListEnv.Data), `"tasks":[]`) || !strings.Contains(string(failListEnv.Data), `"completed":1`) {
		t.Fatalf("unexpected failed-filtered listData: %s", string(failListEnv.Data))
	}

	// 6. GET, HEAD, Range 206, ?inline=1, and ?asset= on /api/v1/bilibili/downloads/{id}/file
	fullRec := httptest.NewRecorder()
	h.ServeHTTP(fullRec, httptest.NewRequest(http.MethodGet, "/api/v1/bilibili/downloads/"+singleID+"/file", nil))
	if fullRec.Code != http.StatusOK {
		t.Fatalf("GET /file HTTP %d, want 200 (body=%s)", fullRec.Code, fullRec.Body.String())
	}
	fullBytes := fullRec.Body.Bytes()
	if len(fullBytes) < 32 || string(fullBytes[4:8]) != "ftyp" {
		t.Fatalf("GET /file returned invalid MP4 payload (len=%d)", len(fullBytes))
	}
	if ct := fullRec.Header().Get("Content-Type"); ct != "video/mp4" {
		t.Errorf("GET /file Content-Type = %q, want video/mp4", ct)
	}
	if xcto := fullRec.Header().Get("X-Content-Type-Options"); xcto != "nosniff" {
		t.Errorf("GET /file X-Content-Type-Options = %q, want nosniff", xcto)
	}
	if cc := fullRec.Header().Get("Cache-Control"); cc != "private, no-store" {
		t.Errorf("GET /file Cache-Control = %q, want private, no-store", cc)
	}
	cd := fullRec.Header().Get("Content-Disposition")
	if !strings.HasPrefix(cd, "attachment; filename=") || !strings.Contains(cd, "filename*=UTF-8''") || !strings.Contains(cd, "%E4%B8%AD%E6%96%87") {
		t.Errorf("GET /file expected RFC 5987 UTF-8 Content-Disposition, got %q", cd)
	}

	// HEAD /file
	headRec := httptest.NewRecorder()
	h.ServeHTTP(headRec, httptest.NewRequest(http.MethodHead, "/api/v1/bilibili/downloads/"+singleID+"/file", nil))
	if headRec.Code != http.StatusOK || headRec.Body.Len() != 0 {
		t.Fatalf("HEAD /file HTTP %d bodyLen=%d", headRec.Code, headRec.Body.Len())
	}
	if cl := headRec.Header().Get("Content-Length"); cl != strconv.Itoa(len(fullBytes)) {
		t.Errorf("HEAD /file Content-Length = %q, want %d", cl, len(fullBytes))
	}
	if ar := headRec.Header().Get("Accept-Ranges"); ar != "bytes" {
		t.Errorf("HEAD /file Accept-Ranges = %q, want bytes", ar)
	}

	// Range: bytes=0-15 -> 206 Partial Content
	rangeReq := httptest.NewRequest(http.MethodGet, "/api/v1/bilibili/downloads/"+singleID+"/file", nil)
	rangeReq.Header.Set("Range", "bytes=0-15")
	rangeRec := httptest.NewRecorder()
	h.ServeHTTP(rangeRec, rangeReq)
	if rangeRec.Code != http.StatusPartialContent {
		t.Fatalf("Range GET /file HTTP %d, want 206 (body=%s)", rangeRec.Code, rangeRec.Body.String())
	}
	wantCR := fmt.Sprintf("bytes 0-15/%d", len(fullBytes))
	if gotCR := rangeRec.Header().Get("Content-Range"); gotCR != wantCR {
		t.Errorf("Range GET /file Content-Range = %q, want %q", gotCR, wantCR)
	}
	if !bytes.Equal(rangeRec.Body.Bytes(), fullBytes[:16]) {
		t.Errorf("Range GET /file returned wrong slice bytes")
	}

	// ?inline=1 switches Content-Disposition to inline
	inlineRec := httptest.NewRecorder()
	h.ServeHTTP(inlineRec, httptest.NewRequest(http.MethodGet, "/api/v1/bilibili/downloads/"+singleID+"/file?inline=1", nil))
	if inlineRec.Code != http.StatusOK || !strings.HasPrefix(inlineRec.Header().Get("Content-Disposition"), "inline; filename=") {
		t.Errorf("GET /file?inline=1 unexpected HTTP %d CD=%q", inlineRec.Code, inlineRec.Header().Get("Content-Disposition"))
	}

	// ?asset=<cover> serves the companion cover JPEG, and ?asset=<metadata.info.json> serves valid 200 application/json
	var coverAssetName, metaAssetName string
	for _, a := range gotTask.Assets {
		switch a.Kind {
		case "cover":
			coverAssetName = a.Name
		case "metadata":
			metaAssetName = a.Name
		}
	}
	if coverAssetName == "" || metaAssetName == "" {
		t.Fatalf("expected cover and metadata (.info.json) assets in %+v", gotTask.Assets)
	}
	assetRec := httptest.NewRecorder()
	h.ServeHTTP(assetRec, httptest.NewRequest(http.MethodGet, "/api/v1/bilibili/downloads/"+singleID+"/file?asset="+url.QueryEscape(coverAssetName), nil))
	if assetRec.Code != http.StatusOK || assetRec.Header().Get("Content-Type") != "image/jpeg" || !bytes.Equal(assetRec.Body.Bytes(), coverBytes) {
		t.Fatalf("GET /file?asset=%s failed: HTTP %d ct=%q len=%d", coverAssetName, assetRec.Code, assetRec.Header().Get("Content-Type"), assetRec.Body.Len())
	}

	metaRec := httptest.NewRecorder()
	h.ServeHTTP(metaRec, httptest.NewRequest(http.MethodGet, "/api/v1/bilibili/downloads/"+singleID+"/file?asset="+url.QueryEscape(metaAssetName), nil))
	if metaRec.Code != http.StatusOK || !strings.HasPrefix(metaRec.Header().Get("Content-Type"), "application/json") {
		t.Fatalf("GET /file?asset=%s expected HTTP 200 application/json, got %d ct=%q", metaAssetName, metaRec.Code, metaRec.Header().Get("Content-Type"))
	}
	var metaPayload map[string]any
	if err := json.Unmarshal(metaRec.Body.Bytes(), &metaPayload); err != nil || metaPayload["bvid"] != "BV1api000001" {
		t.Fatalf("GET /file?asset=%s unexpected JSON metadata: err=%v body=%s", metaAssetName, err, metaRec.Body.String())
	}

	// Conditional If-Modified-Since -> 304 Not Modified on GET and HEAD
	lastMod := headRec.Header().Get("Last-Modified")
	if lastMod == "" {
		t.Fatal("expected Last-Modified header on HEAD /file")
	}
	for _, m := range []string{http.MethodGet, http.MethodHead} {
		imsReq := httptest.NewRequest(m, "/api/v1/bilibili/downloads/"+singleID+"/file", nil)
		imsReq.Header.Set("If-Modified-Since", lastMod)
		imsRec := httptest.NewRecorder()
		h.ServeHTTP(imsRec, imsReq)
		if imsRec.Code != http.StatusNotModified || imsRec.Body.Len() != 0 {
			t.Fatalf("%s /file with If-Modified-Since expected 304 & 0-byte body, got %d len=%d", m, imsRec.Code, imsRec.Body.Len())
		}
	}

	// Unsatisfiable Range -> 416 with 3.0 ErrorResponse JSON on GET, and 0-byte body on HEAD
	badRangeGet := httptest.NewRequest(http.MethodGet, "/api/v1/bilibili/downloads/"+singleID+"/file", nil)
	badRangeGet.Header.Set("Range", "bytes=99999999-")
	badRangeGetRec := httptest.NewRecorder()
	h.ServeHTTP(badRangeGetRec, badRangeGet)
	if badRangeGetRec.Code != http.StatusRequestedRangeNotSatisfiable {
		t.Fatalf("GET /file out-of-bounds Range expected 416, got %d", badRangeGetRec.Code)
	}
	if !strings.HasPrefix(badRangeGetRec.Header().Get("Content-Type"), "application/json") ||
		!strings.Contains(badRangeGetRec.Body.String(), `"code":400`) ||
		!strings.Contains(badRangeGetRec.Body.String(), `"data":[]`) {
		t.Fatalf("GET /file 416 expected 3.0 ErrorResponse JSON, got ct=%q body=%s", badRangeGetRec.Header().Get("Content-Type"), badRangeGetRec.Body.String())
	}
	if wantCR416 := fmt.Sprintf("bytes */%d", len(fullBytes)); badRangeGetRec.Header().Get("Content-Range") != wantCR416 {
		t.Errorf("GET /file 416 Content-Range = %q, want %q", badRangeGetRec.Header().Get("Content-Range"), wantCR416)
	}

	badRangeHead := httptest.NewRequest(http.MethodHead, "/api/v1/bilibili/downloads/"+singleID+"/file", nil)
	badRangeHead.Header.Set("Range", "bytes=99999999-")
	badRangeHeadRec := httptest.NewRecorder()
	h.ServeHTTP(badRangeHeadRec, badRangeHead)
	if badRangeHeadRec.Code != http.StatusRequestedRangeNotSatisfiable || badRangeHeadRec.Body.Len() != 0 {
		t.Fatalf("HEAD /file 416 expected 0-byte body, got status=%d len=%d", badRangeHeadRec.Code, badRangeHeadRec.Body.Len())
	}

	// HEAD /file 400 and 404 error responses also emit 0-byte body
	for _, tc := range []struct {
		target string
		want   int
	}{
		{"/api/v1/bilibili/downloads/no-such-id/file", http.StatusNotFound},
		{"/api/v1/bilibili/downloads/" + singleID + "/file?asset=..%2Fevil", http.StatusBadRequest},
	} {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodHead, tc.target, nil))
		if rec.Code != tc.want || rec.Body.Len() != 0 {
			t.Fatalf("HEAD %s expected HTTP %d & 0-byte body, got %d len=%d", tc.target, tc.want, rec.Code, rec.Body.Len())
		}
	}

	// Invalid ?delete_files=foo returns code:400 + data:[] without deleting task
	badDelEnv := doJSONRequest(t, h, http.MethodDelete, "/api/v1/bilibili/downloads/"+singleID+"?delete_files=foo", nil)
	if badDelEnv.Code != contract.CodeBadRequest || strings.TrimSpace(string(badDelEnv.Data)) != "[]" {
		t.Fatalf("DELETE ?delete_files=foo expected code:400 data:[], got %+v", badDelEnv)
	}

	// POST /file returns 405 Method Not Allowed
	badFileMethodRec := httptest.NewRecorder()
	h.ServeHTTP(badFileMethodRec, httptest.NewRequest(http.MethodPost, "/api/v1/bilibili/downloads/"+singleID+"/file", nil))
	if badFileMethodRec.Code != http.StatusMethodNotAllowed || badFileMethodRec.Header().Get("Allow") != "GET, HEAD" {
		t.Fatalf("POST /file expected 405 + Allow: GET, HEAD, got %d allow=%q", badFileMethodRec.Code, badFileMethodRec.Header().Get("Allow"))
	}

	// 7. POST /api/v1/bilibili/downloads (batch URLs)
	batchCreateEnv := doJSONRequest(t, h, http.MethodPost, "/api/v1/bilibili/downloads",
		[]byte(`{"urls":["https://www.bilibili.com/video/BV1bat000001","https://www.bilibili.com/video/BV1bat000002"],"mode":"video_only"}`))
	if batchCreateEnv.Code != contract.CodeOK {
		t.Fatalf("batch POST /downloads failed: %+v", batchCreateEnv)
	}
	var batchData struct {
		Task  *bilibili.DownloadTask   `json:"task"`
		Tasks []*bilibili.DownloadTask `json:"tasks"`
	}
	if err := json.Unmarshal(batchCreateEnv.Data, &batchData); err != nil {
		t.Fatalf("unmarshal batch create data: %v", err)
	}
	if len(batchData.Tasks) != 2 || batchData.Task == nil || batchData.Task.ID != batchData.Tasks[0].ID {
		t.Fatalf("unexpected batch create response: %+v", batchData)
	}
	for _, bt := range batchData.Tasks {
		waitForServerDownloadStatus(t, dm, bt.ID, bilibili.DownloadStatusCompleted, 5*time.Second)
	}

	// 8. Pause & Resume via HTTP endpoints
	pauseCreateEnv := doJSONRequest(t, h, http.MethodPost, "/api/v1/bilibili/downloads",
		[]byte(`{"url":"https://www.bilibili.com/video/BV1pau000001","mode":"video_only","threads":1}`))
	if pauseCreateEnv.Code != contract.CodeOK {
		t.Fatalf("create pause test task failed: %+v", pauseCreateEnv)
	}
	var pauseCreateData struct {
		Task *bilibili.DownloadTask `json:"task"`
	}
	_ = json.Unmarshal(pauseCreateEnv.Data, &pauseCreateData)
	pauseID := pauseCreateData.Task.ID

	select {
	case <-pauseEntered:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for pause task to enter chunk download")
	}

	pauseEnv := doJSONRequest(t, h, http.MethodPost, "/api/v1/bilibili/downloads/"+pauseID+"/pause", nil)
	if pauseEnv.Code != contract.CodeOK || !strings.Contains(string(pauseEnv.Data), `"status":"paused"`) {
		t.Fatalf("POST /{id}/pause failed: %+v data=%s", pauseEnv, string(pauseEnv.Data))
	}

	pauseActive.Store(false)
	close(pauseRelease)

	// Resume via X-Platform-Cookie header fallback (empty JSON body)
	resHdrReq := httptest.NewRequest(http.MethodPost, "/api/v1/bilibili/downloads/"+pauseID+"/resume", nil)
	resHdrReq.Header.Set("X-Platform-Cookie", "SESSDATA=resumed_cookie_123")
	resHdrRec := httptest.NewRecorder()
	h.ServeHTTP(resHdrRec, resHdrReq)
	if resHdrRec.Code != http.StatusOK || !strings.Contains(resHdrRec.Body.String(), `"code":200`) {
		t.Fatalf("POST /{id}/resume with X-Platform-Cookie failed: HTTP %d body=%s", resHdrRec.Code, resHdrRec.Body.String())
	}
	waitForServerDownloadStatus(t, dm, pauseID, bilibili.DownloadStatusCompleted, 5*time.Second)
	if !resumeSawCookie.Load() {
		t.Errorf("expected resumed task to forward X-Platform-Cookie header fallback to api.bilibili.com")
	}

	// 9. DELETE /api/v1/bilibili/downloads/{id} with ?delete_files=false vs default (true)
	keepFileAbs := filepath.Join(downloadDir, gotTask.OutputFile)
	delKeepEnv := doJSONRequest(t, h, http.MethodDelete, "/api/v1/bilibili/downloads/"+singleID+"?delete_files=false", nil)
	if delKeepEnv.Code != contract.CodeOK || !strings.Contains(string(delKeepEnv.Data), `"deleted":true`) || !strings.Contains(string(delKeepEnv.Data), `"files_removed":false`) {
		t.Fatalf("DELETE ?delete_files=false unexpected: %s", string(delKeepEnv.Data))
	}
	if _, err := os.Stat(keepFileAbs); err != nil {
		t.Fatalf("expected output file preserved with delete_files=false, stat err=%v", err)
	}

	batch0, err := dm.GetTask(batchData.Tasks[0].ID)
	if err != nil {
		t.Fatalf("GetTask batch0: %v", err)
	}
	batch0FileAbs := filepath.Join(downloadDir, batch0.OutputFile)
	delDefaultEnv := doJSONRequest(t, h, http.MethodDelete, "/api/v1/bilibili/downloads/"+batch0.ID, nil)
	if delDefaultEnv.Code != contract.CodeOK || !strings.Contains(string(delDefaultEnv.Data), `"deleted":true`) || !strings.Contains(string(delDefaultEnv.Data), `"files_removed":true`) {
		t.Fatalf("DELETE default (delete_files=true) unexpected: %s", string(delDefaultEnv.Data))
	}
	if _, err := os.Stat(batch0FileAbs); !os.IsNotExist(err) {
		t.Fatalf("expected output file removed on default DELETE, stat err=%v", err)
	}

	// Deleted task returns 404
	missingEnv := doJSONRequest(t, h, http.MethodGet, "/api/v1/bilibili/downloads/"+batch0.ID, nil)
	if missingEnv.Code != contract.CodeNotFound || strings.TrimSpace(string(missingEnv.Data)) != "[]" {
		t.Fatalf("GET deleted task expected 404 data:[], got %+v data=%s", missingEnv, string(missingEnv.Data))
	}
}

// --- 3. Regression Test: `format` & `stream_mode` Forwarding in Parse & Batch ---

func TestParseAndBatchForwardFormatAndStreamMode(t *testing.T) {
	var (
		mu             sync.Mutex
		capturedParams []map[string]string
		capturedURLs   []string
	)
	reg := registry.New()
	reg.MustRegister(&mockPlatform{
		name:    "bilibili",
		domains: []string{"bilibili.com", "b23.tv"},
		fn: func(ctx context.Context, req *registry.ParseRequest) (*registry.ParseResult, error) {
			mu.Lock()
			cp := make(map[string]string, len(req.Params))
			for k, v := range req.Params {
				cp[k] = v
			}
			capturedParams = append(capturedParams, cp)
			capturedURLs = append(capturedURLs, req.URL)
			mu.Unlock()

			md := contract.NewMediaData()
			md.Title = "bili_format_test"
			md.URL = "https://cn-sh-fx-01.bilivideo.com/test.mp4"
			md.Extra["format"] = req.Param("format", "")
			md.Extra["stream_mode"] = req.Param("stream_mode", "")
			return registry.NewMediaResult(md), nil
		},
	})

	srv, err := New(Dependencies{
		Config:   Config{RateLimitRPS: 0},
		Registry: reg,
		Logger:   newSilentLogger(),
	})
	if err != nil {
		t.Fatalf("server.New failed: %v", err)
	}
	h := srv.Handler()

	// 1. GET /api/v1/parse with unencoded `&` inner URL params followed by `&format=mp4&stream_mode=dash`
	//    must isolate outer params via knownOuterParamKeys without leaking them into req.URL.
	getTarget := "/api/v1/parse?url=https://www.bilibili.com/video/BV1xx411c7mD?from=share&foo=bar&format=mp4&stream_mode=dash"
	getEnv := doJSONRequest(t, h, http.MethodGet, getTarget, nil)
	if getEnv.Code != contract.CodeOK {
		t.Fatalf("GET /api/v1/parse failed: %+v", getEnv)
	}
	if !strings.Contains(string(getEnv.Data), `"format":"mp4"`) || !strings.Contains(string(getEnv.Data), `"stream_mode":"dash"`) {
		t.Fatalf("GET /api/v1/parse did not forward format/stream_mode: %s", string(getEnv.Data))
	}
	mu.Lock()
	if len(capturedURLs) != 1 || capturedURLs[0] != "https://www.bilibili.com/video/BV1xx411c7mD?from=share&foo=bar" {
		t.Errorf("unencoded URL recovery polluted by format/stream_mode: got %v", capturedURLs)
	}
	mu.Unlock()

	// 2. POST /api/v1/parse/bilibili JSON forwards format & stream_mode
	postEnv := doJSONRequest(t, h, http.MethodPost, "/api/v1/parse/bilibili",
		[]byte(`{"url":"https://www.bilibili.com/video/BV1xx411c7mD","format":"dash","stream_mode":"mp4"}`))
	if postEnv.Code != contract.CodeOK || !strings.Contains(string(postEnv.Data), `"format":"dash"`) || !strings.Contains(string(postEnv.Data), `"stream_mode":"mp4"`) {
		t.Fatalf("POST /api/v1/parse/bilibili did not forward format/stream_mode: %s", string(postEnv.Data))
	}

	// 3. POST /api/v1/parse/batch forwards format & stream_mode to every sub-request
	batchEnv := doJSONRequest(t, h, http.MethodPost, "/api/v1/parse/batch",
		[]byte(`{"urls":["https://www.bilibili.com/video/BV1xx411c7mD","https://www.bilibili.com/video/BV1mqyAzSEcp"],"format":"mp4","stream_mode":"dash"}`))
	if batchEnv.Code != contract.CodeOK {
		t.Fatalf("POST /api/v1/parse/batch failed: %+v", batchEnv)
	}
	var batchResp struct {
		Total     int `json:"total"`
		Succeeded int `json:"succeeded"`
		Items     []struct {
			Code int `json:"code"`
			Data struct {
				Extra map[string]any `json:"extra"`
			} `json:"data"`
		} `json:"items"`
	}
	if err := json.Unmarshal(batchEnv.Data, &batchResp); err != nil {
		t.Fatalf("unmarshal batch response: %v", err)
	}
	if batchResp.Total != 2 || batchResp.Succeeded != 2 {
		t.Fatalf("unexpected batch counts: %+v", batchResp)
	}
	for i, item := range batchResp.Items {
		if item.Data.Extra["format"] != "mp4" || item.Data.Extra["stream_mode"] != "dash" {
			t.Errorf("batch item[%d] missing forwarded format/stream_mode: %+v", i, item.Data.Extra)
		}
	}
}

func TestBilibiliDownloadAutoWiringRateLimitAndEmptyBodyResume(t *testing.T) {
	// 1. Auto-wiring via Config.BilibiliDownloadDir + Server.Close() lifecycle
	dlDir := t.TempDir()
	srv, err := New(Dependencies{
		Config: Config{
			RateLimitRPS:        30,
			RateLimitBurst:      60,
			BilibiliDownloadDir: dlDir,
			FFmpegPath:          filepath.Join(dlDir, "nonexistent-ffmpeg-bin"),
		},
		Registry: NewDefaultRegistry(nil),
		Logger:   newSilentLogger(),
	})
	if err != nil {
		t.Fatalf("server.New with BilibiliDownloadDir failed: %v", err)
	}
	if srv.BilibiliDownloadManager() == nil {
		t.Fatal("expected Server to auto-wire BilibiliDownloadManager when BilibiliDownloadDir is set")
	}

	h := srv.Handler()
	// Dedicated per-IP create limiter allows burst=10, then trips 429 on 11th request.
	const ip = "198.51.100.88:9000"
	for i := 1; i <= downloadCreateRateLimitBurst; i++ {
		req := httptest.NewRequest(http.MethodPost, "/api/v1/bilibili/downloads", strings.NewReader(`{}`))
		req.RemoteAddr = ip
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if !strings.Contains(rec.Body.String(), `"code":400`) {
			t.Fatalf("create #%d expected validation code:400, got %s", i, rec.Body.String())
		}
	}
	req11 := httptest.NewRequest(http.MethodPost, "/api/v1/bilibili/downloads", strings.NewReader(`{}`))
	req11.RemoteAddr = ip
	req11.Header.Set("Content-Type", "application/json")
	rec11 := httptest.NewRecorder()
	h.ServeHTTP(rec11, req11)
	if !strings.Contains(rec11.Body.String(), `"code":429`) || !strings.Contains(rec11.Body.String(), `"data":[]`) {
		t.Fatalf("create #11 expected code:429 data:[], got %s", rec11.Body.String())
	}

	// Empty-body resume on nonexistent task cleanly returns 404 (not JSON decode 400)
	resReq := httptest.NewRequest(http.MethodPost, "/api/v1/bilibili/downloads/no-such-task/resume", nil)
	resReq.RemoteAddr = "198.51.100.89:9000"
	resRec := httptest.NewRecorder()
	h.ServeHTTP(resRec, resReq)
	if !strings.Contains(resRec.Body.String(), `"code":404`) || !strings.Contains(resRec.Body.String(), `"data":[]`) {
		t.Fatalf("empty-body resume expected code:404 data:[], got %s", resRec.Body.String())
	}

	// Close is idempotent and persists state cleanly.
	if err := srv.Close(); err != nil {
		t.Fatalf("first srv.Close() returned error: %v", err)
	}
	if err := srv.Close(); err != nil {
		t.Fatalf("second srv.Close() returned error: %v", err)
	}
}

func TestBilibiliDownloadDisabledModeAndBodySizeCaps(t *testing.T) {
	// 1. Disabled mode (BilibiliDownloadDir == "" -> dm == nil) across all 6 download endpoints.
	disabledSrv, err := New(Dependencies{
		Config: Config{
			RateLimitRPS:        0,
			BilibiliDownloadDir: "",
		},
		Registry: NewDefaultRegistry(nil),
		Logger:   newSilentLogger(),
	})
	if err != nil {
		t.Fatalf("server.New disabled downloads failed: %v", err)
	}
	defer func() { _ = disabledSrv.Close() }()
	if disabledSrv.BilibiliDownloadManager() != nil {
		t.Fatal("expected nil BilibiliDownloadManager when BilibiliDownloadDir is empty")
	}
	dh := disabledSrv.Handler()

	// GET /config returns 200 with enabled:false, mux_mode:""
	cfgEnv := doJSONRequest(t, dh, http.MethodGet, "/api/v1/bilibili/downloads/config", nil)
	if cfgEnv.Code != contract.CodeOK {
		t.Fatalf("disabled GET /config code = %d, want 200", cfgEnv.Code)
	}
	var cfgInfo bilibili.DownloadConfigInfo
	if err := json.Unmarshal(cfgEnv.Data, &cfgInfo); err != nil {
		t.Fatalf("unmarshal disabled config: %v", err)
	}
	if cfgInfo.Enabled || cfgInfo.MuxMode != "" {
		t.Fatalf("expected enabled=false mux_mode=\"\", got %+v", cfgInfo)
	}

	// JSON endpoints return HTTP 200 + code:500 + data:[]
	for _, tc := range []struct {
		method string
		path   string
		body   []byte
	}{
		{http.MethodGet, "/api/v1/bilibili/downloads", nil},
		{http.MethodPost, "/api/v1/bilibili/downloads", []byte(`{"url":"BV1xx411c7mD"}`)},
		{http.MethodGet, "/api/v1/bilibili/downloads/bili_dl_1", nil},
		{http.MethodDelete, "/api/v1/bilibili/downloads/bili_dl_1", nil},
		{http.MethodPost, "/api/v1/bilibili/downloads/bili_dl_1/pause", nil},
		{http.MethodPost, "/api/v1/bilibili/downloads/bili_dl_1/resume", nil},
	} {
		env := doJSONRequest(t, dh, tc.method, tc.path, tc.body)
		if env.Code != contract.CodeInternalError || strings.TrimSpace(string(env.Data)) != "[]" {
			t.Fatalf("disabled %s %s expected code=500 data=[], got code=%d data=%s", tc.method, tc.path, env.Code, string(env.Data))
		}
	}

	// Binary /file endpoint returns HTTP 500 + ErrorResponse JSON on GET, and HTTP 500 + 0-byte body on HEAD.
	fileGetRec := httptest.NewRecorder()
	dh.ServeHTTP(fileGetRec, httptest.NewRequest(http.MethodGet, "/api/v1/bilibili/downloads/bili_dl_1/file", nil))
	if fileGetRec.Code != http.StatusInternalServerError || !strings.Contains(fileGetRec.Body.String(), `"code":500`) || !strings.Contains(fileGetRec.Body.String(), `"data":[]`) {
		t.Fatalf("disabled GET /file expected HTTP 500 + code:500 data:[], got %d %s", fileGetRec.Code, fileGetRec.Body.String())
	}
	fileHeadRec := httptest.NewRecorder()
	dh.ServeHTTP(fileHeadRec, httptest.NewRequest(http.MethodHead, "/api/v1/bilibili/downloads/bili_dl_1/file", nil))
	if fileHeadRec.Code != http.StatusInternalServerError || fileHeadRec.Body.Len() != 0 {
		t.Fatalf("disabled HEAD /file expected HTTP 500 & 0-byte body, got %d len=%d", fileHeadRec.Code, fileHeadRec.Body.Len())
	}

	// 2. Oversized POST /downloads and POST /resume bodies enforced via MaxParseBodyBytes.
	dlDir := t.TempDir()
	cappedSrv, err := New(Dependencies{
		Config: Config{
			RateLimitRPS:        0,
			MaxParseBodyBytes:   256,
			BilibiliDownloadDir: dlDir,
			FFmpegPath:          filepath.Join(dlDir, "no-ffmpeg"),
		},
		Registry: NewDefaultRegistry(nil),
		Logger:   newSilentLogger(),
	})
	if err != nil {
		t.Fatalf("server.New cappedSrv failed: %v", err)
	}
	defer func() { _ = cappedSrv.Close() }()
	ch := cappedSrv.Handler()

	bigPayload := []byte(`{"url":"https://www.bilibili.com/video/BV1xx411c7mD","cookie":"` + strings.Repeat("x", 512) + `"}`)
	for _, ep := range []string{
		"/api/v1/bilibili/downloads",
		"/api/v1/bilibili/downloads/bili_dl_oversize/resume",
	} {
		env := doJSONRequest(t, ch, http.MethodPost, ep, bigPayload)
		if env.Code != contract.CodeBadRequest || !strings.Contains(env.Msg, "MAX_PARSE_BODY_BYTES") || strings.TrimSpace(string(env.Data)) != "[]" {
			t.Fatalf("oversized POST %s expected code=400 MAX_PARSE_BODY_BYTES hint data:[], got %+v", ep, env)
		}
	}
}

func TestUnencodedOuterParamRecoveryPaginationAndBilibiliParams(t *testing.T) {
	cases := []struct {
		name       string
		rawQuery   string
		wantURL    string
		wantParams map[string]string
	}{
		{
			name:     "bilibili_favlist_unencoded_with_pn_ps_and_codec_pref",
			rawQuery: "url=https://space.bilibili.com/9001/favlist?fid=123456&ftype=create&pn=2&ps=20&codec_pref=h265",
			wantURL:  "https://space.bilibili.com/9001/favlist?fid=123456&ftype=create",
			wantParams: map[string]string{
				"pn":         "2",
				"ps":         "20",
				"codec_pref": "h265",
			},
		},
		{
			name:     "douyinhome_unencoded_with_max_cursor_and_cursor",
			rawQuery: "url=https://www.douyin.com/user/MS4wLjABAAAA123?from_tab_name=main&is_search=0&max_cursor=1735660800000&count=18",
			wantURL:  "https://www.douyin.com/user/MS4wLjABAAAA123?from_tab_name=main&is_search=0",
			wantParams: map[string]string{
				"max_cursor": "1735660800000",
				"count":      "18",
			},
		},
		{
			name:     "bilibili_collection_unencoded_with_page_size_and_content_type",
			rawQuery: "url=https://www.bilibili.com/cheese/play/ss999?query_from=0&search_id=abc&page_size=15&content_type=cheese&ep_id=888",
			wantURL:  "https://www.bilibili.com/cheese/play/ss999?query_from=0&search_id=abc",
			wantParams: map[string]string{
				"page_size":    "15",
				"content_type": "cheese",
				"ep_id":        "888",
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, "/api/v1/parse", nil)
			req.URL.RawQuery = tc.rawQuery
			parsed, err := decodeParseRequest(req)
			if err != nil {
				t.Fatalf("decodeParseRequest(%q) failed: %v", tc.rawQuery, err)
			}
			if parsed.URL != tc.wantURL {
				t.Fatalf("parsed.URL = %q, want %q", parsed.URL, tc.wantURL)
			}
			for k, wantV := range tc.wantParams {
				if gotV := parsed.Param(k, ""); gotV != wantV {
					t.Errorf("parsed.Param(%q) = %q, want %q", k, gotV, wantV)
				}
			}
		})
	}
}
