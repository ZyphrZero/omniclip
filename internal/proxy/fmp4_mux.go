package proxy

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"time"
)

const (
	maxFMP4MetaBoxBytes = 4 << 20  // 4 MiB ceiling for ftyp/moov/moof metadata boxes
	maxFMP4SkipBoxBytes = 16 << 20 // 16 MiB ceiling for skipped boxes like sidx/free/mfra
	muxFileIOBufSize    = 256 << 10
)

var (
	// ErrInvalidFMP4 indicates the input stream is malformed, truncated, or not valid ISO BMFF / fMP4.
	ErrInvalidFMP4 = errors.New("proxy: upstream stream is not a valid fragmented MP4 (fMP4)")
	// ErrUnsupportedFMP4Codec indicates a container, track codec, or box layout incompatible with pure-Go fMP4 muxing
	// (such as raw FLAC/EC-3/FLV streams without fMP4 moov/moof, non-fragmented MP4, DRM tracks, or absolute tfhd offsets).
	ErrUnsupportedFMP4Codec = errors.New("proxy: unsupported codec or box layout for pure-Go fMP4 muxing")
)

type ctxReader struct {
	ctx context.Context
	r   io.Reader
}

func (cr *ctxReader) Read(p []byte) (int, error) {
	if cr.ctx != nil {
		if err := cr.ctx.Err(); err != nil {
			return 0, err
		}
	}
	n, err := cr.r.Read(p)
	if err == nil && cr.ctx != nil {
		if ctxErr := cr.ctx.Err(); ctxErr != nil {
			return n, ctxErr
		}
	}
	return n, err
}

func detectUnsupportedRawContainer(hdr []byte) string {
	if len(hdr) < 4 {
		return ""
	}
	switch {
	case bytes.HasPrefix(hdr, []byte("fLaC")):
		return "FLAC"
	case hdr[0] == 0x0B && hdr[1] == 0x77:
		return "AC-3/E-AC-3"
	case bytes.HasPrefix(hdr, []byte("FLV\x01")):
		return "FLV"
	case bytes.HasPrefix(hdr, []byte("OggS")):
		return "Ogg"
	case bytes.HasPrefix(hdr, []byte{0x1A, 0x45, 0xDF, 0xA3}):
		return "WebM/Matroska"
	case bytes.HasPrefix(hdr, []byte("ID3")):
		return "MP3/ID3"
	case hdr[0] == 0xFF && (hdr[1]&0xE0) == 0xE0:
		return "raw ADTS/MPEG audio"
	default:
		return ""
	}
}

func isPrintableBoxType(boxType string) bool {
	if len(boxType) != 4 {
		return false
	}
	for i := 0; i < 4; i++ {
		if boxType[i] < 0x20 || boxType[i] > 0x7e {
			return false
		}
	}
	return true
}

type fmp4BoxHeader struct {
	boxType     string
	totalSize   int64 // 0 means extends to EOF
	headerLen   int64
	payloadSize int64 // -1 when totalSize == 0
	rawHeader   []byte
}

func readFMP4BoxHeader(r io.Reader) (fmp4BoxHeader, error) {
	return readFMP4BoxHeaderAt(r, false)
}

