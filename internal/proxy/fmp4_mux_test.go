package proxy

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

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

func buildSyntheticFMP4WithCodec(trackID, timescale uint32, codecFourCC string, tfhdFlags uint32, fragments []struct {
	decodeTime uint64
	payload    []byte
}) []byte {
	ftyp := makeTestBox("ftyp", append([]byte("iso5\x00\x00\x02\x00"), []byte("iso5dashmp41")...))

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

	var mdia []byte
	if codecFourCC != "" {
		sampleEntry := makeTestBox(codecFourCC, make([]byte, 16))
		stsdBody := make([]byte, 4+len(sampleEntry))
		binary.BigEndian.PutUint32(stsdBody[0:4], 1)
		copy(stsdBody[4:], sampleEntry)
		stsd := makeTestFullBox("stsd", 0, 0, stsdBody)
		stbl := wrapContainerBox("stbl", stsd)
		minf := wrapContainerBox("minf", stbl)
		mdia = wrapContainerBox("mdia", mdhd, minf)
	} else {
		mdia = wrapContainerBox("mdia", mdhd)
	}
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
		tfhd := makeTestFullBox("tfhd", 0, tfhdFlags, tfhdBody)

		tfdtBody := make([]byte, 8)
		binary.BigEndian.PutUint64(tfdtBody[0:8], frag.decodeTime)
		tfdt := makeTestFullBox("tfdt", 1, 0, tfdtBody)

		trunBody := make([]byte, 8)
		binary.BigEndian.PutUint32(trunBody[0:4], 1)
		binary.BigEndian.PutUint32(trunBody[4:8], 128)
		trun := makeTestFullBox("trun", 0, 0x000001, trunBody)

		traf := wrapContainerBox("traf", tfhd, tfdt, trun)
		moof := wrapContainerBox("moof", mfhd, traf)
		mdat := makeTestBox("mdat", frag.payload)
		out.Write(moof)
		out.Write(mdat)
	}
	return out.Bytes()
}

func TestMuxFMP4CodecsErrorsAndTruncation(t *testing.T) {
	audioAAC := buildSyntheticFMP4WithCodec(1, 48000, "mp4a", 0x020000, []struct {
		decodeTime uint64
		payload    []byte
	}{
		{decodeTime: 0, payload: []byte("AAC_0")},
		{decodeTime: 96000, payload: []byte("AAC_2S")},
	})

	// 1. Standard Bilibili DASH video codecs (H.264 avc1, H.265 hev1/hvc1, AV1 av01) + AAC mp4a mux cleanly.
	for _, codec := range []string{"avc1", "hev1", "hvc1", "av01"} {
		t.Run("codec_"+codec, func(t *testing.T) {
			vid := buildSyntheticFMP4WithCodec(1, 90000, codec, 0x020000, []struct {
				decodeTime uint64
				payload    []byte
			}{
				{decodeTime: 90000, payload: []byte(codec + "_1S")},
				{decodeTime: 270000, payload: []byte(codec + "_3S")},
			})
			var out bytes.Buffer
			if err := MuxFMP4(context.Background(), bytes.NewReader(vid), bytes.NewReader(audioAAC), &out); err != nil {
				t.Fatalf("MuxFMP4(%s+mp4a) failed: %v", codec, err)
			}
			// Verify 4 interleaved fragments: AAC_0 (0s) -> vid (1s) -> AAC_2S (2s) -> vid (3s).
			r := bytes.NewReader(out.Bytes())
			var mdats []string
			for {
				hdr, err := readFMP4BoxHeader(r)
				if err != nil {
					break
				}
				box, err := readFMP4FullBox(r, hdr, maxFMP4MetaBoxBytes)
				if err != nil {
					t.Fatalf("read merged box %q: %v", hdr.boxType, err)
				}
				if hdr.boxType == "mdat" {
					mdats = append(mdats, string(box[hdr.headerLen:]))
				}
			}
			want := []string{"AAC_0", codec + "_1S", "AAC_2S", codec + "_3S"}
			if strings.Join(mdats, ",") != strings.Join(want, ",") {
				t.Fatalf("merged mdats = %v, want %v", mdats, want)
			}
		})
	}

	validVid := buildSyntheticFMP4WithCodec(1, 1000, "avc1", 0x020000, []struct {
		decodeTime uint64
		payload    []byte
	}{
		{decodeTime: 0, payload: []byte("V0")},
		{decodeTime: 2000, payload: []byte("V2")},
	})

	// 2. Incompatible raw containers / non-fragmented MP4 / DRM / absolute tfhd return ErrUnsupportedFMP4Codec.
	nonFragMP4 := func() []byte {
		var b bytes.Buffer
		b.Write(makeTestBox("ftyp", []byte("isom\x00\x00\x02\x00isommp41")))
		mvhd := makeTestFullBox("mvhd", 0, 0, make([]byte, 96))
		tkhd := makeTestFullBox("tkhd", 0, 3, make([]byte, 80))
		mdhd := makeTestFullBox("mdhd", 0, 0, make([]byte, 20))
		trak := wrapContainerBox("trak", tkhd, wrapContainerBox("mdia", mdhd))
		b.Write(wrapContainerBox("moov", mvhd, trak))
		b.Write(makeTestBox("mdat", []byte("PROGRESSIVE_MP4_DATA")))
		return b.Bytes()
	}()
	moovOnly := func() []byte {
		var b bytes.Buffer
		b.Write(makeTestBox("ftyp", []byte("iso5\x00\x00\x02\x00iso5mp41")))
		mvhd := makeTestFullBox("mvhd", 0, 0, make([]byte, 96))
		tkhd := makeTestFullBox("tkhd", 0, 3, make([]byte, 80))
		mdhd := makeTestFullBox("mdhd", 0, 0, make([]byte, 20))
		trak := wrapContainerBox("trak", tkhd, wrapContainerBox("mdia", mdhd))
		b.Write(wrapContainerBox("moov", mvhd, trak))
		return b.Bytes()
	}()
	drmAudio := buildSyntheticFMP4WithCodec(1, 48000, "enca", 0x020000, []struct {
		decodeTime uint64
		payload    []byte
	}{{decodeTime: 0, payload: []byte("DRM")}})
	absOffsetAudio := buildSyntheticFMP4WithCodec(1, 48000, "mp4a", 0x000001, []struct {
		decodeTime uint64
		payload    []byte
	}{{decodeTime: 0, payload: []byte("ABS")}})

	unsupportedCases := []struct {
		name  string
		audio []byte
	}{
		{"raw_flac", append([]byte("fLaC\x00\x00\x00\x22"), make([]byte, 32)...)},
		{"raw_ec3_dolby", append([]byte{0x0B, 0x77, 0x00, 0x00, 0x10, 0x20, 0x30, 0x40}, make([]byte, 32)...)},
		{"raw_flv", append([]byte("FLV\x01\x05\x00\x00\x00\x09"), make([]byte, 16)...)},
		{"non_fragmented_mp4", nonFragMP4},
		{"moov_without_moof", moovOnly},
		{"drm_encrypted_enca", drmAudio},
		{"tfhd_absolute_base_data_offset", absOffsetAudio},
	}
	for _, tc := range unsupportedCases {
		t.Run("unsupported_"+tc.name, func(t *testing.T) {
			var out bytes.Buffer
			err := MuxFMP4(context.Background(), bytes.NewReader(validVid), bytes.NewReader(tc.audio), &out)
			if !errors.Is(err, ErrUnsupportedFMP4Codec) {
				t.Fatalf("MuxFMP4(%s) err = %v, want ErrUnsupportedFMP4Codec", tc.name, err)
			}
		})
	}

	// 3. Truncated mdat, truncated trailing skipped box, and moof without mdat return ErrInvalidFMP4 + ErrUnexpectedEOF.
	t.Run("truncated_mdat_detected", func(t *testing.T) {
		truncated := validVid[:len(validVid)-1]
		var out bytes.Buffer
		err := MuxFMP4(context.Background(), bytes.NewReader(truncated), bytes.NewReader(audioAAC), &out)
		if !errors.Is(err, ErrInvalidFMP4) || !errors.Is(err, io.ErrUnexpectedEOF) {
			t.Fatalf("truncated mdat err = %v, want ErrInvalidFMP4 + io.ErrUnexpectedEOF", err)
		}
	})

	t.Run("truncated_trailing_box_detected", func(t *testing.T) {
		trailingFree := makeTestBox("free", make([]byte, 32))
		withTruncatedTail := append(append([]byte(nil), validVid...), trailingFree[:len(trailingFree)-8]...)
		var out bytes.Buffer
		err := MuxFMP4(context.Background(), bytes.NewReader(withTruncatedTail), bytes.NewReader(audioAAC), &out)
		if !errors.Is(err, ErrInvalidFMP4) || !errors.Is(err, io.ErrUnexpectedEOF) {
			t.Fatalf("truncated trailing box err = %v, want ErrInvalidFMP4 + io.ErrUnexpectedEOF", err)
		}
	})

	t.Run("moof_without_mdat_detected", func(t *testing.T) {
		// Strip the final mdat box (8-byte header + 2-byte "V2" payload = 10 bytes) leaving dangling moof.
		danglingMoof := validVid[:len(validVid)-10]
		var out bytes.Buffer
		err := MuxFMP4(context.Background(), bytes.NewReader(danglingMoof), bytes.NewReader(audioAAC), &out)
		if !errors.Is(err, ErrInvalidFMP4) || !errors.Is(err, io.ErrUnexpectedEOF) {
			t.Fatalf("dangling moof err = %v, want ErrInvalidFMP4 + io.ErrUnexpectedEOF", err)
		}
	})
}

