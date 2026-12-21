package proxy

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math"
	"math/bits"
	"os"
	"path/filepath"
	"runtime"
	"time"
)

const (
	maxFMP4MetaBoxBytes        = 4 << 20  // 4 MiB ceiling for ftyp/moov/moof metadata boxes
	maxFMP4SkipBoxBytes        = 16 << 20 // 16 MiB ceiling for a single skipped/intervening auxiliary box
	maxFMP4CumulativeSkipBytes = 32 << 20 // 32 MiB ceiling for cumulative skipped/intervening auxiliary boxes
	maxFMP4CumulativeSkipBoxes = 64       // maximum skipped/intervening auxiliary boxes before or between fragments
	muxFileIOBufSize           = 256 << 10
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

func skipFMP4BoxPayloadBounded(r io.Reader, h fmp4BoxHeader, maxSingleBytes, remainingTotalBytes int64) (int64, error) {
	if remainingTotalBytes < h.headerLen {
		return 0, fmt.Errorf("%w: cumulative skipped boxes exceed %d bytes", ErrInvalidFMP4, maxFMP4CumulativeSkipBytes)
	}
	remPayloadBudget := remainingTotalBytes - h.headerLen
	if h.payloadSize == 0 {
		return h.headerLen, nil
	}
	if h.payloadSize < 0 {
		limit := maxSingleBytes
		if remPayloadBudget < limit {
			limit = remPayloadBudget
		}
		n, err := io.CopyN(io.Discard, r, limit+1)
		if errors.Is(err, io.EOF) {
			return h.headerLen + n, nil
		}
		if err != nil {
			return 0, err
		}
		if n > limit {
			return 0, fmt.Errorf("%w: unbounded skipped box %q exceeds %d bytes", ErrInvalidFMP4, h.boxType, limit)
		}
		return h.headerLen + n, nil
	}
	if h.payloadSize > maxSingleBytes {
		return 0, fmt.Errorf("%w: skipped box %q size %d too large", ErrInvalidFMP4, h.boxType, h.payloadSize)
	}
	if h.payloadSize > remPayloadBudget {
		return 0, fmt.Errorf("%w: cumulative skipped boxes exceed %d bytes", ErrInvalidFMP4, maxFMP4CumulativeSkipBytes)
	}
	n, err := io.CopyN(io.Discard, r, h.payloadSize)
	if err != nil {
		if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
			return 0, err
		}
		if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
			return 0, fmt.Errorf("%w: truncated skipped box %q: %w", ErrInvalidFMP4, h.boxType, io.ErrUnexpectedEOF)
		}
		return 0, err
	}
	if n != h.payloadSize {
		return 0, fmt.Errorf("%w: truncated skipped box %q: %w", ErrInvalidFMP4, h.boxType, io.ErrUnexpectedEOF)
	}
	return h.headerLen + n, nil
}

type fmp4TrackStream struct {
	r                io.Reader
	trackID          uint32
	origTrackID      uint32
	timescale        uint32
	defaultSampleDur uint32
	ftyp             []byte
	moov             []byte
	curMoof          []byte
	curTime          float64
	curDur           float64
	totalAuxBytes    int64
	eof              bool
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
	skippedBoxes := 0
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
			if len(ts.moov) > 0 {
				return nil, fmt.Errorf("%w: duplicate moov box", ErrInvalidFMP4)
			}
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
			skippedBoxes++
			if skippedBoxes > maxFMP4CumulativeSkipBoxes {
				return nil, fmt.Errorf("%w: exceeded maximum skipped boxes before moof (%d)", ErrInvalidFMP4, maxFMP4CumulativeSkipBoxes)
			}
			used, err := skipFMP4BoxPayloadBounded(r, h, maxFMP4SkipBoxBytes, maxFMP4CumulativeSkipBytes-ts.totalAuxBytes)
			if err != nil {
				return nil, err
			}
			ts.totalAuxBytes += used
		}
	}
}