func readFMP4BoxHeaderAt(r io.Reader, checkLeadingRaw bool) (fmp4BoxHeader, error) {
	var hdr [16]byte
	if _, err := io.ReadFull(r, hdr[:8]); err != nil {
		return fmp4BoxHeader{}, err
	}
	if checkLeadingRaw {
		if rawKind := detectUnsupportedRawContainer(hdr[:8]); rawKind != "" {
			return fmp4BoxHeader{}, fmt.Errorf("%w: detected raw %s stream without fMP4 moov/moof", ErrUnsupportedFMP4Codec, rawKind)
		}
	}
	size32 := binary.BigEndian.Uint32(hdr[0:4])
	boxType := string(hdr[4:8])
	if !isPrintableBoxType(boxType) {
		return fmp4BoxHeader{}, fmt.Errorf("%w: invalid box type 0x%x", ErrInvalidFMP4, hdr[4:8])
	}

	switch size32 {
	case 0:
		raw := make([]byte, 8)
		copy(raw, hdr[:8])
		return fmp4BoxHeader{
			boxType:     boxType,
			totalSize:   0,
			headerLen:   8,
			payloadSize: -1,
			rawHeader:   raw,
		}, nil
	case 1:
		if _, err := io.ReadFull(r, hdr[8:16]); err != nil {
			if errors.Is(err, io.EOF) {
				return fmp4BoxHeader{}, io.ErrUnexpectedEOF
			}
			return fmp4BoxHeader{}, err
		}
		size64 := binary.BigEndian.Uint64(hdr[8:16])
		if size64 < 16 || size64 > (1<<62) {
			return fmp4BoxHeader{}, fmt.Errorf("%w: invalid 64-bit box size %d for %q", ErrInvalidFMP4, size64, boxType)
		}
		raw := make([]byte, 16)
		copy(raw, hdr[:16])
		return fmp4BoxHeader{
			boxType:     boxType,
			totalSize:   int64(size64),
			headerLen:   16,
			payloadSize: int64(size64) - 16,
			rawHeader:   raw,
		}, nil
	default:
		if size32 < 8 {
			return fmp4BoxHeader{}, fmt.Errorf("%w: invalid box size %d for %q", ErrInvalidFMP4, size32, boxType)
		}
		raw := make([]byte, 8)
		copy(raw, hdr[:8])
		return fmp4BoxHeader{
			boxType:     boxType,
			totalSize:   int64(size32),
			headerLen:   8,
			payloadSize: int64(size32) - 8,
			rawHeader:   raw,
		}, nil
	}
}

func readFMP4FullBox(r io.Reader, h fmp4BoxHeader, limit int64) ([]byte, error) {
	if h.payloadSize < 0 || h.payloadSize > limit {
		return nil, fmt.Errorf("%w: box %q size %d exceeds limit %d", ErrInvalidFMP4, h.boxType, h.payloadSize, limit)
	}
	buf := make([]byte, h.headerLen+h.payloadSize)
	copy(buf, h.rawHeader)
	if h.payloadSize > 0 {
		if _, err := io.ReadFull(r, buf[h.headerLen:]); err != nil {
			if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
				return nil, err
			}
			if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
				return nil, fmt.Errorf("%w: truncated %q box: %w", ErrInvalidFMP4, h.boxType, io.ErrUnexpectedEOF)
			}
			return nil, err
		}
	}
	return buf, nil
}

func skipFMP4BoxPayload(r io.Reader, h fmp4BoxHeader) error {
	if h.payloadSize == 0 {
		return nil
	}
	if h.payloadSize < 0 {
		n, err := io.CopyN(io.Discard, r, maxFMP4SkipBoxBytes+1)
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return err
		}
		if n > maxFMP4SkipBoxBytes {
			return fmt.Errorf("%w: unbounded skipped box %q exceeds %d bytes", ErrInvalidFMP4, h.boxType, maxFMP4SkipBoxBytes)
		}
		return nil
	}
	if h.payloadSize > maxFMP4SkipBoxBytes {
		return fmt.Errorf("%w: skipped box %q size %d too large", ErrInvalidFMP4, h.boxType, h.payloadSize)
	}
	n, err := io.CopyN(io.Discard, r, h.payloadSize)
	if err != nil {
		if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
			return err
		}
		if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
			return fmt.Errorf("%w: truncated skipped box %q: %w", ErrInvalidFMP4, h.boxType, io.ErrUnexpectedEOF)
		}
		return err
	}
	if n != h.payloadSize {
		return fmt.Errorf("%w: truncated skipped box %q: %w", ErrInvalidFMP4, h.boxType, io.ErrUnexpectedEOF)
	}
	return nil
}

type fmp4TrackStream struct {
	r         io.Reader
	trackID   uint32
	timescale uint32
	ftyp      []byte
	moov      []byte
	curMoof   []byte
	curTime   float64
	eof       bool
}