type cancelAfterNBytesReader struct {
	r      io.Reader
	limit  int
	readSo int
	cancel context.CancelFunc
}

func (c *cancelAfterNBytesReader) Read(p []byte) (int, error) {
	if c.readSo >= c.limit {
		c.cancel()
		return 0, context.Canceled
	}
	if len(p) > c.limit-c.readSo {
		p = p[:c.limit-c.readSo]
	}
	n, err := c.r.Read(p)
	c.readSo += n
	if c.readSo >= c.limit {
		c.cancel()
	}
	return n, err
}

func TestMuxFMP4FilesAtomicWriteAndCancelCleanup(t *testing.T) {
	dir := t.TempDir()
	vidBytes := buildSyntheticFMP4WithCodec(1, 1000, "avc1", 0x020000, []struct {
		decodeTime uint64
		payload    []byte
	}{
		{decodeTime: 0, payload: []byte("FILE_VIDEO_0")},
		{decodeTime: 2000, payload: []byte("FILE_VIDEO_2")},
	})
	audBytes := buildSyntheticFMP4WithCodec(1, 48000, "mp4a", 0x020000, []struct {
		decodeTime uint64
		payload    []byte
	}{
		{decodeTime: 48000, payload: []byte("FILE_AUDIO_1")},
		{decodeTime: 144000, payload: []byte("FILE_AUDIO_3")},
	})

	vidPath := filepath.Join(dir, "video.m4s")
	audPath := filepath.Join(dir, "audio.m4s")
	if err := os.WriteFile(vidPath, vidBytes, 0o600); err != nil {
		t.Fatalf("write video.m4s: %v", err)
	}
	if err := os.WriteFile(audPath, audBytes, 0o600); err != nil {
		t.Fatalf("write audio.m4s: %v", err)
	}

	// 1. Happy path writes valid merged MP4 atomically and leaves zero temp files.
	outDir := filepath.Join(dir, "out")
	outPath := filepath.Join(outDir, "merged.mp4")
	if err := MuxFMP4Files(context.Background(), vidPath, audPath, outPath); err != nil {
		t.Fatalf("MuxFMP4Files failed: %v", err)
	}
	merged, err := os.ReadFile(outPath)
	if err != nil {
		t.Fatalf("ReadFile(merged.mp4): %v", err)
	}
	if !bytes.Contains(merged, []byte("FILE_VIDEO_0")) || !bytes.Contains(merged, []byte("FILE_AUDIO_3")) {
		t.Fatalf("merged.mp4 missing expected payloads (len=%d)", len(merged))
	}
	entries, err := os.ReadDir(outDir)
	if err != nil {
		t.Fatalf("ReadDir: %v", err)
	}
	if len(entries) != 1 || entries[0].Name() != "merged.mp4" {
		t.Fatalf("expected only merged.mp4 in outDir, got %v", entries)
	}

	// 2. Canceled context leaves no output file and no temp files behind.
	cancelDir := filepath.Join(dir, "canceled")
	cancelOut := filepath.Join(cancelDir, "aborted.mp4")
	canceledCtx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := MuxFMP4Files(canceledCtx, vidPath, audPath, cancelOut); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled, got %v", err)
	}
	if _, err := os.Stat(cancelOut); !os.IsNotExist(err) {
		t.Fatalf("canceled output file should not exist, stat err=%v", err)
	}

	// 3. Invalid audio cleans up temp file and never creates outputPath.
	badAudPath := filepath.Join(dir, "bad.flac")
	if err := os.WriteFile(badAudPath, []byte("fLaC\x00\x00\x00\x22RAW_FLAC_DATA"), 0o600); err != nil {
		t.Fatalf("write bad.flac: %v", err)
	}
	errDir := filepath.Join(dir, "errored")
	errOut := filepath.Join(errDir, "failed.mp4")
	if err := MuxFMP4Files(context.Background(), vidPath, badAudPath, errOut); !errors.Is(err, ErrUnsupportedFMP4Codec) {
		t.Fatalf("expected ErrUnsupportedFMP4Codec, got %v", err)
	}
	if _, err := os.Stat(errOut); !os.IsNotExist(err) {
		t.Fatalf("failed output file should not exist, stat err=%v", err)
	}
	if leftover, err := os.ReadDir(errDir); err == nil && len(leftover) != 0 {
		t.Fatalf("leftover temp files after mux failure: %v", leftover)
	}

	// 4. Mid-stream cancellation in streaming MuxFMP4 aborts cleanly with context.Canceled.
	midCtx, midCancel := context.WithCancel(context.Background())
	defer midCancel()
	var midOut bytes.Buffer
	err = MuxFMP4(
		midCtx,
		&cancelAfterNBytesReader{r: bytes.NewReader(vidBytes), limit: len(vidBytes) - 4, cancel: midCancel},
		bytes.NewReader(audBytes),
		&midOut,
	)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("mid-stream cancel expected context.Canceled, got %v", err)
	}
}

