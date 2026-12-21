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