func openFMP4TrackStream(ctx context.Context, r io.Reader, targetTrackID uint32) (*fmp4TrackStream, error) {
	if ctx != nil {
		r = &ctxReader{ctx: ctx, r: r}
	}
	ts := &fmp4TrackStream{
		r:       r,
		trackID: targetTrackID,
	}
	firstBox := true
	for {
		if ctx != nil {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
		}
		h, err := readFMP4BoxHeaderAt(r, firstBox)
		firstBox = false
		if err != nil {
			if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
				return nil, err
			}
			if errors.Is(err, ErrUnsupportedFMP4Codec) || errors.Is(err, ErrInvalidFMP4) {
				return nil, err
			}
			if errors.Is(err, io.EOF) {
				if len(ts.moov) > 0 {
					return nil, fmt.Errorf("%w: stream contains moov but no moof fragments", ErrUnsupportedFMP4Codec)
				}
				return nil, fmt.Errorf("%w: unexpected EOF before moov", ErrInvalidFMP4)
			}
			return nil, fmt.Errorf("%w: %w", ErrInvalidFMP4, err)
		}
		switch h.boxType {
		case "ftyp":
			box, err := readFMP4FullBox(r, h, 4096)
			if err != nil {
				return nil, err
			}
			ts.ftyp = box
		case "moov":
			box, err := readFMP4FullBox(r, h, maxFMP4MetaBoxBytes)
			if err != nil {
				return nil, err
			}
			ts.moov = box
		case "mdat":
			return nil, fmt.Errorf("%w: non-fragmented MP4 (encountered mdat before moof)", ErrUnsupportedFMP4Codec)
		case "moof":
			if len(ts.moov) == 0 {
				return nil, fmt.Errorf("%w: encountered moof before moov", ErrInvalidFMP4)
			}
			box, err := readFMP4FullBox(r, h, maxFMP4MetaBoxBytes)
			if err != nil {
				return nil, err
			}
			ts.curMoof = box
			return ts, nil
		default:
			if err := skipFMP4BoxPayload(r, h); err != nil {
				return nil, err
			}
		}
	}
}

func (s *fmp4TrackStream) advanceToNextMoof(ctx context.Context) error {
	s.curMoof = nil
	for {
		if ctx != nil {
			if err := ctx.Err(); err != nil {
				return err
			}
		}
		h, err := readFMP4BoxHeader(s.r)
		if err != nil {
			if errors.Is(err, io.EOF) {
				s.eof = true
				return nil
			}
			return err
		}
		if h.boxType == "moof" {
			box, err := readFMP4FullBox(s.r, h, maxFMP4MetaBoxBytes)
			if err != nil {
				return err
			}
			s.curMoof = box
			t, hasTFDT, err := extractMoofDecodeTimeSec(box, s.timescale)
			if err != nil {
				return err
			}
			if hasTFDT {
				s.curTime = t
			}
			return nil
		}
		if err := skipFMP4BoxPayload(s.r, h); err != nil {
			return err
		}
	}
}

func (s *fmp4TrackStream) writeCurrentFragment(ctx context.Context, w io.Writer, seqNum uint32, copyBuf []byte) error {
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return err
		}
	}
	if len(s.curMoof) == 0 {
		return nil
	}
	if err := patchMoofInPlace(s.curMoof, s.trackID, seqNum); err != nil {
		return err
	}
	if _, err := w.Write(s.curMoof); err != nil {
		return err
	}

	// Read the paired mdat box immediately following moof and stream its payload zero-buffering.
	for {
		if ctx != nil {
			if err := ctx.Err(); err != nil {
				return err
			}
		}
		h, err := readFMP4BoxHeader(s.r)
		if err != nil {
			if errors.Is(err, io.EOF) {
				return fmt.Errorf("%w: truncated fragment missing mdat after moof: %w", ErrInvalidFMP4, io.ErrUnexpectedEOF)
			}
			return err
		}
		if h.boxType == "moof" {
			return fmt.Errorf("%w: encountered moof without preceding mdat", ErrInvalidFMP4)
		}
		if h.boxType == "mdat" {
			if _, err := w.Write(h.rawHeader); err != nil {
				return err
			}
			if h.payloadSize < 0 {
				_, err = io.CopyBuffer(w, s.r, copyBuf)
				return err
			}
			if h.payloadSize > 0 {
				n, err := io.CopyBuffer(w, io.LimitReader(s.r, h.payloadSize), copyBuf)
				if err != nil {
					return err
				}
				if n != h.payloadSize {
					return fmt.Errorf("%w: truncated mdat payload (%d/%d bytes): %w", ErrInvalidFMP4, n, h.payloadSize, io.ErrUnexpectedEOF)
				}
			}
			return nil
		}
		if err := skipFMP4BoxPayload(s.r, h); err != nil {
			return err
		}
	}
}