func TestProxyFMP4MuxUnencodedQueryFilenameAndErrorLogging(t *testing.T) {
	videoM4S := buildSyntheticFMP4WithCodec(1, 1000, "avc1", 0x020000, []struct {
		decodeTime uint64
		payload    []byte
	}{
		{decodeTime: 0, payload: []byte("V_PART_0")},
		{decodeTime: 2000, payload: []byte("V_PART_2")},
	})
	audioM4S := buildSyntheticFMP4WithCodec(1, 48000, "mp4a", 0x020000, []struct {
		decodeTime uint64
		payload    []byte
	}{
		{decodeTime: 48000, payload: []byte("A_PART_1")},
		{decodeTime: 144000, payload: []byte("A_PART_3")},
	})

	var (
		gotVideoQ atomic.Value
		gotAudioQ atomic.Value
	)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v.m4s":
			gotVideoQ.Store(r.URL.RawQuery)
			w.Header().Set("Content-Type", "application/octet-stream")
			_, _ = w.Write(videoM4S)
		case "/a.m4s":
			gotAudioQ.Store(r.URL.RawQuery)
			w.Header().Set("Content-Type", "application/octet-stream")
			_, _ = w.Write(audioM4S)
		case "/v_truncated.m4s":
			w.Header().Set("Content-Type", "application/octet-stream")
			// Write valid init + first fragment + truncated second mdat.
			_, _ = w.Write(videoM4S[:len(videoM4S)-3])
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer upstream.Close()

	var logBuf bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelWarn}))
	targetURL, _ := url.Parse(upstream.URL)
	h := NewHandler(Config{
		Guard:  ssrf.NewGuard(ssrf.Config{}),
		Logger: logger,
		Transport: &hostRewriteRT{
			target: targetURL,
			base:   upstream.Client().Transport,
		},
	})

	// 1. Unencoded url=...&audio_url=...&filename=...&dl=1 parses cleanly with '+' preserved and RFC 5987 disposition.
	req := httptest.NewRequest(http.MethodGet, "/api/v1/proxy", nil)
	req.URL.RawQuery = "url=https://upos-sz-mirrorhw.bilivideo.cn/v.m4s?sig=v+1&oi=10&audio_url=https://upos-sz-mirrorhw.bilivideo.cn/a.m4s?sig=a+2&oi=20&filename=%E9%AB%98%E7%A0%81%E7%8E%87%E6%B5%8B%E8%AF%95_4K&dl=1"
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("unencoded mux status = %d, want 200 (body=%s)", rec.Code, rec.Body.String())
	}
	if vq, _ := gotVideoQ.Load().(string); vq != "sig=v+1&oi=10" {
		t.Fatalf("video upstream RawQuery = %q, want sig=v+1&oi=10", vq)
	}
	if aq, _ := gotAudioQ.Load().(string); aq != "sig=a+2&oi=20" {
		t.Fatalf("audio upstream RawQuery = %q, want sig=a+2&oi=20", aq)
	}
	cd := rec.Header().Get("Content-Disposition")
	if !strings.Contains(cd, `filename*=UTF-8''`) || !strings.HasSuffix(cd, `_4K.mp4`) {
		t.Fatalf("unexpected mux Content-Disposition: %q", cd)
	}

	// 2. Post-header truncation error logs via slog WITHOUT leaking secret query tokens or URLs.
	const secretToken = "SUPER_SECRET_BILI_SIGNATURE_999"
	logBuf.Reset()
	truncQ := url.Values{}
	truncQ.Set("url", "https://upos-sz-mirrorhw.bilivideo.com/v_truncated.m4s?token="+secretToken)
	truncQ.Set("audio_url", "https://upos-sz-mirrorhw.bilivideo.com/a.m4s?token="+secretToken)
	truncQ.Set("dl", "1")
	truncRec := httptest.NewRecorder()
	h.ServeHTTP(truncRec, httptest.NewRequest(http.MethodGet, "/api/v1/proxy?"+truncQ.Encode(), nil))
	if truncRec.Code != http.StatusOK {
		t.Fatalf("expected 200 headers before mid-stream truncation, got %d", truncRec.Code)
	}
	logged := logBuf.String()
	if !strings.Contains(logged, "proxy fmp4 mux stream terminated with error") {
		t.Fatalf("expected post-header mux warning in slog output, got %q", logged)
	}
	if strings.Contains(logged, secretToken) || strings.Contains(logged, "bilivideo.com") {
		t.Fatalf("slog output leaked upstream URL or secret token: %q", logged)
	}
}

type zeroGenReader struct {
	remaining int64
}

func (z *zeroGenReader) Read(p []byte) (int, error) {
	if z.remaining <= 0 {
		return 0, io.EOF
	}
	n := len(p)
	if int64(n) > z.remaining {
		n = int(z.remaining)
	}
	clear(p[:n])
	z.remaining -= int64(n)
	return n, nil
}

func makeTestBox64(boxType string, payload []byte) []byte {
	out := make([]byte, 16+len(payload))
	binary.BigEndian.PutUint32(out[0:4], 1)
	copy(out[4:8], boxType)
	binary.BigEndian.PutUint64(out[8:16], uint64(len(out)))
	copy(out[16:], payload)
	return out
}

