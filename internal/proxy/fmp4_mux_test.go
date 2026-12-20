package proxy

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/ZyphrZero/omniclip/internal/ssrf"
)

func makeTestBox(boxType string, payload []byte) []byte {
	out := make([]byte, 8+len(payload))
	binary.BigEndian.PutUint32(out[0:4], uint32(len(out)))
	copy(out[4:8], boxType)
	copy(out[8:], payload)
	return out
}

func makeTestFullBox(boxType string, version byte, flags uint32, body []byte) []byte {
	p := make([]byte, 4+len(body))
	p[0] = version
	p[1] = byte(flags >> 16)
	p[2] = byte(flags >> 8)
	p[3] = byte(flags)
	copy(p[4:], body)
	return makeTestBox(boxType, p)
}

func buildSyntheticFMP4(trackID, timescale uint32, fragments []struct {
	decodeTime uint32
	payload    []byte
}) []byte {
	ftyp := makeTestBox("ftyp", append([]byte("iso5\x00\x00\x02\x00"), []byte("iso5mp41")...))

	mvhdBody := make([]byte, 96)
	binary.BigEndian.PutUint32(mvhdBody[8:12], 1000)
	binary.BigEndian.PutUint32(mvhdBody[12:16], 10000)
	binary.BigEndian.PutUint32(mvhdBody[92:96], trackID+1)
	mvhd := makeTestFullBox("mvhd", 0, 0, mvhdBody)

	tkhdBody := make([]byte, 80)
	binary.BigEndian.PutUint32(tkhdBody[8:12], trackID)
	tkhd := makeTestFullBox("tkhd", 0, 3, tkhdBody)

	mdhdBody := make([]byte, 20)
	binary.BigEndian.PutUint32(mdhdBody[8:12], timescale)
	mdhd := makeTestFullBox("mdhd", 0, 0, mdhdBody)
	mdia := wrapContainerBox("mdia", mdhd)
	trak := wrapContainerBox("trak", tkhd, mdia)

	trexBody := make([]byte, 20)
	binary.BigEndian.PutUint32(trexBody[0:4], trackID)
	binary.BigEndian.PutUint32(trexBody[4:8], 1)
	trex := makeTestFullBox("trex", 0, 0, trexBody)
	mvex := wrapContainerBox("mvex", trex)

	moov := wrapContainerBox("moov", mvhd, trak, mvex)
	sidx := makeTestBox("sidx", make([]byte, 24))

	var out bytes.Buffer
	out.Write(ftyp)
	out.Write(moov)
	out.Write(sidx)

	for i, frag := range fragments {
		mfhdBody := make([]byte, 4)
		binary.BigEndian.PutUint32(mfhdBody[0:4], uint32(i+1))
		mfhd := makeTestFullBox("mfhd", 0, 0, mfhdBody)

		tfhdBody := make([]byte, 4)
		binary.BigEndian.PutUint32(tfhdBody[0:4], trackID)
		tfhd := makeTestFullBox("tfhd", 0, 0x020000, tfhdBody) // default-base-is-moof

		tfdtBody := make([]byte, 4)
		binary.BigEndian.PutUint32(tfdtBody[0:4], frag.decodeTime)
		tfdt := makeTestFullBox("tfdt", 0, 0, tfdtBody)

		trunBody := make([]byte, 8)
		binary.BigEndian.PutUint32(trunBody[0:4], 1)
		binary.BigEndian.PutUint32(trunBody[4:8], 128) // sample data_offset relative to moof
		trun := makeTestFullBox("trun", 0, 0x000001, trunBody)

		traf := wrapContainerBox("traf", tfhd, tfdt, trun)
		moof := wrapContainerBox("moof", mfhd, traf)
		mdat := makeTestBox("mdat", frag.payload)
		out.Write(moof)
		out.Write(mdat)
	}
	return out.Bytes()
}

type hostRewriteRT struct {
	target *url.URL
	base   http.RoundTripper
}