type fmp4MuxSession struct {
	initSegment []byte
	video       *fmp4TrackStream
	audio       *fmp4TrackStream
}

// MuxFMP4 streams and losslessly interleaves separate fragmented MP4 (fMP4 / DASH .m4s)
// video and audio streams into a standard two-track MP4 written to dst with O(single-fragment)
// memory overhead and zero transcoding.
func MuxFMP4(ctx context.Context, videoSrc, audioSrc io.Reader, dst io.Writer) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if videoSrc == nil || audioSrc == nil || dst == nil {
		return fmt.Errorf("%w: nil video reader, audio reader, or destination writer", ErrInvalidFMP4)
	}
	session, err := prepareFMP4Mux(ctx, videoSrc, audioSrc)
	if err != nil {
		return err
	}
	return session.streamTo(ctx, dst)
}

// MuxFMP4Files muxes separate local fMP4 video and audio files into outputPath atomically
// via a same-directory temporary file, fsync, and rename. On error or context cancellation,
// any partial temporary file is removed and outputPath is left untouched.
func MuxFMP4Files(ctx context.Context, videoPath, audioPath, outputPath string) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if videoPath == "" || audioPath == "" || outputPath == "" {
		return fmt.Errorf("%w: videoPath, audioPath, and outputPath are required", ErrInvalidFMP4)
	}

	vf, err := os.Open(videoPath)
	if err != nil {
		return fmt.Errorf("open video fmp4: %w", err)
	}
	defer vf.Close()

	af, err := os.Open(audioPath)
	if err != nil {
		return fmt.Errorf("open audio fmp4: %w", err)
	}
	defer af.Close()

	outDir := filepath.Dir(outputPath)
	if err := os.MkdirAll(outDir, 0o755); err != nil {
		return fmt.Errorf("create output directory: %w", err)
	}

	tmpFile, err := os.CreateTemp(outDir, ".omniclip_mux_*.tmp")
	if err != nil {
		return fmt.Errorf("create temp mux file: %w", err)
	}
	tmpPath := tmpFile.Name()
	cleanupTmp := func() {
		_ = tmpFile.Close()
		_ = os.Remove(tmpPath)
	}

	bufOut := bufio.NewWriterSize(tmpFile, muxFileIOBufSize)
	err = MuxFMP4(
		ctx,
		bufio.NewReaderSize(vf, muxFileIOBufSize),
		bufio.NewReaderSize(af, muxFileIOBufSize),
		bufOut,
	)
	if err != nil {
		cleanupTmp()
		return err
	}
	if err := bufOut.Flush(); err != nil {
		cleanupTmp()
		return fmt.Errorf("flush mux output: %w", err)
	}
	if err := tmpFile.Sync(); err != nil {
		cleanupTmp()
		return fmt.Errorf("sync mux output: %w", err)
	}
	if err := tmpFile.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return fmt.Errorf("close mux output: %w", err)
	}
	if err := ctx.Err(); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	if err := renameMuxFileAtomic(tmpPath, outputPath); err != nil {
		_ = os.Remove(tmpPath)
		return fmt.Errorf("commit mux output: %w", err)
	}
	return nil
}