func TestFMP4Mux32BitOverflow64BitBoxesAndInterveningBoxes(t *testing.T) {
	// 1. #29 High #1: iterBoxesSlice must reject huge uint32 child sizes without signed 32-bit int overflow.
	mvhd := makeTestFullBox("mvhd", 0, 0, make([]byte, 96)) // off = 108 > 0
	for _, bogusSz := range []uint32{0x7FFFFFFF, 0x80000000, 0xFFFFFFFF, 7} {
		var buf bytes.Buffer
		buf.Write(mvhd)
		var hdr [8]byte
		binary.BigEndian.PutUint32(hdr[0:4], bogusSz)
		copy(hdr[4:8], "trak")
		buf.Write(hdr[:])
		buf.Write(make([]byte, 16))
		if _, err := iterBoxesSlice(buf.Bytes()); !errors.Is(err, ErrInvalidFMP4) {
			t.Fatalf("iterBoxesSlice(sz=0x%x) err = %v, want ErrInvalidFMP4", bogusSz, err)
		}
	}

	// Valid 64-bit child box + size==0 final child box in iterBoxesSlice.
	child64 := makeTestBox64("free", []byte("ABCD"))
	var sizeZeroChild bytes.Buffer
	sizeZeroChild.Write([]byte{0, 0, 0, 0})
	sizeZeroChild.WriteString("uuid")
	sizeZeroChild.WriteString("TAIL_PAYLOAD")
	combinedSlice := append(append([]byte(nil), child64...), sizeZeroChild.Bytes()...)
	parsedKids, err := iterBoxesSlice(combinedSlice)
	if err != nil || len(parsedKids) != 2 || parsedKids[0].hdrLen != 16 || parsedKids[1].boxType != "uuid" {
		t.Fatalf("iterBoxesSlice(64-bit + size0) = (%v, %v)", parsedKids, err)
	}

	// Oversized >4 MiB moov and >16 MiB skipped box rejected without OOM allocation.
	var hugeMoovHdr [8]byte
	binary.BigEndian.PutUint32(hugeMoovHdr[0:4], maxFMP4MetaBoxBytes+1024)
	copy(hugeMoovHdr[4:8], "moov")
	_, err = openFMP4TrackStream(context.Background(), io.MultiReader(bytes.NewReader(hugeMoovHdr[:]), &zeroGenReader{remaining: maxFMP4MetaBoxBytes + 1024}), 1)
	if !errors.Is(err, ErrInvalidFMP4) {
		t.Fatalf("expected >4 MiB moov to fail with ErrInvalidFMP4, got %v", err)
	}

	var hugeSkipHdr [16]byte
	binary.BigEndian.PutUint32(hugeSkipHdr[0:4], 1)
	copy(hugeSkipHdr[4:8], "free")
	binary.BigEndian.PutUint64(hugeSkipHdr[8:16], maxFMP4SkipBoxBytes+1024)
	_, err = openFMP4TrackStream(context.Background(), io.MultiReader(bytes.NewReader(hugeSkipHdr[:]), &zeroGenReader{remaining: maxFMP4SkipBoxBytes + 1024}), 1)
	if !errors.Is(err, ErrInvalidFMP4) {
		t.Fatalf("expected >16 MiB skipped box to fail with ErrInvalidFMP4, got %v", err)
	}

	// 2. #29 High #2: Intervening boxes (emsg/prft/free) between moof and mdat must be preserved
	// verbatim so trun.data_offset points to the exact first sample byte inside mdat!
	buildWithIntervening := func(trackID, timescale uint32, interBox []byte, sample []byte, use64Mdat bool) []byte {
		mvhdBody := make([]byte, 96)
		binary.BigEndian.PutUint32(mvhdBody[8:12], 1000)
		binary.BigEndian.PutUint32(mvhdBody[92:96], trackID+1)
		mvhdBox := makeTestFullBox("mvhd", 0, 0, mvhdBody)

		tkhdBody := make([]byte, 80)
		binary.BigEndian.PutUint32(tkhdBody[8:12], trackID)
		tkhdBox := makeTestFullBox("tkhd", 0, 3, tkhdBody)

		mdhdBody := make([]byte, 20)
		binary.BigEndian.PutUint32(mdhdBody[8:12], timescale)
		mdhdBox := makeTestFullBox("mdhd", 0, 0, mdhdBody)
		moovBox := wrapContainerBox("moov", mvhdBox, wrapContainerBox("trak", tkhdBox, wrapContainerBox("mdia", mdhdBox)))

		mfhdBody := make([]byte, 4)
		binary.BigEndian.PutUint32(mfhdBody[0:4], 1)
		mfhd := makeTestFullBox("mfhd", 0, 0, mfhdBody)

		tfhdBody := make([]byte, 4)
		binary.BigEndian.PutUint32(tfhdBody[0:4], trackID)
		tfhd := makeTestFullBox("tfhd", 0, 0x020000, tfhdBody)

		tfdtBody := make([]byte, 4)
		binary.BigEndian.PutUint32(tfdtBody[0:4], 0)
		tfdt := makeTestFullBox("tfdt", 0, 0, tfdtBody)

		trunBody := make([]byte, 8)
		binary.BigEndian.PutUint32(trunBody[0:4], 1)
		trun := makeTestFullBox("trun", 0, 0x000001, trunBody)
		moof := wrapContainerBox("moof", mfhd, wrapContainerBox("traf", tfhd, tfdt, trun))

		var mdat []byte
		mdatHdrLen := 8
		if use64Mdat {
			mdat = makeTestBox64("mdat", sample)
			mdatHdrLen = 16
		} else {
			mdat = makeTestBox("mdat", sample)
		}
		// Compute exact trun.data_offset = len(moof) + len(interBox) + mdatHdrLen, and patch it into moof!
		exactDataOffset := uint32(len(moof) + len(interBox) + mdatHdrLen)
		binary.BigEndian.PutUint32(moof[len(moof)-4:], exactDataOffset)

		var out bytes.Buffer
		// Intentionally omit ftyp and mvex to also exercise buildDefaultFMP4Ftyp & buildDefaultTrex!
		out.Write(moovBox)
		out.Write(moof)
		out.Write(interBox)
		out.Write(mdat)
		return out.Bytes()
	}

	emsg := makeTestBox("emsg", []byte("DASH_EVENT_MSG_PAYLOAD_12345"))
	prft := makeTestBox("prft", []byte("PRODUCER_REF_TIME_67890"))
	vidInter := buildWithIntervening(1, 90000, emsg, []byte("EXACT_VIDEO_SAMPLE_BYTES"), true)
	audInter := buildWithIntervening(1, 48000, prft, []byte("EXACT_AUDIO_SAMPLE_BYTES"), false)

	var merged bytes.Buffer
	if err := MuxFMP4(context.Background(), bytes.NewReader(vidInter), bytes.NewReader(audInter), &merged); err != nil {
		t.Fatalf("MuxFMP4 with intervening boxes & 64-bit mdat failed: %v", err)
	}

	// Verify trun.data_offset in EVERY emitted moof lands on the exact sample bytes!
	rawMerged := merged.Bytes()
	off := 0
	foundSamples := 0
	for off < len(rawMerged) {
		rd := bytes.NewReader(rawMerged[off:])
		h, err := readFMP4BoxHeader(rd)
		if err != nil {
			t.Fatalf("read merged header at %d: %v", off, err)
		}
		boxLen := int(h.totalSize)
		if h.boxType == "moof" {
			moofBytes := rawMerged[off : off+boxLen]
			dataOffset := int(binary.BigEndian.Uint32(moofBytes[len(moofBytes)-4:]))
			sampleStart := off + dataOffset
			if sampleStart >= len(rawMerged) {
				t.Fatalf("trun.data_offset %d out of bounds (len=%d)", sampleStart, len(rawMerged))
			}
			gotPrefix := string(rawMerged[sampleStart : sampleStart+24])
			if gotPrefix != "EXACT_VIDEO_SAMPLE_BYTES" && gotPrefix != "EXACT_AUDIO_SAMPLE_BYTES" {
				t.Fatalf("trun.data_offset corrupted! landed on %q instead of sample start", gotPrefix)
			}
			foundSamples++
		}
		off += boxLen
	}
	if foundSamples != 2 {
		t.Fatalf("expected 2 valid fragments verified via trun.data_offset, got %d", foundSamples)
	}

	// 3. #29 High #3: size == 0 ("extends to EOF") mdat mid-mux MUST be rejected with ErrUnsupportedFMP4Codec!
	sizeZeroMdatVid := func() []byte {
		base := buildSyntheticFMP4(1, 1000, []struct {
			decodeTime uint32
			payload    []byte
		}{{decodeTime: 0, payload: []byte("V0_EOF_MDAT")}})
		idx := bytes.LastIndex(base, []byte("mdat"))
		// Overwrite 4-byte size preceding "mdat" with 0x00000000.
		binary.BigEndian.PutUint32(base[idx-4:idx], 0)
		return base
	}()
	var discardOut bytes.Buffer
	if err := MuxFMP4(context.Background(), bytes.NewReader(sizeZeroMdatVid), bytes.NewReader(audInter), &discardOut); !errors.Is(err, ErrUnsupportedFMP4Codec) {
		t.Fatalf("size==0 mdat err = %v, want ErrUnsupportedFMP4Codec", err)
	}
}

