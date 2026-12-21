package bilibili

import (
	"context"
	"crypto/md5"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

var (
	// ErrInvalidContentRange indicates a 206 response had a missing, malformed, or offset-mismatched Content-Range header.
	ErrInvalidContentRange = errors.New("bilibili download: invalid or mismatched 206 Content-Range")
	// ErrRemoteSizeChanged indicates the upstream object's total length changed from the persisted transfer state.
	ErrRemoteSizeChanged = errors.New("bilibili download: remote file size changed")
	// ErrETagMismatch indicates a chunk returned a conflicting 32-hex MD5 ETag mid-download.
	ErrETagMismatch = errors.New("bilibili download: ETag MD5 mismatch across chunks")
	// ErrMD5ChecksumMismatch indicates the completed file's MD5 digest does not match the expected ETag MD5.
	ErrMD5ChecksumMismatch = errors.New("bilibili download: downloaded file MD5 mismatch")
)

// SpeedLimiter implements a thread-safe token-bucket byte rate limiter that honors context cancellation.
type SpeedLimiter struct {
	mu           sync.Mutex
	ratePerSec   float64
	burst        float64
	tokens       float64
	lastRefillAt time.Time
	now          func() time.Time
}

// NewSpeedLimiter constructs a SpeedLimiter for bytesPerSec (<= 0 disables throttling).
func NewSpeedLimiter(bytesPerSec int64) *SpeedLimiter {
	return newSpeedLimiterWithClock(bytesPerSec, time.Now)
}

func newSpeedLimiterWithClock(bytesPerSec int64, nowFn func() time.Time) *SpeedLimiter {
	if nowFn == nil {
		nowFn = time.Now
	}
	sl := &SpeedLimiter{now: nowFn}
	sl.SetRateBytesPerSec(bytesPerSec)
	return sl
}

// SetRateBytesPerSec updates the rate limit in bytes per second (<= 0 disables throttling).
func (l *SpeedLimiter) SetRateBytesPerSec(bytesPerSec int64) {
	if l == nil {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if bytesPerSec <= 0 {
		l.ratePerSec = 0
		l.burst = 0
		l.tokens = 0
		l.lastRefillAt = time.Time{}
		return
	}
	rate := float64(bytesPerSec)
	burst := math.Max(rate/4.0, 16*1024)
	if burst > rate {
		burst = rate
	}
	if burst < 1024 {
		burst = 1024
	}
	l.ratePerSec = rate
	l.burst = burst
	l.tokens = burst
	l.lastRefillAt = l.now()
}

// WaitN blocks until n bytes of token budget are available or ctx is canceled.
func (l *SpeedLimiter) WaitN(ctx context.Context, n int) error {
	if l == nil || n <= 0 {
		return nil
	}
	remaining := float64(n)
	for remaining > 0 {
		if ctx != nil {
			if err := ctx.Err(); err != nil {
				return err
			}
		}

		l.mu.Lock()
		if l.ratePerSec <= 0 {
			l.mu.Unlock()
			return nil
		}
		now := l.now()
		if l.lastRefillAt.IsZero() {
			l.lastRefillAt = now
		} else if elapsed := now.Sub(l.lastRefillAt).Seconds(); elapsed > 0 {
			l.tokens += elapsed * l.ratePerSec
			if l.tokens > l.burst {
				l.tokens = l.burst
			}
			l.lastRefillAt = now
		}

		take := remaining
		if take > l.burst {
			take = l.burst
		}
		if l.tokens >= take {
			l.tokens -= take
			remaining -= take
			l.mu.Unlock()
			continue
		}

		deficit := take - l.tokens
		waitSec := deficit / l.ratePerSec
		waitDur := time.Duration(math.Ceil(waitSec * float64(time.Second)))
		if waitDur < time.Millisecond {
			waitDur = time.Millisecond
		}
		l.mu.Unlock()

		timer := time.NewTimer(waitDur)
		if ctx != nil {
			select {
			case <-ctx.Done():
				if !timer.Stop() {
					select {
					case <-timer.C:
					default:
					}
				}
				return ctx.Err()
			case <-timer.C:
			}
		} else {
			<-timer.C
		}
	}
	return nil
}

// verifyContentRange206 strictly parses and validates a 206 Partial Content `Content-Range` header.
// Expected format: `bytes <start>-<end>/<total>` where start == expectedStart and (if expectedTotal > 0) total == expectedTotal.
func verifyContentRange206(headerVal string, expectedStart, expectedTotal int64) (start, end, total int64, err error) {
	raw := strings.TrimSpace(headerVal)
	if raw == "" {
		return 0, 0, 0, fmt.Errorf("%w: empty Content-Range header", ErrInvalidContentRange)
	}
	parts := strings.Fields(raw)
	if len(parts) != 2 || !strings.EqualFold(parts[0], "bytes") {
		return 0, 0, 0, fmt.Errorf("%w: %q", ErrInvalidContentRange, raw)
	}
	slashIdx := strings.IndexByte(parts[1], '/')
	if slashIdx <= 0 || slashIdx+1 >= len(parts[1]) {
		return 0, 0, 0, fmt.Errorf("%w: %q", ErrInvalidContentRange, raw)
	}
	rangePart := parts[1][:slashIdx]
	totalPart := parts[1][slashIdx+1:]
	if totalPart == "*" {
		return 0, 0, 0, fmt.Errorf("%w: unknown total size in %q", ErrInvalidContentRange, raw)
	}

	dashIdx := strings.IndexByte(rangePart, '-')
	if dashIdx <= 0 || dashIdx+1 >= len(rangePart) {
		return 0, 0, 0, fmt.Errorf("%w: %q", ErrInvalidContentRange, raw)
	}
	start, err = strconv.ParseInt(rangePart[:dashIdx], 10, 64)
	if err != nil || start < 0 {
		return 0, 0, 0, fmt.Errorf("%w: invalid start in %q", ErrInvalidContentRange, raw)
	}
	end, err = strconv.ParseInt(rangePart[dashIdx+1:], 10, 64)
	if err != nil || end < start {
		return 0, 0, 0, fmt.Errorf("%w: invalid end in %q", ErrInvalidContentRange, raw)
	}
	total, err = strconv.ParseInt(totalPart, 10, 64)
	if err != nil || total <= 0 || end >= total {
		return 0, 0, 0, fmt.Errorf("%w: invalid total in %q", ErrInvalidContentRange, raw)
	}
	if expectedTotal > 0 && total != expectedTotal {
		return start, end, total, fmt.Errorf("%w: expected %d bytes, server reported %d bytes", ErrRemoteSizeChanged, expectedTotal, total)
	}
	if expectedStart >= 0 && start != expectedStart {
		return start, end, total, fmt.Errorf("%w: expected start %d, got %d", ErrInvalidContentRange, expectedStart, start)
	}
	return start, end, total, nil
}

// extractMD5FromETag extracts a lowercase 32-hex MD5 digest from an HTTP ETag if and only if
// the normalized ETag is strictly 32 hexadecimal characters (ignoring multipart ETags like "abc-4").
func extractMD5FromETag(rawETag string) string {
	norm := strings.ToLower(normalizeETag(rawETag))
	if len(norm) != 32 {
		return ""
	}
	for i := 0; i < 32; i++ {
		c := norm[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return ""
		}
	}
	return norm
}

// ETagMD5Tracker tracks and enforces 32-hex MD5 ETag consistency across concurrent Range chunks.
type ETagMD5Tracker struct {
	mu          sync.Mutex
	expectedMD5 string
}

// NewETagMD5Tracker creates a tracker pre-seeded with an optional previously observed MD5/ETag.
func NewETagMD5Tracker(initial string) *ETagMD5Tracker {
	return &ETagMD5Tracker{
		expectedMD5: extractMD5FromETag(initial),
	}
}

// Observe inspects a response ETag. If it carries a 32-hex MD5 and conflicts with a previously
// recorded MD5 for the same object, ErrETagMismatch is returned.
func (t *ETagMD5Tracker) Observe(rawETag string) error {
	if t == nil {
		return nil
	}
	md5Hex := extractMD5FromETag(rawETag)
	if md5Hex == "" {
		return nil
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.expectedMD5 == "" {
		t.expectedMD5 = md5Hex
		return nil
	}
	if t.expectedMD5 != md5Hex {
		return fmt.Errorf("%w: expected %s, got %s", ErrETagMismatch, t.expectedMD5, md5Hex)
	}
	return nil
}

// ExpectedMD5 returns the tracked 32-hex lowercase MD5 digest, or "" if no MD5 ETag was observed.
func (t *ETagMD5Tracker) ExpectedMD5() string {
	if t == nil {
		return ""
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.expectedMD5
}

// VerifyFileMD5 computes the full-file MD5 digest of filePath and checks it against expectedMD5.
func VerifyFileMD5(ctx context.Context, filePath, expectedMD5 string) error {
	want := extractMD5FromETag(expectedMD5)
	if want == "" {
		return nil
	}
	f, err := os.Open(filePath)
	if err != nil {
		return err
	}
	defer f.Close()

	h := md5.New()
	buf := make([]byte, 256<<10)
	for {
		if ctx != nil {
			if err := ctx.Err(); err != nil {
				return err
			}
		}
		n, readErr := f.Read(buf)
		if n > 0 {
			_, _ = h.Write(buf[:n])
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			return readErr
		}
	}
	got := hex.EncodeToString(h.Sum(nil))
	if got != want {
		return fmt.Errorf("%w: got %s, want %s", ErrMD5ChecksumMismatch, got, want)
	}
	return nil
}

// SpeedTracker computes smoothed EMA throughput (bytes/sec) and ETA (seconds) for a download task.
type SpeedTracker struct {
	mu           sync.Mutex
	alpha        float64
	minWindow    time.Duration
	lastTime     time.Time
	lastBytes    int64
	emaBytesPerS float64
	now          func() time.Time
}

// NewSpeedTracker constructs a SpeedTracker using an EMA smoothing factor of 0.3 over >=250ms windows.
func NewSpeedTracker() *SpeedTracker {
	return newSpeedTrackerWithClock(time.Now)
}

func newSpeedTrackerWithClock(nowFn func() time.Time) *SpeedTracker {
	if nowFn == nil {
		nowFn = time.Now
	}
	return &SpeedTracker{
		alpha:     0.3,
		minWindow: 250 * time.Millisecond,
		now:       nowFn,
	}
}

// Reset clears previous throughput samples (e.g. when resuming after pause).
func (st *SpeedTracker) Reset(currentBytes int64) {
	if st == nil {
		return
	}
	st.mu.Lock()
	defer st.mu.Unlock()
	st.lastTime = st.now()
	st.lastBytes = currentBytes
	st.emaBytesPerS = 0
}

// Sample updates the EMA speed and returns (speedBytesPerSec, etaSeconds).
func (st *SpeedTracker) Sample(downloadedBytes, totalBytes int64) (speedBps float64, etaSec int64) {
	if st == nil {
		return 0, 0
	}
	st.mu.Lock()
	defer st.mu.Unlock()

	now := st.now()
	if st.lastTime.IsZero() {
		st.lastTime = now
		st.lastBytes = downloadedBytes
		return 0, 0
	}

	elapsed := now.Sub(st.lastTime)
	if elapsed >= st.minWindow {
		delta := downloadedBytes - st.lastBytes
		if delta < 0 {
			delta = 0
		}
		inst := float64(delta) / elapsed.Seconds()
		if st.emaBytesPerS <= 0 {
			st.emaBytesPerS = inst
		} else {
			st.emaBytesPerS = st.alpha*inst + (1-st.alpha)*st.emaBytesPerS
		}
		st.lastTime = now
		st.lastBytes = downloadedBytes
	}

	speedBps = math.Round(st.emaBytesPerS*100) / 100
	if totalBytes > 0 && downloadedBytes < totalBytes && speedBps > 0 {
		rem := float64(totalBytes - downloadedBytes)
		etaSec = int64(math.Ceil(rem / speedBps))
	}
	return speedBps, etaSec
}