func renameMuxFileAtomic(src, dst string) error {
	err := os.Rename(src, dst)
	if err == nil || runtime.GOOS != "windows" {
		return err
	}
	for attempt := 1; attempt <= 4; attempt++ {
		time.Sleep(time.Duration(attempt) * 20 * time.Millisecond)
		if err = os.Rename(src, dst); err == nil {
			return nil
		}
	}
	return err
}

// prepareFMP4Mux reads and merges the initialization segments (`ftyp` + `moov`) from separate
// fragmented MP4 video and audio streams before any HTTP response headers are committed.
func prepareFMP4Mux(ctx context.Context, videoR, audioR io.Reader) (*fmp4MuxSession, error) {
	vid, err := openFMP4TrackStream(ctx, videoR, 1)
	if err != nil {
		return nil, fmt.Errorf("video init: %w", err)
	}
	aud, err := openFMP4TrackStream(ctx, audioR, 2)
	if err != nil {
		return nil, fmt.Errorf("audio init: %w", err)
	}

	mergedMoov, vTS, aTS, err := mergeFMP4Moov(vid.moov, aud.moov)
	if err != nil {
		return nil, err
	}
	vid.timescale = vTS
	aud.timescale = aTS

	if len(vid.curMoof) > 0 {
		t, hasTFDT, err := extractMoofDecodeTimeSec(vid.curMoof, vid.timescale)
		if err != nil {
			return nil, err
		}
		if hasTFDT {
			vid.curTime = t
		}
	}
	if len(aud.curMoof) > 0 {
		t, hasTFDT, err := extractMoofDecodeTimeSec(aud.curMoof, aud.timescale)
		if err != nil {
			return nil, err
		}
		if hasTFDT {
			aud.curTime = t
		}
	}

	ftyp := vid.ftyp
	if len(ftyp) == 0 {
		ftyp = buildDefaultFMP4Ftyp()
	}
	initSeg := make([]byte, 0, len(ftyp)+len(mergedMoov))
	initSeg = append(initSeg, ftyp...)
	initSeg = append(initSeg, mergedMoov...)

	return &fmp4MuxSession{
		initSegment: initSeg,
		video:       vid,
		audio:       aud,
	}, nil
}

// streamTo writes the merged initialization segment followed by time-interleaved video and audio
// `moof+mdat` fragments with O(single-fragment) memory overhead and zero transcoding.
func (m *fmp4MuxSession) streamTo(ctx context.Context, w io.Writer) error {
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return err
		}
	}
	if _, err := w.Write(m.initSegment); err != nil {
		return err
	}

	bufPtr := copyBufPool.Get().(*[]byte)
	defer copyBufPool.Put(bufPtr)
	copyBuf := *bufPtr

	var seq uint32 = 1
	for !m.video.eof || !m.audio.eof {
		if ctx != nil {
			if err := ctx.Err(); err != nil {
				return err
			}
		}
		pickVideo := false
		switch {
		case m.video.eof:
			pickVideo = false
		case m.audio.eof:
			pickVideo = true
		default:
			pickVideo = m.video.curTime <= m.audio.curTime
		}

		var chosen *fmp4TrackStream
		if pickVideo {
			chosen = m.video
		} else {
			chosen = m.audio
		}

		if err := chosen.writeCurrentFragment(ctx, w, seq, copyBuf); err != nil {
			return err
		}
		seq++
		if err := chosen.advanceToNextMoof(ctx); err != nil {
			return err
		}
	}
	return nil
}

func buildDefaultFMP4Ftyp() []byte {
	var b bytes.Buffer
	b.Write([]byte{0, 0, 0, 24})
	b.WriteString("ftyp")
	b.WriteString("iso5")
	b.Write([]byte{0, 0, 2, 0})
	b.WriteString("iso5")
	b.WriteString("mp41")
	return b.Bytes()
}

type childBoxSlice struct {
	boxType string
	raw     []byte
	hdrLen  int
}