func TestFMP4MuxMissingTFDTTimescaleRescaleMultiTrackAndSkipCaps(t *testing.T) {
	// 1. #29 Medium #5: Missing tfdt interleaving via trun sample durations / tfhd & trex defaults!
	buildNoTFDTStream := func(trackID, timescale, trexDefaultDur, tfhdDefaultDur uint32, trunSampleDur uint32, payloads []string) []byte {
		mvhdBody := make([]byte, 96)
		binary.BigEndian.PutUint32(mvhdBody[8:12], 1000)
		binary.BigEndian.PutUint32(mvhdBody[92:96], trackID+1)
		mvhd := makeTestFullBox("mvhd", 0, 0, mvhdBody)

		tkhdBody := make([]byte, 80)
		binary.BigEndian.PutUint32(tkhdBody[8:12], trackID)
		tkhd := makeTestFullBox("tkhd", 0, 3, tkhdBody)

		mdhdBody := make([]byte, 20)
		binary.BigEndian.PutUint32(mdhdBody[8:12], timescale)
		mdhd := makeTestFullBox("mdhd", 0, 0, mdhdBody)
		trak := wrapContainerBox("trak", tkhd, wrapContainerBox("mdia", mdhd))

		trexBody := make([]byte, 20)
		binary.BigEndian.PutUint32(trexBody[0:4], trackID)
		binary.BigEndian.PutUint32(trexBody[4:8], 1)
		binary.BigEndian.PutUint32(trexBody[8:12], trexDefaultDur)
		trex := makeTestFullBox("trex", 0, 0, trexBody)
		moov := wrapContainerBox("moov", mvhd, trak, wrapContainerBox("mvex", trex))

		var out bytes.Buffer
		out.Write(buildDefaultFMP4Ftyp())
		out.Write(moov)

		for i, p := range payloads {
			mfhdBody := make([]byte, 4)
			binary.BigEndian.PutUint32(mfhdBody[0:4], uint32(i+1))
			mfhd := makeTestFullBox("mfhd", 0, 0, mfhdBody)

			var tfhd []byte
			if tfhdDefaultDur > 0 {
				tfhdBody := make([]byte, 8)
				binary.BigEndian.PutUint32(tfhdBody[0:4], trackID)
				binary.BigEndian.PutUint32(tfhdBody[4:8], tfhdDefaultDur)
				tfhd = makeTestFullBox("tfhd", 0, 0x020008, tfhdBody)
			} else {
				tfhdBody := make([]byte, 4)
				binary.BigEndian.PutUint32(tfhdBody[0:4], trackID)
				tfhd = makeTestFullBox("tfhd", 0, 0x020000, tfhdBody)
			}

			var trun []byte
			if trunSampleDur > 0 {
				// 2 samples per fragment with explicit sample_duration in trun (flags 0x000101)
				trunBody := make([]byte, 16)
				binary.BigEndian.PutUint32(trunBody[0:4], 2)
				binary.BigEndian.PutUint32(trunBody[4:8], 0)
				binary.BigEndian.PutUint32(trunBody[8:12], trunSampleDur)
				binary.BigEndian.PutUint32(trunBody[12:16], trunSampleDur)
				trun = makeTestFullBox("trun", 0, 0x000101, trunBody)
			} else {
				// 1 sample relying on tfhd/trex default_sample_duration
				trunBody := make([]byte, 8)
				binary.BigEndian.PutUint32(trunBody[0:4], 1)
				binary.BigEndian.PutUint32(trunBody[4:8], 0)
				trun = makeTestFullBox("trun", 0, 0x000001, trunBody)
			}

			// Notice: NO tfdt box in traf!
			moof := wrapContainerBox("moof", mfhd, wrapContainerBox("traf", tfhd, trun))
			mdat := makeTestBox("mdat", []byte(p))
			out.Write(moof)
			out.Write(mdat)
		}
		return out.Bytes()
	}

	// Video: 2.0s per fragment via trun sample_duration (2 * 1000 / 1000) -> decode times 0s, 2s
	noTFDTVid := buildNoTFDTStream(7, 1000, 0, 0, 1000, []string{"V_0S", "V_2S"})
	// Audio: 1.0s per fragment via trex default_sample_duration (48000 / 48000) -> decode times 0s, 1s, 2s, 3s
	noTFDTAud := buildNoTFDTStream(9, 48000, 48000, 0, 0, []string{"A_0S", "A_1S", "A_2S", "A_3S"})

	var interOut bytes.Buffer
	if err := MuxFMP4(context.Background(), bytes.NewReader(noTFDTVid), bytes.NewReader(noTFDTAud), &interOut); err != nil {
		t.Fatalf("MuxFMP4 without tfdt failed: %v", err)
	}
	var gotOrder []string
	rd := bytes.NewReader(interOut.Bytes())
	for {
		h, err := readFMP4BoxHeader(rd)
		if err != nil {
			break
		}
		b, err := readFMP4FullBox(rd, h, maxFMP4MetaBoxBytes)
		if err != nil {
			t.Fatalf("read box: %v", err)
		}
		if h.boxType == "mdat" {
			gotOrder = append(gotOrder, string(b[h.headerLen:]))
		}
	}
	wantOrder := "V_0S,A_0S,A_1S,V_2S,A_2S,A_3S"
	if strings.Join(gotOrder, ",") != wantOrder {
		t.Fatalf("missing-tfdt interleave order = %q, want %q", strings.Join(gotOrder, ","), wantOrder)
	}

	// Reject mdhd.timescale == 0 and truncated tfdt v1 (len < 12).
	zeroTSVid := buildSyntheticFMP4(1, 0, []struct {
		decodeTime uint32
		payload    []byte
	}{{decodeTime: 0, payload: []byte("V")}})
	if err := MuxFMP4(context.Background(), bytes.NewReader(zeroTSVid), bytes.NewReader(noTFDTAud), &bytes.Buffer{}); !errors.Is(err, ErrInvalidFMP4) {
		t.Fatalf("expected mdhd.timescale==0 to return ErrInvalidFMP4, got %v", err)
	}

	truncTFDTV1Moof := wrapContainerBox("moof",
		makeTestFullBox("mfhd", 0, 0, make([]byte, 4)),
		wrapContainerBox("traf",
			makeTestFullBox("tfhd", 0, 0x020000, []byte{0, 0, 0, 1}),
			makeTestFullBox("tfdt", 1, 0, make([]byte, 4)), // v1 requires 8-byte decode time (len(p)==12), only 4 given
		),
	)
	if _, _, _, err := extractMoofTimingSec(truncTFDTV1Moof, 1, 1000, 0); !errors.Is(err, ErrInvalidFMP4) {
		t.Fatalf("expected truncated tfdt v1 to return ErrInvalidFMP4, got %v", err)
	}

	// 2. #29 Medium #6: v1 64-bit mvhd/tkhd/mdhd/elst rescaling when video mvhd.timescale != audio mvhd.timescale,
	// plus hdlr verification, multi-trak / multi-traf rejection, and tfhd.track_ID mismatch rejection!
	buildV1Moov := func(mvhdTS uint32, trackID uint32, tkhdDur uint64, mdhdTS uint32, handler string, elstDur uint64, elstMediaTime int64) []byte {
		mvhdBody := make([]byte, 108)
		binary.BigEndian.PutUint32(mvhdBody[16:20], mvhdTS)
		binary.BigEndian.PutUint64(mvhdBody[20:28], tkhdDur)
		binary.BigEndian.PutUint32(mvhdBody[104:108], trackID+1)
		mvhd := makeTestFullBox("mvhd", 1, 0, mvhdBody)

		tkhdBody := make([]byte, 92)
		binary.BigEndian.PutUint32(tkhdBody[16:20], trackID)
		binary.BigEndian.PutUint64(tkhdBody[24:32], tkhdDur)
		tkhd := makeTestFullBox("tkhd", 1, 3, tkhdBody)

		mdhdBody := make([]byte, 32)
		binary.BigEndian.PutUint32(mdhdBody[16:20], mdhdTS)
		mdhd := makeTestFullBox("mdhd", 1, 0, mdhdBody)

		hdlrBody := make([]byte, 20)
		copy(hdlrBody[4:8], handler)
		hdlr := makeTestFullBox("hdlr", 0, 0, hdlrBody)

		elstBody := make([]byte, 4+20)
		binary.BigEndian.PutUint32(elstBody[0:4], 1)
		binary.BigEndian.PutUint64(elstBody[4:12], elstDur)
		binary.BigEndian.PutUint64(elstBody[12:20], uint64(elstMediaTime))
		binary.BigEndian.PutUint16(elstBody[20:22], 1)
		elst := makeTestFullBox("elst", 1, 0, elstBody)
		edts := wrapContainerBox("edts", elst)

		trak := wrapContainerBox("trak", tkhd, edts, wrapContainerBox("mdia", mdhd, hdlr))

		// Include two trex entries so mergeFMP4Moov must match origTrackID specifically.
		otherTrexBody := make([]byte, 20)
		binary.BigEndian.PutUint32(otherTrexBody[0:4], 99)
		binary.BigEndian.PutUint32(otherTrexBody[8:12], 777777)
		matchTrexBody := make([]byte, 20)
		binary.BigEndian.PutUint32(matchTrexBody[0:4], trackID)
		binary.BigEndian.PutUint32(matchTrexBody[4:8], 1)
		binary.BigEndian.PutUint32(matchTrexBody[8:12], 1024)
		mvex := wrapContainerBox("mvex",
			makeTestFullBox("trex", 0, 0, otherTrexBody),
			makeTestFullBox("trex", 0, 0, matchTrexBody),
		)
		return wrapContainerBox("moov", mvhd, trak, mvex)
	}

	// Video mvhd.timescale = 90000, Audio mvhd.timescale = 1000 (5000 -> 450000, elst 2000 -> 180000, media_time 1024 unchanged).
	vMoov := buildV1Moov(90000, 3, 450000, 90000, "vide", 450000, 0)
	aMoov := buildV1Moov(1000, 5, 5000, 48000, "soun", 2000, 1024)
	meta, err := mergeFMP4Moov(vMoov, aMoov)
	if err != nil {
		t.Fatalf("mergeFMP4Moov(v1 rescale) failed: %v", err)
	}
	if meta.vOrigTrackID != 3 || meta.aOrigTrackID != 5 || meta.aDefaultDur != 1024 {
		t.Fatalf("unexpected mergedMoovMeta: %+v", meta)
	}

	// Inspect rescaled audio trak inside meta.moov
	moovKids, err := iterChildBoxes(meta.moov)
	if err != nil {
		t.Fatalf("iterChildBoxes(merged moov): %v", err)
	}
	trakIdx := 0
	for _, ch := range moovKids {
		if ch.boxType != "trak" {
			continue
		}
		trakIdx++
		if trakIdx == 2 {
			aKids, _ := iterChildBoxes(ch.raw)
			for _, ak := range aKids {
				switch ak.boxType {
				case "tkhd":
					p := ak.raw[ak.hdrLen:]
					if gotDur := binary.BigEndian.Uint64(p[28:36]); gotDur != 450000 {
						t.Fatalf("rescaled audio tkhd.duration = %d, want 450000", gotDur)
					}
				case "edts":
					eKids, _ := iterChildBoxes(ak.raw)
					p := eKids[0].raw[eKids[0].hdrLen:]
					if gotSeg := binary.BigEndian.Uint64(p[8:16]); gotSeg != 180000 {
						t.Fatalf("rescaled audio elst.segment_duration = %d, want 180000", gotSeg)
					}
					if gotMedia := int64(binary.BigEndian.Uint64(p[16:24])); gotMedia != 1024 {
						t.Fatalf("audio elst.media_time should not rescale: got %d, want 1024", gotMedia)
					}
				}
			}
		}
	}

	// Reject mismatched hdlr ("soun" passed as videoMoov) & zero mvhd.timescale & multi-trak moov & multi-traf moof & mismatched tfhd.track_ID
	if _, err := mergeFMP4Moov(aMoov, aMoov); !errors.Is(err, ErrUnsupportedFMP4Codec) {
		t.Fatalf("expected soun hdlr in videoMoov to return ErrUnsupportedFMP4Codec, got %v", err)
	}
	zeroMvhdMoov := buildV1Moov(0, 1, 1000, 1000, "vide", 1000, 0)
	if _, err := mergeFMP4Moov(zeroMvhdMoov, aMoov); !errors.Is(err, ErrInvalidFMP4) {
		t.Fatalf("expected zero mvhd.timescale to return ErrInvalidFMP4, got %v", err)
	}
	vKidsForDup, _ := iterChildBoxes(vMoov)
	var dupTrakChildren [][]byte
	for _, c := range vKidsForDup {
		dupTrakChildren = append(dupTrakChildren, c.raw)
		if c.boxType == "trak" {
			dupTrakChildren = append(dupTrakChildren, c.raw)
		}
	}
	multiTrakMoov := wrapContainerBox("moov", dupTrakChildren...)
	if _, err := mergeFMP4Moov(multiTrakMoov, aMoov); !errors.Is(err, ErrUnsupportedFMP4Codec) {
		t.Fatalf("expected multi-trak moov to return ErrUnsupportedFMP4Codec, got %v", err)
	}

	singleTraf := wrapContainerBox("traf", makeTestFullBox("tfhd", 0, 0x020000, []byte{0, 0, 0, 3}))
	multiTrafMoof := wrapContainerBox("moof", makeTestFullBox("mfhd", 0, 0, make([]byte, 4)), singleTraf, singleTraf)
	if _, _, _, err := extractMoofTimingSec(multiTrafMoof, 3, 90000, 0); !errors.Is(err, ErrUnsupportedFMP4Codec) {
		t.Fatalf("expected multi-traf moof to return ErrUnsupportedFMP4Codec, got %v", err)
	}
	if _, _, _, err := extractMoofTimingSec(wrapContainerBox("moof", singleTraf), 99, 90000, 0); !errors.Is(err, ErrInvalidFMP4) {
		t.Fatalf("expected mismatched tfhd.track_ID to return ErrInvalidFMP4, got %v", err)
	}

	// 3. #29 Medium #7: Duplicate moov, >64 skipped boxes cap, and >32 MiB cumulative skipped bytes cap!
	validStream := buildSyntheticFMP4(1, 1000, []struct {
		decodeTime uint32
		payload    []byte
	}{{decodeTime: 0, payload: []byte("OK")}})

	// Duplicate moov before moof
	var dupMoovStream bytes.Buffer
	dupMoovStream.Write(vMoov)
	dupMoovStream.Write(vMoov)
	if _, err := openFMP4TrackStream(context.Background(), &dupMoovStream, 1); !errors.Is(err, ErrInvalidFMP4) {
		t.Fatalf("expected duplicate moov to return ErrInvalidFMP4, got %v", err)
	}

	// >64 small free boxes before moof
	var manyFreeStream bytes.Buffer
	manyFreeStream.Write(vMoov)
	smallFree := makeTestBox("free", []byte("1234"))
	for i := 0; i <= maxFMP4CumulativeSkipBoxes; i++ {
		manyFreeStream.Write(smallFree)
	}
	if _, err := openFMP4TrackStream(context.Background(), &manyFreeStream, 1); !errors.Is(err, ErrInvalidFMP4) {
		t.Fatalf("expected >64 skipped boxes to return ErrInvalidFMP4, got %v", err)
	}

	// >32 MiB cumulative skipped bytes (3 * 12 MiB free boxes, each under 16 MiB single limit)
	const twelveMiB = 12 << 20
	var twelveMiBHdr [8]byte
	binary.BigEndian.PutUint32(twelveMiBHdr[0:4], twelveMiB+8)
	copy(twelveMiBHdr[4:8], "free")
	cumReader := io.MultiReader(
		bytes.NewReader(vMoov),
		bytes.NewReader(twelveMiBHdr[:]), &zeroGenReader{remaining: twelveMiB},
		bytes.NewReader(twelveMiBHdr[:]), &zeroGenReader{remaining: twelveMiB},
		bytes.NewReader(twelveMiBHdr[:]), &zeroGenReader{remaining: twelveMiB},
	)
	if _, err := openFMP4TrackStream(context.Background(), cumReader, 1); !errors.Is(err, ErrInvalidFMP4) {
		t.Fatalf("expected >32 MiB cumulative skipped boxes to return ErrInvalidFMP4, got %v", err)
	}

	// 4. #29 Low #10: MuxFMP4Files closes input files before atomic rename (even when outputPath == videoPath on Windows!).
	dir := t.TempDir()
	inPlaceVid := filepath.Join(dir, "inplace_video.mp4")
	inPlaceAud := filepath.Join(dir, "inplace_audio.m4s")
	if err := os.WriteFile(inPlaceVid, validStream, 0o600); err != nil {
		t.Fatalf("WriteFile(inPlaceVid): %v", err)
	}
	if err := os.WriteFile(inPlaceAud, noTFDTAud, 0o600); err != nil {
		t.Fatalf("WriteFile(inPlaceAud): %v", err)
	}
	if err := MuxFMP4Files(context.Background(), inPlaceVid, inPlaceAud, inPlaceVid); err != nil {
		t.Fatalf("MuxFMP4Files(outputPath == videoPath) failed: %v", err)
	}
}