func (rt *hostRewriteRT) RoundTrip(req *http.Request) (*http.Response, error) {
	clone := req.Clone(req.Context())
	clone.Header.Set("X-Original-Host", req.URL.Host)
	clone.URL.Scheme = rt.target.Scheme
	clone.URL.Host = rt.target.Host
	return rt.base.RoundTrip(clone)
}

func TestProxyFMP4MuxLosslessInterleavingAndSecurity(t *testing.T) {
	videoM4S := buildSyntheticFMP4(1, 1000, []struct {
		decodeTime uint32
		payload    []byte
	}{
		{decodeTime: 0, payload: []byte("VIDEO_FRAG_0")},
		{decodeTime: 2000, payload: []byte("VIDEO_FRAG_2S")},
	})
	audioM4S := buildSyntheticFMP4(1, 48000, []struct {
		decodeTime uint32
		payload    []byte
	}{
		{decodeTime: 48000, payload: []byte("AUDIO_FRAG_1S")},
		{decodeTime: 144000, payload: []byte("AUDIO_FRAG_3S")},
	})

	var upstreamHits atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		if r.Header.Get("Referer") != "https://www.bilibili.com/" {
			t.Errorf("missing Bilibili Referer on %s: %q", r.URL.Path, r.Header.Get("Referer"))
		}
		switch r.URL.Path {
		case "/video.m4s":
			w.Header().Set("Content-Type", "application/octet-stream")
			_, _ = w.Write(videoM4S)
		case "/audio.m4s":
			w.Header().Set("Content-Type", "application/octet-stream")
			if r.Header.Get("Range") == "bytes=100-" && len(audioM4S) > 100 {
				w.Header().Set("Content-Range", fmt.Sprintf("bytes 100-%d/%d", len(audioM4S)-1, len(audioM4S)))
				w.WriteHeader(http.StatusPartialContent)
				_, _ = w.Write(audioM4S[100:])
				return
			}
			_, _ = w.Write(audioM4S)
		case "/bad_audio.m4s":
			w.Header().Set("Content-Type", "application/octet-stream")
			_, _ = w.Write([]byte("not-a-valid-mp4-stream"))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer upstream.Close()

	targetURL, _ := url.Parse(upstream.URL)
	h := NewHandler(Config{
		Guard: ssrf.NewGuard(ssrf.Config{}),
		Transport: &hostRewriteRT{
			target: targetURL,
			base:   upstream.Client().Transport,
		},
	})

	b64 := func(raw string) string {
		return base64.RawURLEncoding.EncodeToString([]byte(raw))
	}

	// 1. Streaming dual-track fMP4 mux download produces valid 2-track MP4 interleaved by timestamp.
	q := url.Values{}
	q.Set("proxyurl", b64("https://upos-sz-mirrorhw.bilivideo.com/video.m4s"))
	q.Set("audioproxyurl", b64("https://upos-sz-mirrorhw.bilivideo.com/audio.m4s"))
	q.Set("type", "bilibili")
	q.Set("dl", "1")

	req := httptest.NewRequest(http.MethodGet, "/api/v1/proxy?"+q.Encode(), nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("mux GET status = %d, want 200 (body=%s)", rec.Code, rec.Body.String())
	}
	if ct := rec.Header().Get("Content-Type"); ct != "video/mp4" {
		t.Fatalf("Content-Type = %q, want video/mp4", ct)
	}
	if xp := rec.Header().Get("X-Proxy"); xp != "bilibili-video-mux-proxy" {
		t.Fatalf("X-Proxy = %q, want bilibili-video-mux-proxy", xp)
	}
	if cd := rec.Header().Get("Content-Disposition"); !strings.Contains(cd, `attachment; filename="bilibili_video_`) || !strings.HasSuffix(cd, `.mp4"`) {
		t.Fatalf("unexpected Content-Disposition: %q", cd)
	}

	// Verify merged MP4 box tree: ftyp -> moov (2 traks id 1 & 2, 2 trexs id 1 & 2, next_track_ID=3) -> 4 time-ordered moof+mdat pairs.
	outBytes := rec.Body.Bytes()
	r := bytes.NewReader(outBytes)
	var (
		gotFTYP      bool
		gotMoov      bool
		gotSeqs      []uint32
		gotTrackIDs  []uint32
		gotMdatTexts []string
	)
	for {
		hdr, err := readFMP4BoxHeader(r)
		if err != nil {
			break
		}
		box, err := readFMP4FullBox(r, hdr, maxFMP4MetaBoxBytes)
		if err != nil {
			t.Fatalf("read merged box %q failed: %v", hdr.boxType, err)
		}
		switch hdr.boxType {
		case "ftyp":
			gotFTYP = true
		case "moov":
			gotMoov = true
			kids, err := iterChildBoxes(box)
			if err != nil {
				t.Fatalf("iter merged moov: %v", err)
			}
			var trakIDs, trexIDs []uint32
			for _, ch := range kids {
				switch ch.boxType {
				case "mvhd":
					nextID := binary.BigEndian.Uint32(ch.raw[len(ch.raw)-4:])
					if nextID != 3 {
						t.Fatalf("mvhd next_track_ID = %d, want 3", nextID)
					}
				case "trak":
					tkKids, _ := iterChildBoxes(ch.raw)
					for _, tk := range tkKids {
						if tk.boxType == "tkhd" {
							p := tk.raw[tk.hdrLen:]
							trakIDs = append(trakIDs, binary.BigEndian.Uint32(p[12:16]))
						}
					}
				case "mvex":
					mvKids, _ := iterChildBoxes(ch.raw)
					for _, mk := range mvKids {
						if mk.boxType == "trex" {
							p := mk.raw[mk.hdrLen:]
							trexIDs = append(trexIDs, binary.BigEndian.Uint32(p[4:8]))
						}
					}
				}
			}
			if len(trakIDs) != 2 || trakIDs[0] != 1 || trakIDs[1] != 2 {
				t.Fatalf("merged moov trak IDs = %v, want [1 2]", trakIDs)
			}
			if len(trexIDs) != 2 || trexIDs[0] != 1 || trexIDs[1] != 2 {
				t.Fatalf("merged moov trex IDs = %v, want [1 2]", trexIDs)
			}
		case "moof":
			kids, _ := iterChildBoxes(box)
			for _, ch := range kids {
				switch ch.boxType {
				case "mfhd":
					gotSeqs = append(gotSeqs, binary.BigEndian.Uint32(ch.raw[ch.hdrLen+4:ch.hdrLen+8]))
				case "traf":
					tkKids, _ := iterChildBoxes(ch.raw)
					for _, tk := range tkKids {
						if tk.boxType == "tfhd" {
							gotTrackIDs = append(gotTrackIDs, binary.BigEndian.Uint32(tk.raw[tk.hdrLen+4:tk.hdrLen+8]))
						}
					}
				}
			}
		case "mdat":
			gotMdatTexts = append(gotMdatTexts, string(box[hdr.headerLen:]))
		}
	}
	if !gotFTYP || !gotMoov {
		t.Fatalf("merged MP4 missing ftyp(%v) or moov(%v)", gotFTYP, gotMoov)
	}
	wantSeqs := []uint32{1, 2, 3, 4}
	wantTracks := []uint32{1, 2, 1, 2} // 0s video -> 1s audio -> 2s video -> 3s audio
	wantMdats := []string{"VIDEO_FRAG_0", "AUDIO_FRAG_1S", "VIDEO_FRAG_2S", "AUDIO_FRAG_3S"}
	for i := range wantSeqs {
		if len(gotSeqs) != 4 || gotSeqs[i] != wantSeqs[i] || gotTrackIDs[i] != wantTracks[i] || gotMdatTexts[i] != wantMdats[i] {
			t.Fatalf("interleaved fragment mismatch:\n seqs=%v tracks=%v mdats=%v", gotSeqs, gotTrackIDs, gotMdatTexts)
		}
	}

	// 2. SSRF guard blocks loopback audio_url with HTTP 400 and 0 upstream requests.
	hitsBeforeSSRF := upstreamHits.Load()
	ssrfQ := url.Values{}
	ssrfQ.Set("proxyurl", b64("https://upos-sz-mirrorhw.bilivideo.com/video.m4s"))
	ssrfQ.Set("audioproxyurl", b64("http://127.0.0.1/secret"))
	ssrfRec := httptest.NewRecorder()
	h.ServeHTTP(ssrfRec, httptest.NewRequest(http.MethodGet, "/api/v1/proxy?"+ssrfQ.Encode(), nil))
	if ssrfRec.Code != http.StatusBadRequest || upstreamHits.Load() != hitsBeforeSSRF {
		t.Fatalf("expected HTTP 400 and 0 upstream hits for loopback audio URL, got %d hits=%d", ssrfRec.Code, upstreamHits.Load()-hitsBeforeSSRF)
	}

	// 3. Invalid fMP4 audio returns HTTP 502 JSON without leaking Content-Disposition attachment header.
	badQ := url.Values{}
	badQ.Set("proxyurl", b64("https://upos-sz-mirrorhw.bilivideo.com/video.m4s"))
	badQ.Set("audioproxyurl", b64("https://upos-sz-mirrorhw.bilivideo.com/bad_audio.m4s"))
	badQ.Set("type", "bilibili")
	badQ.Set("dl", "1")
	badRec := httptest.NewRecorder()
	h.ServeHTTP(badRec, httptest.NewRequest(http.MethodGet, "/api/v1/proxy?"+badQ.Encode(), nil))
	if badRec.Code != http.StatusBadGateway || badRec.Header().Get("Content-Disposition") != "" || !strings.Contains(badRec.Body.String(), `"data":[]`) {
		t.Fatalf("unexpected error response on invalid fMP4: status=%d cd=%q body=%s", badRec.Code, badRec.Header().Get("Content-Disposition"), badRec.Body.String())
	}

	// 4. Single-stream audio proxy on fMP4 iso5 returns audio/mp4 when mediatype=audio (including HEAD and mid-stream Range 206).
	audQ := url.Values{}
	audQ.Set("proxyurl", b64("https://upos-sz-mirrorhw.bilivideo.com/audio.m4s"))
	audQ.Set("type", "bilibili")
	audQ.Set("mediatype", "audio")
	audRec := httptest.NewRecorder()
	h.ServeHTTP(audRec, httptest.NewRequest(http.MethodGet, "/api/v1/proxy?"+audQ.Encode(), nil))
	if audRec.Code != http.StatusOK || audRec.Header().Get("Content-Type") != "audio/mp4" {
		t.Fatalf("expected 200 audio/mp4 for DASH audio stream, got %d %q", audRec.Code, audRec.Header().Get("Content-Type"))
	}

	headRec := httptest.NewRecorder()
	h.ServeHTTP(headRec, httptest.NewRequest(http.MethodHead, "/api/v1/proxy?"+audQ.Encode(), nil))
	if headRec.Code != http.StatusOK || headRec.Header().Get("Content-Type") != "audio/mp4" {
		t.Fatalf("expected HEAD 200 audio/mp4 for .m4s audio, got %d %q", headRec.Code, headRec.Header().Get("Content-Type"))
	}

	rangeReq := httptest.NewRequest(http.MethodGet, "/api/v1/proxy?"+audQ.Encode(), nil)
	rangeReq.Header.Set("Range", "bytes=100-")
	rangeRec := httptest.NewRecorder()
	h.ServeHTTP(rangeRec, rangeReq)
	if rangeRec.Code != http.StatusPartialContent || rangeRec.Header().Get("Content-Type") != "audio/mp4" {
		t.Fatalf("expected 206 audio/mp4 on mid-stream .m4s range seek, got %d %q", rangeRec.Code, rangeRec.Header().Get("Content-Type"))
	}
}