func (s *fmp4TrackStream) advanceToNextMoof(ctx context.Context) error {
	nextFallbackTime := s.curTime + s.curDur
	s.curMoof = nil
	s.curDur = 0
	skippedBoxes := 0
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
		switch h.boxType {
		case "moov":
			return fmt.Errorf("%w: duplicate moov box in fragment stream", ErrInvalidFMP4)
		case "moof":
			box, err := readFMP4FullBox(s.r, h, maxFMP4MetaBoxBytes)
			if err != nil {
				return err
			}
			t, hasTFDT, dur, err := extractMoofTimingSec(box, s.origTrackID, s.timescale, s.defaultSampleDur)
			if err != nil {
				return err
			}
			if hasTFDT {
				s.curTime = t
			} else {
				s.curTime = nextFallbackTime
			}
			s.curDur = dur
			s.curMoof = box
			return nil
		default:
			skippedBoxes++
			if skippedBoxes > maxFMP4CumulativeSkipBoxes {
				return fmt.Errorf("%w: exceeded maximum skipped boxes between fragments (%d)", ErrInvalidFMP4, maxFMP4CumulativeSkipBoxes)
			}
			used, err := skipFMP4BoxPayloadBounded(s.r, h, maxFMP4SkipBoxBytes, maxFMP4CumulativeSkipBytes-s.totalAuxBytes)
			if err != nil {
				return err
			}
			s.totalAuxBytes += used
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
	if err := patchMoofInPlace(s.curMoof, s.origTrackID, s.trackID, seqNum); err != nil {
		return err
	}
	if _, err := w.Write(s.curMoof); err != nil {
		return err
	}

	// Stream any bounded intervening auxiliary boxes verbatim (preserving moof-to-mdat trun.data_offset)
	// followed by the paired mdat payload zero-buffering.
	interveningBoxes := 0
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
		switch h.boxType {
		case "moof":
			return fmt.Errorf("%w: encountered moof without preceding mdat", ErrInvalidFMP4)
		case "moov":
			return fmt.Errorf("%w: duplicate moov box between moof and mdat", ErrInvalidFMP4)
		case "ftyp":
			return fmt.Errorf("%w: unexpected ftyp box between moof and mdat", ErrInvalidFMP4)
		case "mdat":
			if h.payloadSize < 0 {
				return fmt.Errorf("%w: unbounded size==0 mdat box cannot be interleaved", ErrUnsupportedFMP4Codec)
			}
			if _, err := w.Write(h.rawHeader); err != nil {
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
		default:
			interveningBoxes++
			if interveningBoxes > maxFMP4CumulativeSkipBoxes {
				return fmt.Errorf("%w: exceeded maximum intervening boxes between moof and mdat (%d)", ErrInvalidFMP4, maxFMP4CumulativeSkipBoxes)
			}
			if h.payloadSize < 0 {
				return fmt.Errorf("%w: unbounded size==0 box %q between moof and mdat", ErrInvalidFMP4, h.boxType)
			}
			if h.payloadSize > maxFMP4SkipBoxBytes {
				return fmt.Errorf("%w: box %q between moof and mdat size %d too large", ErrInvalidFMP4, h.boxType, h.payloadSize)
			}
			if h.headerLen > maxFMP4CumulativeSkipBytes-s.totalAuxBytes || h.payloadSize > maxFMP4CumulativeSkipBytes-s.totalAuxBytes-h.headerLen {
				return fmt.Errorf("%w: cumulative auxiliary boxes exceed %d bytes", ErrInvalidFMP4, maxFMP4CumulativeSkipBytes)
			}
			s.totalAuxBytes += h.headerLen + h.payloadSize
			if _, err := w.Write(h.rawHeader); err != nil {
				return err
			}
			if h.payloadSize > 0 {
				n, err := io.CopyBuffer(w, io.LimitReader(s.r, h.payloadSize), copyBuf)
				if err != nil {
					return err
				}
				if n != h.payloadSize {
					return fmt.Errorf("%w: truncated %q box between moof and mdat (%d/%d bytes): %w", ErrInvalidFMP4, h.boxType, n, h.payloadSize, io.ErrUnexpectedEOF)
				}
			}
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
	defer func() {
		if vf != nil {
			_ = vf.Close()
		}
	}()

	af, err := os.Open(audioPath)
	if err != nil {
		return fmt.Errorf("open audio fmp4: %w", err)
	}
	defer func() {
		if af != nil {
			_ = af.Close()
		}
	}()

	closeInputs := func() {
		if vf != nil {
			_ = vf.Close()
			vf = nil
		}
		if af != nil {
			_ = af.Close()
			af = nil
		}
	}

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
		removeMuxTempFile(tmpPath)
	}

	bufOut := bufio.NewWriterSize(tmpFile, muxFileIOBufSize)
	err = MuxFMP4(
		ctx,
		bufio.NewReaderSize(vf, muxFileIOBufSize),
		bufio.NewReaderSize(af, muxFileIOBufSize),
		bufOut,
	)
	closeInputs()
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
		removeMuxTempFile(tmpPath)
		return fmt.Errorf("close mux output: %w", err)
	}
	if err := ctx.Err(); err != nil {
		removeMuxTempFile(tmpPath)
		return err
	}
	if err := renameMuxFileAtomic(tmpPath, outputPath); err != nil {
		removeMuxTempFile(tmpPath)
		return fmt.Errorf("commit mux output: %w", err)
	}
	return nil
}

func removeMuxTempFile(path string) {
	if path == "" {
		return
	}
	err := os.Remove(path)
	if err == nil || os.IsNotExist(err) || runtime.GOOS != "windows" {
		return
	}
	for attempt := 1; attempt <= 4; attempt++ {
		time.Sleep(time.Duration(attempt) * 20 * time.Millisecond)
		if err = os.Remove(path); err == nil || os.IsNotExist(err) {
			return
		}
	}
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

	meta, err := mergeFMP4Moov(vid.moov, aud.moov)
	if err != nil {
		return nil, err
	}
	vid.origTrackID = meta.vOrigTrackID
	vid.timescale = meta.vTimescale
	vid.defaultSampleDur = meta.vDefaultDur
	aud.origTrackID = meta.aOrigTrackID
	aud.timescale = meta.aTimescale
	aud.defaultSampleDur = meta.aDefaultDur

	if len(vid.curMoof) > 0 {
		t, hasTFDT, dur, err := extractMoofTimingSec(vid.curMoof, vid.origTrackID, vid.timescale, vid.defaultSampleDur)
		if err != nil {
			return nil, fmt.Errorf("video moof: %w", err)
		}
		if hasTFDT {
			vid.curTime = t
		}
		vid.curDur = dur
	}
	if len(aud.curMoof) > 0 {
		t, hasTFDT, dur, err := extractMoofTimingSec(aud.curMoof, aud.origTrackID, aud.timescale, aud.defaultSampleDur)
		if err != nil {
			return nil, fmt.Errorf("audio moof: %w", err)
		}
		if hasTFDT {
			aud.curTime = t
		}
		aud.curDur = dur
	}

	ftyp := vid.ftyp
	if len(ftyp) == 0 {
		ftyp = buildDefaultFMP4Ftyp()
	}
	initSeg := make([]byte, 0, len(ftyp)+len(meta.moov))
	initSeg = append(initSeg, ftyp...)
	initSeg = append(initSeg, meta.moov...)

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
		rem := len(data) - off
		if rem < 8 {
			return nil, fmt.Errorf("%w: truncated child box header", ErrInvalidFMP4)
		}
		sz32 := binary.BigEndian.Uint32(data[off : off+4])
		bt := string(data[off+4 : off+8])
		var sz int
		chHdr := 8
		switch sz32 {
		case 1:
			if rem < 16 {
				return nil, fmt.Errorf("%w: truncated 64-bit child box header", ErrInvalidFMP4)
			}
			sz64 := binary.BigEndian.Uint64(data[off+8 : off+16])
			if sz64 < 16 || sz64 > uint64(rem) {
				return nil, fmt.Errorf("%w: invalid 64-bit child box size", ErrInvalidFMP4)
			}
			sz = int(sz64)
			chHdr = 16
		case 0:
			sz = rem
		default:
			if uint64(sz32) < 8 || uint64(sz32) > uint64(rem) {
				return nil, fmt.Errorf("%w: invalid child box %q size %d", ErrInvalidFMP4, bt, sz32)
			}
			sz = int(sz32)
		}
		if sz < chHdr || sz > len(data)-off {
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

type mergedMoovMeta struct {
	moov         []byte
	vOrigTrackID uint32
	aOrigTrackID uint32
	vTimescale   uint32
	aTimescale   uint32
	vDefaultDur  uint32
	aDefaultDur  uint32
}

func mergeFMP4Moov(videoMoov, audioMoov []byte) (mergedMoovMeta, error) {
	vChildren, err := iterChildBoxes(videoMoov)
	if err != nil {
		return mergedMoovMeta{}, fmt.Errorf("parse video moov: %w", err)
	}
	aChildren, err := iterChildBoxes(audioMoov)
	if err != nil {
		return mergedMoovMeta{}, fmt.Errorf("parse audio moov: %w", err)
	}

	var (
		mvhd, vTrak, aTrak, mehd, vTrex, aTrex []byte
		vMvexList, aMvexList                   []childBoxSlice
		vOrigID, aOrigID                       uint32
		vTimescale, aTimescale                 uint32
		vMvhdTS, aMvhdTS                       uint32
		sawAMvhd                               bool
		vDefaultDur, aDefaultDur               uint32
	)

	for _, ch := range vChildren {
		switch ch.boxType {
		case "mvhd":
			if mvhd != nil {
				return mergedMoovMeta{}, fmt.Errorf("%w: duplicate mvhd in video moov", ErrInvalidFMP4)
			}
			ts, err := extractMvhdTimescale(ch.raw, ch.hdrLen)
			if err != nil {
				return mergedMoovMeta{}, fmt.Errorf("video mvhd: %w", err)
			}
			vMvhdTS = ts
			mvhd = cloneBytes(ch.raw)
			// Last 4 bytes of valid mvhd (v0 100B or v1 112B body) are next_track_ID.
			binary.BigEndian.PutUint32(mvhd[len(mvhd)-4:], 3)
		case "trak":
			if vTrak != nil {
				return mergedMoovMeta{}, fmt.Errorf("%w: multi-track video input is not supported", ErrUnsupportedFMP4Codec)
			}
			vTrak = cloneBytes(ch.raw)
			origID, ts, err := patchTrakIDAndGetTimescale(vTrak, 1, "vide")
			if err != nil {
				return mergedMoovMeta{}, fmt.Errorf("video trak: %w", err)
			}
			vOrigID = origID
			vTimescale = ts
		case "mvex":
			vMvexList = append(vMvexList, ch)
		}
	}

	for _, ch := range aChildren {
		switch ch.boxType {
		case "mvhd":
			if sawAMvhd {
				return mergedMoovMeta{}, fmt.Errorf("%w: duplicate mvhd in audio moov", ErrInvalidFMP4)
			}
			ts, err := extractMvhdTimescale(ch.raw, ch.hdrLen)
			if err != nil {
				return mergedMoovMeta{}, fmt.Errorf("audio mvhd: %w", err)
			}
			aMvhdTS = ts
			sawAMvhd = true
		case "trak":
			if aTrak != nil {
				return mergedMoovMeta{}, fmt.Errorf("%w: multi-track audio input is not supported", ErrUnsupportedFMP4Codec)
			}
			aTrak = cloneBytes(ch.raw)
			origID, ts, err := patchTrakIDAndGetTimescale(aTrak, 2, "soun")
			if err != nil {
				return mergedMoovMeta{}, fmt.Errorf("audio trak: %w", err)
			}
			aOrigID = origID
			aTimescale = ts
		case "mvex":
			aMvexList = append(aMvexList, ch)
		}
	}

	if mvhd == nil || !sawAMvhd || vTrak == nil || aTrak == nil {
		return mergedMoovMeta{}, fmt.Errorf("%w: missing mvhd or trak in moov", ErrInvalidFMP4)
	}

	for _, mv := range vMvexList {
		mvexKids, err := iterChildBoxes(mv.raw)
		if err != nil {
			return mergedMoovMeta{}, err
		}
		for _, mk := range mvexKids {
			switch mk.boxType {
			case "mehd":
				if mehd == nil {
					mehd = cloneBytes(mk.raw)
				}
			case "trex":
				p := mk.raw[mk.hdrLen:]
				if len(p) < 24 {
					return mergedMoovMeta{}, fmt.Errorf("%w: truncated video trex", ErrInvalidFMP4)
				}
				if vTrex == nil && binary.BigEndian.Uint32(p[4:8]) == vOrigID {
					vDefaultDur = binary.BigEndian.Uint32(p[12:16])
					vTrex = cloneBytes(mk.raw)
					binary.BigEndian.PutUint32(vTrex[mk.hdrLen+4:mk.hdrLen+8], 1)
				}
			}
		}
	}

	for _, mv := range aMvexList {
		mvexKids, err := iterChildBoxes(mv.raw)
		if err != nil {
			return mergedMoovMeta{}, err
		}
		for _, mk := range mvexKids {
			if mk.boxType == "trex" {
				p := mk.raw[mk.hdrLen:]
				if len(p) < 24 {
					return mergedMoovMeta{}, fmt.Errorf("%w: truncated audio trex", ErrInvalidFMP4)
				}
				if aTrex == nil && binary.BigEndian.Uint32(p[4:8]) == aOrigID {
					aDefaultDur = binary.BigEndian.Uint32(p[12:16])
					aTrex = cloneBytes(mk.raw)
					binary.BigEndian.PutUint32(aTrex[mk.hdrLen+4:mk.hdrLen+8], 2)
				}
			}
		}
	}

	if err := rescaleTrakMovieDurations(aTrak, aMvhdTS, vMvhdTS); err != nil {
		return mergedMoovMeta{}, fmt.Errorf("audio trak rescale: %w", err)
	}
	if err := validateTrakCodecs(vTrak); err != nil {
		return mergedMoovMeta{}, fmt.Errorf("video trak: %w", err)
	}
	if err := validateTrakCodecs(aTrak); err != nil {
		return mergedMoovMeta{}, fmt.Errorf("audio trak: %w", err)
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

	merged := wrapContainerBox("moov", mvhd, vTrak, aTrak, mvex)
	return mergedMoovMeta{
		moov:         merged,
		vOrigTrackID: vOrigID,
		aOrigTrackID: aOrigID,
		vTimescale:   vTimescale,
		aTimescale:   aTimescale,
		vDefaultDur:  vDefaultDur,
		aDefaultDur:  aDefaultDur,
	}, nil
}

func extractMvhdTimescale(raw []byte, hdrLen int) (uint32, error) {
	p := raw[hdrLen:]
	if len(p) < 20 {
		return 0, fmt.Errorf("%w: truncated mvhd", ErrInvalidFMP4)
	}
	ver := p[0]
	var ts uint32
	switch ver {
	case 0:
		if len(p) < 100 {
			return 0, fmt.Errorf("%w: truncated mvhd v0", ErrInvalidFMP4)
		}
		ts = binary.BigEndian.Uint32(p[12:16])
	case 1:
		if len(p) < 112 {
			return 0, fmt.Errorf("%w: truncated mvhd v1", ErrInvalidFMP4)
		}
		ts = binary.BigEndian.Uint32(p[20:24])
	default:
		return 0, fmt.Errorf("%w: unsupported mvhd version %d", ErrInvalidFMP4, ver)
	}
	if ts == 0 {
		return 0, fmt.Errorf("%w: mvhd timescale is zero", ErrInvalidFMP4)
	}
	return ts, nil
}

func rescaleDuration64(dur uint64, srcTS, dstTS uint32) (uint64, bool) {
	if dur == 0 || srcTS == 0 || dstTS == 0 || srcTS == dstTS {
		return dur, true
	}
	q := dur / uint64(srcTS)
	r := dur % uint64(srcTS)
	hi, lo := bits.Mul64(q, uint64(dstTS))
	if hi != 0 {
		return 0, false
	}
	remScaled := (r*uint64(dstTS) + uint64(srcTS)/2) / uint64(srcTS)
	sum, carry := bits.Add64(lo, remScaled, 0)
	if carry != 0 {
		return 0, false
	}
	return sum, true
}

func rescaleTrakMovieDurations(trak []byte, srcMvhdTS, dstMvhdTS uint32) error {
	kids, err := iterChildBoxes(trak)
	if err != nil {
		return err
	}
	doScale := srcMvhdTS != 0 && dstMvhdTS != 0 && srcMvhdTS != dstMvhdTS
	for _, ch := range kids {
		switch ch.boxType {
		case "tkhd":
			if !doScale {
				continue
			}
			p := ch.raw[ch.hdrLen:]
			switch p[0] {
			case 0:
				if len(p) >= 24 {
					d := binary.BigEndian.Uint32(p[20:24])
					if d != 0 && d != math.MaxUint32 {
						scaled, ok := rescaleDuration64(uint64(d), srcMvhdTS, dstMvhdTS)
						if !ok || scaled >= math.MaxUint32 {
							binary.BigEndian.PutUint32(p[20:24], math.MaxUint32)
						} else {
							binary.BigEndian.PutUint32(p[20:24], uint32(scaled))
						}
					}
				}
			case 1:
				if len(p) >= 36 {
					d := binary.BigEndian.Uint64(p[28:36])
					if d != 0 && d != math.MaxUint64 {
						scaled, ok := rescaleDuration64(d, srcMvhdTS, dstMvhdTS)
						if !ok {
							binary.BigEndian.PutUint64(p[28:36], math.MaxUint64)
						} else {
							binary.BigEndian.PutUint64(p[28:36], scaled)
						}
					}
				}
			}
		case "edts":
			edtsKids, err := iterChildBoxes(ch.raw)
			if err != nil {
				return err
			}
			for _, ek := range edtsKids {
				if ek.boxType != "elst" {
					continue
				}
				p := ek.raw[ek.hdrLen:]
				if len(p) < 8 {
					return fmt.Errorf("%w: truncated elst box", ErrInvalidFMP4)
				}
				ver := p[0]
				entryCount := binary.BigEndian.Uint32(p[4:8])
				var entrySize uint64
				switch ver {
				case 0:
					entrySize = 12
				case 1:
					entrySize = 20
				default:
					return fmt.Errorf("%w: unsupported elst version %d", ErrInvalidFMP4, ver)
				}
				if uint64(entryCount)*entrySize > uint64(len(p)-8) {
					return fmt.Errorf("%w: truncated elst entries", ErrInvalidFMP4)
				}
				if !doScale {
					continue
				}
				off := 8
				for i := uint32(0); i < entryCount; i++ {
					if ver == 0 {
						d := binary.BigEndian.Uint32(p[off : off+4])
						if d != 0 && d != math.MaxUint32 {
							scaled, ok := rescaleDuration64(uint64(d), srcMvhdTS, dstMvhdTS)
							if !ok || scaled >= math.MaxUint32 {
								binary.BigEndian.PutUint32(p[off:off+4], math.MaxUint32)
							} else {
								binary.BigEndian.PutUint32(p[off:off+4], uint32(scaled))
							}
						}
						off += 12
					} else {
						d := binary.BigEndian.Uint64(p[off : off+8])
						if d != 0 && d != math.MaxUint64 {
							scaled, ok := rescaleDuration64(d, srcMvhdTS, dstMvhdTS)
							if !ok {
								binary.BigEndian.PutUint64(p[off:off+8], math.MaxUint64)
							} else {
								binary.BigEndian.PutUint64(p[off:off+8], scaled)
							}
						}
						off += 20
					}
				}
			}
		}
	}
	return nil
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

func patchTrakIDAndGetTimescale(trak []byte, newTrackID uint32, expectedHandler string) (origTrackID, timescale uint32, err error) {
	kids, err := iterChildBoxes(trak)
	if err != nil {
		return 0, 0, err
	}
	patchedTKHD := false
	sawMDHD := false
	for _, ch := range kids {
		switch ch.boxType {
		case "tkhd":
			p := ch.raw[ch.hdrLen:]
			if len(p) < 24 {
				return 0, 0, fmt.Errorf("%w: truncated tkhd", ErrInvalidFMP4)
			}
			ver := p[0]
			var tidOff, minLen int
			switch ver {
			case 0:
				tidOff = 12
				minLen = 24
			case 1:
				tidOff = 20
				minLen = 36
			default:
				return 0, 0, fmt.Errorf("%w: unsupported tkhd version %d", ErrInvalidFMP4, ver)
			}
			if len(p) < minLen {
				return 0, 0, fmt.Errorf("%w: truncated tkhd v%d", ErrInvalidFMP4, ver)
			}
			origTrackID = binary.BigEndian.Uint32(p[tidOff : tidOff+4])
			if origTrackID == 0 {
				return 0, 0, fmt.Errorf("%w: tkhd track_ID is zero", ErrInvalidFMP4)
			}
			binary.BigEndian.PutUint32(p[tidOff:tidOff+4], newTrackID)
			patchedTKHD = true
		case "mdia":
			mdiaKids, err := iterChildBoxes(ch.raw)
			if err != nil {
				return 0, 0, err
			}
			for _, mk := range mdiaKids {
				switch mk.boxType {
				case "mdhd":
					p := mk.raw[mk.hdrLen:]
					if len(p) < 16 {
						return 0, 0, fmt.Errorf("%w: truncated mdhd", ErrInvalidFMP4)
					}
					ver := p[0]
					var tsOff int
					switch ver {
					case 0:
						tsOff = 12
					case 1:
						tsOff = 20
					default:
						return 0, 0, fmt.Errorf("%w: unsupported mdhd version %d", ErrInvalidFMP4, ver)
					}
					if len(p) < tsOff+4 {
						return 0, 0, fmt.Errorf("%w: truncated mdhd v%d", ErrInvalidFMP4, ver)
					}
					timescale = binary.BigEndian.Uint32(p[tsOff : tsOff+4])
					sawMDHD = true
				case "hdlr":
					p := mk.raw[mk.hdrLen:]
					if len(p) < 12 {
						return 0, 0, fmt.Errorf("%w: truncated hdlr", ErrInvalidFMP4)
					}
					handlerType := string(p[8:12])
					if expectedHandler != "" && handlerType != expectedHandler {
						return 0, 0, fmt.Errorf("%w: expected %q handler in trak, got %q", ErrUnsupportedFMP4Codec, expectedHandler, handlerType)
					}
				}
			}
		}
	}
	if !patchedTKHD {
		return 0, 0, fmt.Errorf("%w: missing tkhd in trak", ErrInvalidFMP4)
	}
	if !sawMDHD || timescale == 0 {
		return 0, 0, fmt.Errorf("%w: missing mdhd or zero timescale in trak", ErrInvalidFMP4)
	}
	return origTrackID, timescale, nil
}

func extractMoofTimingSec(moof []byte, expectedTrackID, timescale, defaultSampleDur uint32) (decodeTimeSec float64, hasTFDT bool, durationSec float64, err error) {
	if timescale == 0 {
		return 0, false, 0, fmt.Errorf("%w: track timescale is zero", ErrInvalidFMP4)
	}
	kids, err := iterChildBoxes(moof)
	if err != nil {
		return 0, false, 0, err
	}
	trafCount := 0
	var (
		decodeTicks   uint64
		totalDurTicks uint64
	)
	for _, ch := range kids {
		if ch.boxType != "traf" {
			continue
		}
		trafCount++
		if trafCount > 1 {
			return 0, false, 0, fmt.Errorf("%w: multi-traf moof is not supported", ErrUnsupportedFMP4Codec)
		}
		trafKids, err := iterChildBoxes(ch.raw)
		if err != nil {
			return 0, false, 0, err
		}

		sawTFHD := false
		fallbackDur := defaultSampleDur
		for _, tk := range trafKids {
			switch tk.boxType {
			case "tfhd":
				p := tk.raw[tk.hdrLen:]
				if len(p) < 8 {
					return 0, false, 0, fmt.Errorf("%w: truncated tfhd", ErrInvalidFMP4)
				}
				flags := uint32(p[1])<<16 | uint32(p[2])<<8 | uint32(p[3])
				if flags&0x000001 != 0 {
					return 0, false, 0, fmt.Errorf("%w: unsupported absolute base-data-offset in tfhd", ErrUnsupportedFMP4Codec)
				}
				tid := binary.BigEndian.Uint32(p[4:8])
				if expectedTrackID != 0 && tid != expectedTrackID {
					return 0, false, 0, fmt.Errorf("%w: moof tfhd track_ID %d does not match init track_ID %d", ErrInvalidFMP4, tid, expectedTrackID)
				}
				off := 8
				if flags&0x000002 != 0 {
					off += 4
				}
				if flags&0x000008 != 0 {
					if len(p)-off < 4 {
						return 0, false, 0, fmt.Errorf("%w: truncated tfhd default_sample_duration", ErrInvalidFMP4)
					}
					fallbackDur = binary.BigEndian.Uint32(p[off : off+4])
					off += 4
				}
				if flags&0x000010 != 0 {
					off += 4
				}
				if flags&0x000020 != 0 {
					off += 4
				}
				if off > len(p) {
					return 0, false, 0, fmt.Errorf("%w: truncated tfhd optional fields", ErrInvalidFMP4)
				}
				sawTFHD = true
			case "tfdt":
				p := tk.raw[tk.hdrLen:]
				if len(p) < 8 {
					return 0, false, 0, fmt.Errorf("%w: truncated tfdt", ErrInvalidFMP4)
				}
				switch p[0] {
				case 0:
					decodeTicks = uint64(binary.BigEndian.Uint32(p[4:8]))
					hasTFDT = true
				case 1:
					if len(p) < 12 {
						return 0, false, 0, fmt.Errorf("%w: truncated tfdt v1", ErrInvalidFMP4)
					}
					decodeTicks = binary.BigEndian.Uint64(p[4:12])
					hasTFDT = true
				default:
					return 0, false, 0, fmt.Errorf("%w: unsupported tfdt version %d", ErrInvalidFMP4, p[0])
				}
			}
		}
		if !sawTFHD {
			return 0, false, 0, fmt.Errorf("%w: missing tfhd in traf", ErrInvalidFMP4)
		}

		for _, tk := range trafKids {
			if tk.boxType != "trun" {
				continue
			}
			p := tk.raw[tk.hdrLen:]
			if len(p) < 8 {
				return 0, false, 0, fmt.Errorf("%w: truncated trun", ErrInvalidFMP4)
			}
			flags := uint32(p[1])<<16 | uint32(p[2])<<8 | uint32(p[3])
			sampleCount := binary.BigEndian.Uint32(p[4:8])
			off := 8
			if flags&0x000001 != 0 {
				off += 4
			}
			if flags&0x000004 != 0 {
				off += 4
			}
			if off > len(p) {
				return 0, false, 0, fmt.Errorf("%w: truncated trun header", ErrInvalidFMP4)
			}
			hasSampleDur := (flags & 0x000100) != 0
			stride := 0
			if hasSampleDur {
				stride += 4
			}
			if flags&0x000200 != 0 {
				stride += 4
			}
			if flags&0x000400 != 0 {
				stride += 4
			}
			if flags&0x000800 != 0 {
				stride += 4
			}
			if stride > 0 && uint64(sampleCount)*uint64(stride) > uint64(len(p)-off) {
				return 0, false, 0, fmt.Errorf("%w: truncated trun sample table", ErrInvalidFMP4)
			}
			if hasSampleDur {
				for i := uint32(0); i < sampleCount; i++ {
					d := binary.BigEndian.Uint32(p[off : off+4])
					if d == 0 {
						d = fallbackDur
					}
					totalDurTicks += uint64(d)
					off += stride
				}
			} else {
				totalDurTicks += uint64(sampleCount) * uint64(fallbackDur)
			}
		}
	}
	if trafCount == 0 {
		return 0, false, 0, fmt.Errorf("%w: moof missing traf", ErrInvalidFMP4)
	}
	return float64(decodeTicks) / float64(timescale), hasTFDT, float64(totalDurTicks) / float64(timescale), nil
}

func patchMoofInPlace(moof []byte, expectedOrigTrackID, newTrackID, seqNum uint32) error {
	kids, err := iterChildBoxes(moof)
	if err != nil {
		return err
	}
	trafCount := 0
	for _, ch := range kids {
		switch ch.boxType {
		case "mfhd":
			p := ch.raw[ch.hdrLen:]
			if len(p) >= 8 {
				binary.BigEndian.PutUint32(p[4:8], seqNum)
			}
		case "traf":
			trafCount++
			if trafCount > 1 {
				return fmt.Errorf("%w: multi-traf moof is not supported", ErrUnsupportedFMP4Codec)
			}
			trafKids, err := iterChildBoxes(ch.raw)
			if err != nil {
				return err
			}
			sawTFHD := false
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
					tid := binary.BigEndian.Uint32(p[4:8])
					if expectedOrigTrackID != 0 && tid != expectedOrigTrackID {
						return fmt.Errorf("%w: moof tfhd track_ID %d does not match init track_ID %d", ErrInvalidFMP4, tid, expectedOrigTrackID)
					}
					binary.BigEndian.PutUint32(p[4:8], newTrackID)
					sawTFHD = true
				}
			}
			if !sawTFHD {
				return fmt.Errorf("%w: missing tfhd in traf", ErrInvalidFMP4)
			}
		}
	}
	if trafCount == 0 {
		return fmt.Errorf("%w: moof missing traf", ErrInvalidFMP4)
	}
	return nil
}