func TestProxyServeFMP4MuxHeadRangeFastFailPOSTAndErrors(t *testing.T) {
	videoM4S := buildSyntheticFMP4WithCodec(1, 1000, "avc1", 0x020000, []struct {
		decodeTime uint64
		payload    []byte
	}{{decodeTime: 0, payload: []byte("MUX_VID_0")}})
	audioM4S := buildSyntheticFMP4WithCodec(1, 48000, "mp4a", 0x020000, []struct {
		decodeTime uint64
		payload    []byte
	}{{decodeTime: 0, payload: []byte("MUX_AUD_0")}})

	var upstreamHits atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		switch r.URL.Path {
		case "/v_ok.m4s":
			w.Header().Set("Content-Type", "video/mp4")
			if r.Method != http.MethodHead {
				_, _ = w.Write(videoM4S)
			}
		case "/a_ok.m4s":
			w.Header().Set("Content-Type", "audio/mp4")
			if r.Method != http.MethodHead {
				_, _ = w.Write(audioM4S)
			}
		case "/head_405.m4s":
			if r.Method == http.MethodHead {
				w.WriteHeader(http.StatusMethodNotAllowed)
				return
			}
			if r.Header.Get("Range") == "bytes=0-0" {
				w.Header().Set("Content-Type", "audio/mp4")
				w.Header().Set("Content-Range", fmt.Sprintf("bytes 0-0/%d", len(audioM4S)))
				w.WriteHeader(http.StatusPartialContent)
				_, _ = w.Write(audioM4S[:1])
				return
			}
			w.Header().Set("Content-Type", "audio/mp4")
			_, _ = w.Write(audioM4S)
		case "/err_403.m4s":
			w.WriteHeader(http.StatusForbidden)
		case "/err_404.m4s":
			w.WriteHeader(http.StatusNotFound)
		case "/err_429.m4s":
			w.WriteHeader(http.StatusTooManyRequests)
		case "/html_block.m4s":
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("<html>blocked</html>"))
		case "/redir_ssrf.m4s":
			http.Redirect(w, r, "http://127.0.0.1/internal", http.StatusFound)
		case "/slow_hang.m4s":
			select {
			case <-time.After(5 * time.Second):
				w.WriteHeader(http.StatusOK)
			case <-r.Context().Done():
				return
			}
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer upstream.Close()

	targetURL, _ := url.Parse(upstream.URL)
	h := NewHandler(Config{
		Guard:       ssrf.NewGuard(ssrf.Config{}),
		IdleTimeout: 120 * time.Millisecond,
		Transport: &hostRewriteRT{
			target: targetURL,
			base:   upstream.Client().Transport,
		},
	})

	const host = "https://upos-sz-mirrorhw.bilivideo.com"

	// 1. HEAD 200 OK & HEAD 405 -> GET Range: bytes=0-0 fallback both return 200 + Accept-Ranges: none + 0-byte body.
	for _, audPath := range []string{"/a_ok.m4s", "/head_405.m4s"} {
		q := url.Values{}
		q.Set("url", host+"/v_ok.m4s")
		q.Set("audio_url", host+audPath)
		q.Set("dl", "1")
		q.Set("filename", "demo.mkv") // also verify .mkv stripped to .mp4 on mux HEAD
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodHead, "/api/v1/proxy?"+q.Encode(), nil))
		if rec.Code != http.StatusOK || rec.Body.Len() != 0 {
			t.Fatalf("HEAD mux (%s): status=%d bodyLen=%d", audPath, rec.Code, rec.Body.Len())
		}
		if ar := rec.Header().Get("Accept-Ranges"); ar != "none" {
			t.Fatalf("HEAD mux Accept-Ranges = %q, want none", ar)
		}
		if cd := rec.Header().Get("Content-Disposition"); !strings.Contains(cd, `"demo.mp4"`) {
			t.Fatalf("HEAD mux Content-Disposition double-extension not stripped: %q", cd)
		}
	}

	// 2. HEAD error on mux (upstream 404 and non-zero Range 416) returns 0-byte body.
	qErr := url.Values{}
	qErr.Set("url", host+"/v_ok.m4s")
	qErr.Set("audio_url", host+"/err_404.m4s")
	recHead404 := httptest.NewRecorder()
	h.ServeHTTP(recHead404, httptest.NewRequest(http.MethodHead, "/api/v1/proxy?"+qErr.Encode(), nil))
	if recHead404.Code != http.StatusNotFound || recHead404.Body.Len() != 0 {
		t.Fatalf("HEAD mux 404: status=%d bodyLen=%d", recHead404.Code, recHead404.Body.Len())
	}

	// 3. Range semantics on mux: `Range: bytes=0-` -> 200 OK + Accept-Ranges: none;
	// `Range: bytes=100000-` (no If-Range) -> 416 with 0 upstream hits; with If-Range -> 200 OK!
	qOK := url.Values{}
	qOK.Set("url", host+"/v_ok.m4s")
	qOK.Set("audio_url", host+"/a_ok.m4s")

	reqZeroRange := httptest.NewRequest(http.MethodGet, "/api/v1/proxy?"+qOK.Encode(), nil)
	reqZeroRange.Header.Set("Range", "bytes=0-")
	recZeroRange := httptest.NewRecorder()
	h.ServeHTTP(recZeroRange, reqZeroRange)
	if recZeroRange.Code != http.StatusOK || recZeroRange.Header().Get("Accept-Ranges") != "none" || recZeroRange.Body.Len() == 0 {
		t.Fatalf("Range bytes=0- mux failed: status=%d ar=%q len=%d", recZeroRange.Code, recZeroRange.Header().Get("Accept-Ranges"), recZeroRange.Body.Len())
	}

	hitsBefore416 := upstreamHits.Load()
	for _, badRng := range []string{"bytes=100000-", "bytes=10-99", "bytes=-500", "bytes=0-10, 20-30", "items=0-5"} {
		req416 := httptest.NewRequest(http.MethodGet, "/api/v1/proxy?"+qOK.Encode(), nil)
		req416.Header.Set("Range", badRng)
		rec416 := httptest.NewRecorder()
		h.ServeHTTP(rec416, req416)
		if rec416.Code != http.StatusRequestedRangeNotSatisfiable || rec416.Header().Get("Accept-Ranges") != "none" || !strings.Contains(rec416.Body.String(), `"data":[]`) {
			t.Fatalf("Range %q expected 416 + Accept-Ranges:none + data:[], got %d ar=%q body=%s", badRng, rec416.Code, rec416.Header().Get("Accept-Ranges"), rec416.Body.String())
		}
	}
	if upstreamHits.Load() != hitsBefore416 {
		t.Fatalf("416 range rejection must not hit upstream, got %d hits", upstreamHits.Load()-hitsBefore416)
	}

	reqIfRange := httptest.NewRequest(http.MethodGet, "/api/v1/proxy?"+qOK.Encode(), nil)
	reqIfRange.Header.Set("Range", "bytes=100000-")
	reqIfRange.Header.Set("If-Range", `"stale-etag"`)
	recIfRange := httptest.NewRecorder()
	h.ServeHTTP(recIfRange, reqIfRange)
	if recIfRange.Code != http.StatusOK {
		t.Fatalf("Range with If-Range should fall back to 200 OK full mux, got %d", recIfRange.Code)
	}

	// 4. Fast-fail sibling cancellation in BOTH directions (video fails while audio hangs 5s, and audio fails while video hangs 5s)!
	fastFailCases := []struct {
		name       string
		vPath      string
		aPath      string
		wantStatus int
	}{
		{"video_403_cancels_slow_audio", "/err_403.m4s", "/slow_hang.m4s", http.StatusForbidden},
		{"audio_404_cancels_slow_video", "/slow_hang.m4s", "/err_404.m4s", http.StatusNotFound},
		{"audio_429_cancels_slow_video", "/slow_hang.m4s", "/err_429.m4s", http.StatusTooManyRequests},
		{"video_html_502_cancels_slow_audio", "/html_block.m4s", "/slow_hang.m4s", http.StatusBadGateway},
		{"audio_redirect_ssrf_400_cancels_slow_video", "/slow_hang.m4s", "/redir_ssrf.m4s", http.StatusBadRequest},
	}
	for _, tc := range fastFailCases {
		t.Run(tc.name, func(t *testing.T) {
			q := url.Values{}
			q.Set("url", host+tc.vPath)
			q.Set("audio_url", host+tc.aPath)
			start := time.Now()
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/proxy?"+q.Encode(), nil))
			elapsed := time.Since(start)
			if rec.Code != tc.wantStatus {
				t.Fatalf("status = %d, want %d (body=%s)", rec.Code, tc.wantStatus, rec.Body.String())
			}
			// Note: IdleTimeout is 120ms, slow_hang is 5s; fast-fail cancels immediately (<80ms, well below 5s and preserving true status instead of 504!).
			if elapsed >= 500*time.Millisecond {
				t.Fatalf("sibling fast-fail took too long: %v", elapsed)
			}
		})
	}

	// 5. Both stalled -> 504 Gateway Timeout.
	qTimeout := url.Values{}
	qTimeout.Set("url", host+"/slow_hang.m4s")
	qTimeout.Set("audio_url", host+"/slow_hang.m4s")
	rec504 := httptest.NewRecorder()
	h.ServeHTTP(rec504, httptest.NewRequest(http.MethodGet, "/api/v1/proxy?"+qTimeout.Encode(), nil))
	if rec504.Code != http.StatusGatewayTimeout || !strings.Contains(rec504.Body.String(), `"code":504`) {
		t.Fatalf("expected 504 Gateway Timeout on stalled mux, got %d: %s", rec504.Code, rec504.Body.String())
	}

	// 6. POST JSON and POST form-urlencoded mux requests with audio_url, filename, and dl.
	jsonBody := fmt.Sprintf(`{"url":%q,"audio_url":%q,"filename":"json_clip.webm","dl":true}`, host+"/v_ok.m4s", host+"/a_ok.m4s")
	postJSONReq := httptest.NewRequest(http.MethodPost, "/api/v1/proxy", strings.NewReader(jsonBody))
	postJSONReq.Header.Set("Content-Type", "application/json")
	postJSONRec := httptest.NewRecorder()
	h.ServeHTTP(postJSONRec, postJSONReq)
	if postJSONRec.Code != http.StatusOK || !strings.Contains(postJSONRec.Header().Get("Content-Disposition"), `"json_clip.mp4"`) {
		t.Fatalf("POST JSON mux failed: status=%d cd=%q body=%s", postJSONRec.Code, postJSONRec.Header().Get("Content-Disposition"), postJSONRec.Body.String())
	}

	formVals := url.Values{}
	formVals.Set("url", host+"/v_ok.m4s")
	formVals.Set("audio_url", host+"/a_ok.m4s")
	formVals.Set("filename", "form_clip.flv")
	formVals.Set("dl", "1")
	postFormReq := httptest.NewRequest(http.MethodPost, "/api/v1/proxy", strings.NewReader(formVals.Encode()))
	postFormReq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	postFormRec := httptest.NewRecorder()
	h.ServeHTTP(postFormRec, postFormReq)
	if postFormRec.Code != http.StatusOK || !strings.Contains(postFormRec.Header().Get("Content-Disposition"), `"form_clip.mp4"`) {
		t.Fatalf("POST form mux failed: status=%d cd=%q", postFormRec.Code, postFormRec.Header().Get("Content-Disposition"))
	}
}