func iterChildBoxes(container []byte) ([]childBoxSlice, error) {
	hdrLen, err := boxHeaderLen(container)
	if err != nil {
		return nil, err
	}
	return iterBoxesSlice(container[hdrLen:])
}

func iterBoxesSlice(data []byte) ([]childBoxSlice, error) {
	var out []childBoxSlice
	off := 0
	for off < len(data) {
		if off+8 > len(data) {
			return nil, fmt.Errorf("%w: truncated child box header", ErrInvalidFMP4)
		}
		sz := int(binary.BigEndian.Uint32(data[off : off+4]))
		bt := string(data[off+4 : off+8])
		chHdr := 8
		if sz == 1 {
			if off+16 > len(data) {
				return nil, fmt.Errorf("%w: truncated 64-bit child box header", ErrInvalidFMP4)
			}
			sz64 := binary.BigEndian.Uint64(data[off+8 : off+16])
			if sz64 < 16 || sz64 > uint64(len(data)-off) {
				return nil, fmt.Errorf("%w: invalid 64-bit child box size", ErrInvalidFMP4)
			}
			sz = int(sz64)
			chHdr = 16
		} else if sz == 0 {
			sz = len(data) - off
		}
		if sz < chHdr || off+sz > len(data) {
			return nil, fmt.Errorf("%w: invalid child box %q size %d", ErrInvalidFMP4, bt, sz)
		}
		out = append(out, childBoxSlice{
			boxType: bt,
			raw:     data[off : off+sz],
			hdrLen:  chHdr,
		})
		off += sz
	}
	return out, nil
}

func boxHeaderLen(box []byte) (int, error) {
	if len(box) < 8 {
		return 0, fmt.Errorf("%w: box shorter than 8 bytes", ErrInvalidFMP4)
	}
	sz := binary.BigEndian.Uint32(box[0:4])
	if sz == 1 {
		if len(box) < 16 {
			return 0, fmt.Errorf("%w: 64-bit box shorter than 16 bytes", ErrInvalidFMP4)
		}
		return 16, nil
	}
	return 8, nil
}

func wrapContainerBox(boxType string, children ...[]byte) []byte {
	total := 8
	for _, c := range children {
		total += len(c)
	}
	out := make([]byte, 8, total)
	binary.BigEndian.PutUint32(out[0:4], uint32(total))
	copy(out[4:8], boxType)
	for _, c := range children {
		out = append(out, c...)
	}
	return out
}

func cloneBytes(b []byte) []byte {
	cp := make([]byte, len(b))
	copy(cp, b)
	return cp
}

func buildDefaultTrex(trackID uint32) []byte {
	b := make([]byte, 32)
	binary.BigEndian.PutUint32(b[0:4], 32)
	copy(b[4:8], "trex")
	binary.BigEndian.PutUint32(b[12:16], trackID)
	binary.BigEndian.PutUint32(b[16:20], 1) // default_sample_description_index = 1
	return b
}

func mergeFMP4Moov(videoMoov, audioMoov []byte) (merged []byte, vTimescale, aTimescale uint32, err error) {
	vChildren, err := iterChildBoxes(videoMoov)
	if err != nil {
		return nil, 0, 0, fmt.Errorf("parse video moov: %w", err)
	}
	aChildren, err := iterChildBoxes(audioMoov)
	if err != nil {
		return nil, 0, 0, fmt.Errorf("parse audio moov: %w", err)
	}

	var mvhd, vTrak, aTrak, mehd, vTrex, aTrex []byte

	for _, ch := range vChildren {
		switch ch.boxType {
		case "mvhd":
			mvhd = cloneBytes(ch.raw)
			if len(mvhd) >= ch.hdrLen+100 {
				// Last 4 bytes of mvhd are always next_track_ID.
				binary.BigEndian.PutUint32(mvhd[len(mvhd)-4:], 3)
			}
		case "trak":
			if vTrak == nil {
				vTrak = cloneBytes(ch.raw)
				ts, err := patchTrakIDAndGetTimescale(vTrak, 1)
				if err != nil {
					return nil, 0, 0, fmt.Errorf("video trak: %w", err)
				}
				vTimescale = ts
			}
		case "mvex":
			mvexKids, err := iterChildBoxes(ch.raw)
			if err != nil {
				return nil, 0, 0, err
			}
			for _, mk := range mvexKids {
				switch mk.boxType {
				case "mehd":
					if mehd == nil {
						mehd = cloneBytes(mk.raw)
					}
				case "trex":
					if vTrex == nil && len(mk.raw) >= mk.hdrLen+8 {
						vTrex = cloneBytes(mk.raw)
						binary.BigEndian.PutUint32(vTrex[mk.hdrLen+4:mk.hdrLen+8], 1)
					}
				}
			}
		}
	}

	for _, ch := range aChildren {
		switch ch.boxType {
		case "trak":
			if aTrak == nil {
				aTrak = cloneBytes(ch.raw)
				ts, err := patchTrakIDAndGetTimescale(aTrak, 2)
				if err != nil {
					return nil, 0, 0, fmt.Errorf("audio trak: %w", err)
				}
				aTimescale = ts
			}
		case "mvex":
			mvexKids, err := iterChildBoxes(ch.raw)
			if err != nil {
				return nil, 0, 0, err
			}
			for _, mk := range mvexKids {
				if mk.boxType == "trex" && aTrex == nil && len(mk.raw) >= mk.hdrLen+8 {
					aTrex = cloneBytes(mk.raw)
					binary.BigEndian.PutUint32(aTrex[mk.hdrLen+4:mk.hdrLen+8], 2)
				}
			}
		}
	}

	if mvhd == nil || vTrak == nil || aTrak == nil {
		return nil, 0, 0, fmt.Errorf("%w: missing mvhd or trak in moov", ErrInvalidFMP4)
	}
	if err := validateTrakCodecs(vTrak); err != nil {
		return nil, 0, 0, fmt.Errorf("video trak: %w", err)
	}
	if err := validateTrakCodecs(aTrak); err != nil {
		return nil, 0, 0, fmt.Errorf("audio trak: %w", err)
	}
	if vTrex == nil {
		vTrex = buildDefaultTrex(1)
	}
	if aTrex == nil {
		aTrex = buildDefaultTrex(2)
	}

	var mvexParts [][]byte
	if mehd != nil {
		mvexParts = append(mvexParts, mehd)
	}
	mvexParts = append(mvexParts, vTrex, aTrex)
	mvex := wrapContainerBox("mvex", mvexParts...)

	merged = wrapContainerBox("moov", mvhd, vTrak, aTrak, mvex)
	return merged, vTimescale, aTimescale, nil
}

func validateTrakCodecs(trak []byte) error {
	kids, err := iterChildBoxes(trak)
	if err != nil {
		return err
	}
	for _, ch := range kids {
		if ch.boxType != "mdia" {
			continue
		}
		mdiaKids, err := iterChildBoxes(ch.raw)
		if err != nil {
			return err
		}
		for _, mk := range mdiaKids {
			if mk.boxType != "minf" {
				continue
			}
			minfKids, err := iterChildBoxes(mk.raw)
			if err != nil {
				return err
			}
			for _, ik := range minfKids {
				if ik.boxType != "stbl" {
					continue
				}
				stblKids, err := iterChildBoxes(ik.raw)
				if err != nil {
					return err
				}
				for _, sk := range stblKids {
					if sk.boxType != "stsd" {
						continue
					}
					if len(sk.raw) < sk.hdrLen+8 {
						return fmt.Errorf("%w: truncated stsd box", ErrInvalidFMP4)
					}
					entries, err := iterBoxesSlice(sk.raw[sk.hdrLen+8:])
					if err != nil {
						return err
					}
					for _, e := range entries {
						switch e.boxType {
						case "encv", "enca":
							return fmt.Errorf("%w: DRM-encrypted sample entry %q", ErrUnsupportedFMP4Codec, e.boxType)
						}
					}
				}
			}
		}
	}
	return nil
}

func patchTrakIDAndGetTimescale(trak []byte, newTrackID uint32) (uint32, error) {
	kids, err := iterChildBoxes(trak)
	if err != nil {
		return 0, err
	}
	var timescale uint32
	patchedTKHD := false
	for _, ch := range kids {
		switch ch.boxType {
		case "tkhd":
			p := ch.raw[ch.hdrLen:]
			if len(p) < 20 {
				return 0, fmt.Errorf("%w: truncated tkhd", ErrInvalidFMP4)
			}
			ver := p[0]
			tidOff := 12
			if ver == 1 {
				tidOff = 20
			}
			if len(p) < tidOff+4 {
				return 0, fmt.Errorf("%w: truncated tkhd v%d", ErrInvalidFMP4, ver)
			}
			binary.BigEndian.PutUint32(p[tidOff:tidOff+4], newTrackID)
			patchedTKHD = true
		case "mdia":
			mdiaKids, err := iterChildBoxes(ch.raw)
			if err != nil {
				return 0, err
			}
			for _, mk := range mdiaKids {
				if mk.boxType == "mdhd" {
					p := mk.raw[mk.hdrLen:]
					if len(p) < 20 {
						continue
					}
					ver := p[0]
					tsOff := 12
					if ver == 1 {
						tsOff = 20
					}
					if len(p) >= tsOff+4 {
						timescale = binary.BigEndian.Uint32(p[tsOff : tsOff+4])
					}
				}
			}
		}
	}
	if !patchedTKHD {
		return 0, fmt.Errorf("%w: missing tkhd in trak", ErrInvalidFMP4)
	}
	if timescale == 0 {
		timescale = 1000
	}
	return timescale, nil
}

func extractMoofDecodeTimeSec(moof []byte, timescale uint32) (float64, bool, error) {
	if timescale == 0 {
		timescale = 1000
	}
	kids, err := iterChildBoxes(moof)
	if err != nil {
		return 0, false, err
	}
	for _, ch := range kids {
		if ch.boxType != "traf" {
			continue
		}
		trafKids, err := iterChildBoxes(ch.raw)
		if err != nil {
			return 0, false, err
		}
		for _, tk := range trafKids {
			if tk.boxType == "tfdt" {
				p := tk.raw[tk.hdrLen:]
				if len(p) < 8 {
					continue
				}
				ver := p[0]
				if ver == 1 && len(p) >= 12 {
					return float64(binary.BigEndian.Uint64(p[4:12])) / float64(timescale), true, nil
				}
				return float64(binary.BigEndian.Uint32(p[4:8])) / float64(timescale), true, nil
			}
		}
	}
	return 0, false, nil
}

func patchMoofInPlace(moof []byte, trackID, seqNum uint32) error {
	kids, err := iterChildBoxes(moof)
	if err != nil {
		return err
	}
	for _, ch := range kids {
		switch ch.boxType {
		case "mfhd":
			p := ch.raw[ch.hdrLen:]
			if len(p) >= 8 {
				binary.BigEndian.PutUint32(p[4:8], seqNum)
			}
		case "traf":
			trafKids, err := iterChildBoxes(ch.raw)
			if err != nil {
				return err
			}
			for _, tk := range trafKids {
				if tk.boxType == "tfhd" {
					p := tk.raw[tk.hdrLen:]
					if len(p) < 8 {
						return fmt.Errorf("%w: truncated tfhd", ErrInvalidFMP4)
					}
					flags := uint32(p[1])<<16 | uint32(p[2])<<8 | uint32(p[3])
					if flags&0x000001 != 0 {
						// base-data-offset-present uses absolute file byte offsets incompatible with zero-copy interleaving.
						return fmt.Errorf("%w: unsupported absolute base-data-offset in tfhd", ErrUnsupportedFMP4Codec)
					}
					binary.BigEndian.PutUint32(p[4:8], trackID)
				}
			}
		}
	}
	return nil
}
