package bilibili

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/ZyphrZero/omniclip/internal/httpx"
)

const (
	maxChunkErrorRetries     = 5
	maxProgressContinuations = 20
	chunkPersistFlushBytes   = 1 << 20 // flush chunk offsets to disk every ~1 MiB
	chunkReadBufSize         = 64 << 10
	maxBackoffDelay          = 15 * time.Second
)

var (
	// ErrStreamURLExpired signals Tier 3 (DownloadManager) to re-resolve fresh playurl streams.
	ErrStreamURLExpired     = errors.New("bilibili download: stream URLs expired or rejected by all CDN candidates")
	errSwitchToSingleStream = errors.New("bilibili download: upstream does not honor Range, switching to single stream")
)

type streamDownloadRequest struct {
	PartPath         string
	Candidates       []CDNCandidate
	Referer          string
	Threads          int
	ChunkSize        int64
	HostHealth       *HostHealth
	SpeedLimiter     *SpeedLimiter
	ProbeClient      *httpx.Client
	StreamClient     *http.Client
	RetryBaseDelay   time.Duration
	ReadStallTimeout time.Duration
	ExistingState    *trackTransferState
	OnProgress       func(downloadedBytes, totalBytes int64, cdnHost string)
	OnPersist        func(state *trackTransferState)
}

type streamDownloadResult struct {
	TotalBytes int64
	CDNHost    string
	MD5        string
	State      *trackTransferState
}

func newStreamingHTTPClient(base *httpx.Client) *http.Client {
	if base == nil {
		base = httpx.NewDefaultClient()
	}
	if base != nil && base.HTTPClient() != nil {
		cp := *base.HTTPClient()
		// Clear overall per-request Timeout so large or speed-limited transfers never abort mid-body.
		// Per-chunk stall detection and parent ctx cancellation bound liveness instead.
		cp.Timeout = 0
		return &cp
	}
	def := *httpx.NewDefaultClient().HTTPClient()
	def.Timeout = 0
	return &def
}

// downloadStreamWithIntegrity executes a resumable multi-thread Range download (with 200 single-stream fallback,
// strict 206 Content-Range checks, 32-hex ETag MD5 tracking, 3-tier retries, and full-file MD5 auto-redownload).
func downloadStreamWithIntegrity(ctx context.Context, req streamDownloadRequest) (*streamDownloadResult, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if len(req.Candidates) == 0 {
		return nil, errors.New("bilibili download: no CDN candidates available")
	}
	if req.Threads <= 0 {
		req.Threads = DefaultDownloadThreads
	}
	if req.ChunkSize <= 0 {
		req.ChunkSize = DefaultDownloadChunkSizeMB << 20
	}
	if req.RetryBaseDelay <= 0 {
		req.RetryBaseDelay = DefaultDownloadRetryBaseDelay
	}
	if req.ReadStallTimeout <= 0 {
		req.ReadStallTimeout = DefaultChunkReadStallTimeout
	}
	if req.StreamClient == nil {
		req.StreamClient = newStreamingHTTPClient(req.ProbeClient)
	}
	ref := strings.TrimSpace(req.Referer)
	if ref == "" {
		ref = "https://www.bilibili.com/"
	}
	req.Referer = ref

	const maxMD5Attempts = 2
	const maxSizeResets = 2
	sizeResets := 0
	md5Attempts := 0
	state := req.ExistingState.clone()

	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}

		// Re-order each layer dynamically based on latest HostHealth before probing.
		orderedCands := sortCandidatesByHealth(req.Candidates, req.HostHealth)

		probe, err := ProbeStreamURL(ctx, req.ProbeClient, orderedCands, req.HostHealth, req.Referer)
		if err != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			// If every candidate returned 403/404/410 during probe, escalate to Tier 3 playurl refresh.
			if isLikelyExpiredProbeErr(err) {
				return nil, fmt.Errorf("%w: %v", ErrStreamURLExpired, err)
			}
			return nil, fmt.Errorf("bilibili download: stream probe failed: %w", err)
		}

		totalSize := probe.ContentLength
		activeHost := probe.Host
		etagTracker := NewETagMD5Tracker(probe.ETag)

		// Put the winning probe candidate first so chunks start on the verified healthy node.
		orderedCands = promoteCandidate(orderedCands, probe.URL)

		// Verify whether existing .part file & persisted state match the probed total size & ETag.
		partValid := false
		if state != nil && state.TotalSize == totalSize && len(state.Chunks) > 0 {
			if info, statErr := os.Stat(req.PartPath); statErr == nil && info.Mode().IsRegular() {
				if state.ExpectedMD5 == "" || etagTracker.ExpectedMD5() == "" || state.ExpectedMD5 == etagTracker.ExpectedMD5() {
					partValid = true
					if state.ExpectedMD5 != "" {
						_ = etagTracker.Observe(state.ExpectedMD5)
					}
				}
			}
		}

		if !partValid {
			_ = removeFileWithRetry(req.PartPath)
			state = buildFreshTrackState(totalSize, req.ChunkSize, etagTracker.ExpectedMD5(), !probe.AcceptRanges)
			if req.OnPersist != nil {
				req.OnPersist(state.clone())
			}
		} else if etagTracker.ExpectedMD5() != "" && state.ExpectedMD5 == "" {
			state.ExpectedMD5 = etagTracker.ExpectedMD5()
		}

		if req.OnProgress != nil {
			req.OnProgress(state.downloadedBytes(), totalSize, activeHost)
		}

		var transferErr error
		if !probe.AcceptRanges || state.SingleMode {
			activeHost, transferErr = downloadSingleStream(ctx, req, orderedCands, state, etagTracker, activeHost)
		} else {
			activeHost, transferErr = downloadChunkedRange(ctx, req, orderedCands, state, etagTracker, activeHost)
			if errors.Is(transferErr, errSwitchToSingleStream) {
				_ = removeFileWithRetry(req.PartPath)
				state = buildFreshTrackState(totalSize, req.ChunkSize, etagTracker.ExpectedMD5(), true)
				if req.OnPersist != nil {
					req.OnPersist(state.clone())
				}
				activeHost, transferErr = downloadSingleStream(ctx, req, orderedCands, state, etagTracker, activeHost)
			}
		}

		if transferErr != nil {
			if ctx.Err() != nil {
				if req.OnPersist != nil {
					req.OnPersist(state.clone())
				}
				return nil, ctx.Err()
			}
			if (errors.Is(transferErr, ErrRemoteSizeChanged) || errors.Is(transferErr, ErrETagMismatch)) && sizeResets < maxSizeResets {
				sizeResets++
				_ = removeFileWithRetry(req.PartPath)
				state = nil
				if req.OnPersist != nil {
					req.OnPersist(nil)
				}
				continue
			}
			if req.OnPersist != nil {
				req.OnPersist(state.clone())
			}
			return nil, transferErr
		}

		// Persist completed chunk state before MD5 verification.
		if etagTracker.ExpectedMD5() != "" {
			state.ExpectedMD5 = etagTracker.ExpectedMD5()
		}
		if req.OnPersist != nil {
			req.OnPersist(state.clone())
		}

		// Verify final file size matches totalSize.
		info, statErr := os.Stat(req.PartPath)
		if statErr != nil {
			return nil, fmt.Errorf("bilibili download: stat downloaded part: %w", statErr)
		}
		if totalSize > 0 && info.Size() != totalSize {
			demoteHostNow(req.HostHealth, orderedCands, activeHost)
			if sizeResets < maxSizeResets {
				sizeResets++
				_ = removeFileWithRetry(req.PartPath)
				state = nil
				if req.OnPersist != nil {
					req.OnPersist(nil)
				}
				continue
			}
			return nil, fmt.Errorf("bilibili download: final size mismatch (got %d, want %d)", info.Size(), totalSize)
		}

		// Full-file MD5 verification when a 32-hex MD5 ETag was observed.
		expectedMD5 := etagTracker.ExpectedMD5()
		if expectedMD5 != "" {
			if md5Err := VerifyFileMD5(ctx, req.PartPath, expectedMD5); md5Err != nil {
				if ctx.Err() != nil {
					return nil, ctx.Err()
				}
				if errors.Is(md5Err, ErrMD5ChecksumMismatch) {
					md5Attempts++
					// Demote the serving host immediately in HostHealth so the auto-redownload picks a different CDN.
					demoteHostNow(req.HostHealth, orderedCands, activeHost)
					_ = removeFileWithRetry(req.PartPath)
					state = nil
					if req.OnPersist != nil {
						req.OnPersist(nil)
					}
					if md5Attempts < maxMD5Attempts {
						continue
					}
				}
				return nil, md5Err
			}
		}

		if req.OnProgress != nil {
			req.OnProgress(totalSize, totalSize, activeHost)
		}
		return &streamDownloadResult{
			TotalBytes: totalSize,
			CDNHost:    activeHost,
			MD5:        expectedMD5,
			State:      state.clone(),
		}, nil
	}
}

func buildFreshTrackState(totalSize, chunkSize int64, expectedMD5 string, singleMode bool) *trackTransferState {
	st := &trackTransferState{
		TotalSize:   totalSize,
		ChunkSize:   chunkSize,
		ExpectedMD5: expectedMD5,
		SingleMode:  singleMode,
	}
	if totalSize <= 0 {
		return st
	}
	if singleMode || chunkSize <= 0 || totalSize <= chunkSize {
		st.Chunks = []chunkRange{{
			Index:   0,
			Start:   0,
			End:     totalSize - 1,
			Current: 0,
		}}
		return st
	}
	numChunks := int((totalSize + chunkSize - 1) / chunkSize)
	st.Chunks = make([]chunkRange, 0, numChunks)
	for i := 0; i < numChunks; i++ {
		start := int64(i) * chunkSize
		end := start + chunkSize - 1
		if end >= totalSize {
			end = totalSize - 1
		}
		st.Chunks = append(st.Chunks, chunkRange{
			Index:   i,
			Start:   start,
			End:     end,
			Current: start,
		})
	}
	return st
}

func downloadChunkedRange(
	ctx context.Context,
	req streamDownloadRequest,
	candidates []CDNCandidate,
	state *trackTransferState,
	etagTracker *ETagMD5Tracker,
	initialHost string,
) (string, error) {
	f, err := os.OpenFile(req.PartPath, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return initialHost, fmt.Errorf("bilibili download: open part file: %w", err)
	}
	// Ensure exact target size so concurrent WriteAt calls never race on file growth.
	if info, statErr := f.Stat(); statErr == nil && info.Size() != state.TotalSize {
		if truncErr := f.Truncate(state.TotalSize); truncErr != nil {
			_ = f.Close()
			return initialHost, fmt.Errorf("bilibili download: preallocate part file: %w", truncErr)
		}
	}

	// Build pending chunk queue.
	var pendingIdx []int
	for i := range state.Chunks {
		if !state.Chunks[i].Completed {
			if state.Chunks[i].Current < state.Chunks[i].Start {
				state.Chunks[i].Current = state.Chunks[i].Start
			}
			if state.Chunks[i].Current > state.Chunks[i].End {
				state.Chunks[i].Completed = true
				continue
			}
			pendingIdx = append(pendingIdx, i)
		}
	}
	if len(pendingIdx) == 0 {
		_ = f.Close()
		return initialHost, nil
	}

	workerCount := req.Threads
	if workerCount > len(pendingIdx) {
		workerCount = len(pendingIdx)
	}
	if workerCount < 1 {
		workerCount = 1
	}

	workCtx, cancelWork := context.WithCancel(ctx)
	defer cancelWork()

	var (
		stateMu          sync.Mutex
		unflushedBytes   int64
		lastProgressTime time.Time
		lastActiveHost   = initialHost
		firstErrMu       sync.Mutex
		firstErr         error
	)

	setFirstErr := func(e error) {
		if e == nil {
			return
		}
		firstErrMu.Lock()
		if firstErr == nil {
			firstErr = e
		}
		firstErrMu.Unlock()
		cancelWork()
	}

	reportChunkAdvance := func(chunkIdx int, newCur int64, delta int64, completed bool, host string, forceFlush bool) {
		var snapshot *trackTransferState
		var totalDone int64
		var emitProgress bool

		stateMu.Lock()
		state.Chunks[chunkIdx].Current = newCur
		if completed {
			state.Chunks[chunkIdx].Completed = true
		}
		if host != "" {
			lastActiveHost = host
		}
		unflushedBytes += delta
		totalDone = state.downloadedBytes()
		now := time.Now()
		if forceFlush || completed || unflushedBytes >= chunkPersistFlushBytes {
			unflushedBytes = 0
			if req.OnPersist != nil {
				snapshot = state.clone()
			}
		}
		if req.OnProgress != nil && (completed || forceFlush || now.Sub(lastProgressTime) >= 100*time.Millisecond) {
			lastProgressTime = now
			emitProgress = true
		}
		curHost := lastActiveHost
		stateMu.Unlock()

		if snapshot != nil {
			req.OnPersist(snapshot)
		}
		if emitProgress {
			req.OnProgress(totalDone, state.TotalSize, curHost)
		}
	}

	jobs := make(chan int, len(pendingIdx))
	for _, idx := range pendingIdx {
		jobs <- idx
	}
	close(jobs)

	var wg sync.WaitGroup
	for w := 0; w < workerCount; w++ {
		wg.Add(1)
		go func(workerID int) {
			defer wg.Done()
			buf := make([]byte, chunkReadBufSize)
			for chunkIdx := range jobs {
				if workCtx.Err() != nil {
					return
				}
				stateMu.Lock()
				ch := state.Chunks[chunkIdx]
				stateMu.Unlock()

				if err := fetchChunkWithRetries(
					workCtx,
					req,
					candidates,
					workerID,
					f,
					ch,
					state.TotalSize,
					etagTracker,
					buf,
					reportChunkAdvance,
				); err != nil {
					setFirstErr(err)
					return
				}
			}
		}(w)
	}
	wg.Wait()

	// Sync and close file handle BEFORE returning so Windows renames/deletes never hit sharing violations.
	if firstErr == nil {
		_ = f.Sync()
	}
	closeErr := f.Close()

	stateMu.Lock()
	finalHost := lastActiveHost
	finalSnap := state.clone()
	stateMu.Unlock()

	if req.OnPersist != nil {
		req.OnPersist(finalSnap)
	}

	if firstErr != nil {
		return finalHost, firstErr
	}
	if closeErr != nil {
		return finalHost, closeErr
	}
	return finalHost, nil
}

func fetchChunkWithRetries(
	ctx context.Context,
	req streamDownloadRequest,
	candidates []CDNCandidate,
	workerSeed int,
	f *os.File,
	ch chunkRange,
	expectedTotal int64,
	etagTracker *ETagMD5Tracker,
	buf []byte,
	report func(chunkIdx int, newCur int64, delta int64, completed bool, host string, forceFlush bool),
) error {
	cur := ch.Current
	if cur < ch.Start {
		cur = ch.Start
	}
	if cur > ch.End {
		report(ch.Index, ch.End+1, 0, true, "", false)
		return nil
	}

	candIdx := 0
	if len(candidates) > 1 && workerSeed > 0 {
		// Start all workers on the winning healthy Layer 1 candidate (candIdx 0) unless rotated on error.
		candIdx = 0
	}
	errAttempts := 0
	progressRounds := 0
	expiredCount := 0
	var lastErr error

	for cur <= ch.End {
		if err := ctx.Err(); err != nil {
			report(ch.Index, cur, 0, false, "", true)
			return err
		}

		cand := candidates[candIdx%len(candidates)]
		nRead, statusCode, attemptErr := streamChunkAttempt(
			ctx,
			req,
			cand,
			f,
			ch.Index,
			&cur,
			ch.End,
			expectedTotal,
			etagTracker,
			buf,
			report,
		)
		if attemptErr == nil {
			req.HostHealth.RecordSuccess(cand.Host, cand.IsOriginal)
			if cur > ch.End {
				report(ch.Index, ch.End+1, 0, true, cand.Host, false)
				return nil
			}
			// Server closed early after delivering some bytes -> progress-aware continuation!
			if nRead > 0 && progressRounds < maxProgressContinuations {
				progressRounds++
				continue
			}
			attemptErr = io.ErrUnexpectedEOF
		}

		// Immediate fatal / structural signals that should not be swallowed by chunk retries.
		if ctx.Err() != nil {
			report(ch.Index, cur, 0, false, cand.Host, true)
			return ctx.Err()
		}
		if errors.Is(attemptErr, ErrRemoteSizeChanged) || errors.Is(attemptErr, ErrETagMismatch) {
			demoteHostNow(req.HostHealth, candidates, cand.Host)
			report(ch.Index, cur, 0, false, cand.Host, true)
			return attemptErr
		}
		if errors.Is(attemptErr, errSwitchToSingleStream) {
			report(ch.Index, cur, 0, false, cand.Host, true)
			return attemptErr
		}

		// Progress-aware continuation: made forward progress before network hiccup -> don't burn error budget.
		if nRead > 0 && progressRounds < maxProgressContinuations && !isPermanentCDNHTTPStatus(statusCode) {
			progressRounds++
			lastErr = attemptErr
			continue
		}

		// Tier 2: permanent 4xx rotates immediately across CDN candidates; track expiry across all candidates.
		lastErr = attemptErr
		req.HostHealth.RecordFailure(cand.Host, cand.IsOriginal)
		if isExpiryHTTPStatus(statusCode) {
			expiredCount++
		}

		if isPermanentCDNHTTPStatus(statusCode) {
			if candIdx+1 < len(candidates) {
				candIdx++
				continue
			}
			// Exhausted every CDN candidate with permanent 4xx -> escalate to Tier 3 playurl refresh.
			if expiredCount > 0 {
				return fmt.Errorf("%w: %v", ErrStreamURLExpired, lastErr)
			}
			return lastErr
		}

		// Transient network / 5xx error: Tier 1 exponential backoff + rotate candidate after consecutive failures.
		errAttempts++
		if errAttempts >= maxChunkErrorRetries {
			if candIdx+1 < len(candidates) {
				candIdx++
				errAttempts = 0
				continue
			}
			if expiredCount >= len(candidates) {
				return fmt.Errorf("%w: %v", ErrStreamURLExpired, lastErr)
			}
			return fmt.Errorf("bilibili download: chunk %d failed after retries: %w", ch.Index, lastErr)
		}

		// Rotate to next CDN candidate on every 2nd retry so flaky mirrors don't stall a chunk.
		if errAttempts%2 == 0 && len(candidates) > 1 {
			candIdx = (candIdx + 1) % len(candidates)
		}

		backoff := computeRetryBackoff(req.RetryBaseDelay, errAttempts)
		if err := sleepWithContext(ctx, backoff); err != nil {
			report(ch.Index, cur, 0, false, cand.Host, true)
			return err
		}
	}

	report(ch.Index, ch.End+1, 0, true, "", false)
	return nil
}

func streamChunkAttempt(
	ctx context.Context,
	req streamDownloadRequest,
	cand CDNCandidate,
	f *os.File,
	chunkIdx int,
	cur *int64,
	end int64,
	expectedTotal int64,
	etagTracker *ETagMD5Tracker,
	buf []byte,
	report func(chunkIdx int, newCur int64, delta int64, completed bool, host string, forceFlush bool),
) (bytesRead int64, statusCode int, err error) {
	if !isAllowedStreamURL(cand.URL) {
		return 0, 0, fmt.Errorf("bilibili download: disallowed stream URL scheme/port")
	}

	attemptCtx, cancelAttempt := context.WithCancel(ctx)
	defer cancelAttempt()

	// Stall watchdog cancels attemptCtx if neither headers nor body bytes advance for ReadStallTimeout.
	var lastActivity atomic.Int64
	lastActivity.Store(time.Now().UnixNano())
	stopWatchdog := startStallWatchdog(attemptCtx, cancelAttempt, &lastActivity, req.ReadStallTimeout)
	defer stopWatchdog()

	httpReq, err := http.NewRequestWithContext(attemptCtx, http.MethodGet, cand.URL, nil)
	if err != nil {
		return 0, 0, err
	}
	// Strictly cookie-free Range GET with identity encoding.
	httpReq.Header.Set("User-Agent", httpx.DesktopUA)
	httpReq.Header.Set("Referer", req.Referer)
	httpReq.Header.Set("Accept", "*/*")
	httpReq.Header.Set("Accept-Encoding", "identity")
	httpReq.Header.Set("Range", fmt.Sprintf("bytes=%d-%d", *cur, end))

	resp, err := req.StreamClient.Do(httpReq)
	if err != nil {
		return 0, 0, err
	}
	defer func() {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		_ = resp.Body.Close()
	}()
	lastActivity.Store(time.Now().UnixNano())
	statusCode = resp.StatusCode

	if resp.StatusCode == http.StatusOK {
		// Upstream ignored Range and returned 200 OK full body -> switch cleanly to single-stream download!
		return 0, resp.StatusCode, errSwitchToSingleStream
	}
	if resp.StatusCode != http.StatusPartialContent {
		return 0, resp.StatusCode, fmt.Errorf("CDN %s returned HTTP %d", cand.Host, resp.StatusCode)
	}

	if isInvalidProbeContentType(resp.Header.Get("Content-Type")) {
		return 0, resp.StatusCode, fmt.Errorf("CDN %s returned non-media Content-Type %q", cand.Host, resp.Header.Get("Content-Type"))
	}

	if _, _, _, crErr := verifyContentRange206(resp.Header.Get("Content-Range"), *cur, expectedTotal); crErr != nil {
		return 0, resp.StatusCode, crErr
	}
	if etagErr := etagTracker.Observe(resp.Header.Get("ETag")); etagErr != nil {
		return 0, resp.StatusCode, etagErr
	}

	for *cur <= end {
		remaining := end - *cur + 1
		readSlice := buf
		if int64(len(readSlice)) > remaining {
			readSlice = buf[:remaining]
		}

		n, readErr := resp.Body.Read(readSlice)
		if n > 0 {
			lastActivity.Store(time.Now().UnixNano())
			if req.SpeedLimiter != nil {
				if limErr := req.SpeedLimiter.WaitN(attemptCtx, n); limErr != nil {
					return bytesRead, statusCode, limErr
				}
				lastActivity.Store(time.Now().UnixNano())
			}
			if _, wErr := f.WriteAt(readSlice[:n], *cur); wErr != nil {
				return bytesRead, statusCode, fmt.Errorf("write chunk %d at %d: %w", chunkIdx, *cur, wErr)
			}
			*cur += int64(n)
			bytesRead += int64(n)
			report(chunkIdx, *cur, int64(n), false, cand.Host, false)
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			return bytesRead, statusCode, readErr
		}
	}

	return bytesRead, statusCode, nil
}

// downloadSingleStream downloads a stream sequentially without HTTP Range (200 OK fallback).
func downloadSingleStream(
	ctx context.Context,
	req streamDownloadRequest,
	candidates []CDNCandidate,
	state *trackTransferState,
	etagTracker *ETagMD5Tracker,
	initialHost string,
) (string, error) {
	var lastErr error
	expiredCount := 0
	buf := make([]byte, chunkReadBufSize)

	for candIdx, cand := range candidates {
		if err := ctx.Err(); err != nil {
			return initialHost, err
		}
		if !isAllowedStreamURL(cand.URL) {
			continue
		}

		for attempt := 0; attempt < maxChunkErrorRetries; attempt++ {
			if err := ctx.Err(); err != nil {
				return cand.Host, err
			}

			attemptCtx, cancelAttempt := context.WithCancel(ctx)
			var lastActivity atomic.Int64
			lastActivity.Store(time.Now().UnixNano())
			stopWatchdog := startStallWatchdog(attemptCtx, cancelAttempt, &lastActivity, req.ReadStallTimeout)

			httpReq, err := http.NewRequestWithContext(attemptCtx, http.MethodGet, cand.URL, nil)
			if err != nil {
				stopWatchdog()
				cancelAttempt()
				lastErr = err
				break
			}
			httpReq.Header.Set("User-Agent", httpx.DesktopUA)
			httpReq.Header.Set("Referer", req.Referer)
			httpReq.Header.Set("Accept", "*/*")
			httpReq.Header.Set("Accept-Encoding", "identity")

			resp, err := req.StreamClient.Do(httpReq)
			if err != nil {
				stopWatchdog()
				cancelAttempt()
				lastErr = err
				if ctx.Err() != nil {
					return cand.Host, ctx.Err()
				}
				req.HostHealth.RecordFailure(cand.Host, cand.IsOriginal)
				if err := sleepWithContext(ctx, computeRetryBackoff(req.RetryBaseDelay, attempt+1)); err != nil {
					return cand.Host, err
				}
				continue
			}

			if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusPartialContent {
				sc := resp.StatusCode
				_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
				_ = resp.Body.Close()
				stopWatchdog()
				cancelAttempt()
				lastErr = fmt.Errorf("CDN %s returned HTTP %d", cand.Host, sc)
				req.HostHealth.RecordFailure(cand.Host, cand.IsOriginal)
				if isExpiryHTTPStatus(sc) {
					expiredCount++
				}
				if isPermanentCDNHTTPStatus(sc) {
					break
				}
				if err := sleepWithContext(ctx, computeRetryBackoff(req.RetryBaseDelay, attempt+1)); err != nil {
					return cand.Host, err
				}
				continue
			}

			if isInvalidProbeContentType(resp.Header.Get("Content-Type")) {
				ct := resp.Header.Get("Content-Type")
				_ = resp.Body.Close()
				stopWatchdog()
				cancelAttempt()
				lastErr = fmt.Errorf("CDN %s returned non-media Content-Type %q", cand.Host, ct)
				req.HostHealth.RecordFailure(cand.Host, cand.IsOriginal)
				break
			}
			if etagErr := etagTracker.Observe(resp.Header.Get("ETag")); etagErr != nil {
				_ = resp.Body.Close()
				stopWatchdog()
				cancelAttempt()
				demoteHostNow(req.HostHealth, candidates, cand.Host)
				return cand.Host, etagErr
			}

			f, openErr := os.OpenFile(req.PartPath, os.O_CREATE|os.O_RDWR|os.O_TRUNC, 0o600)
			if openErr != nil {
				_ = resp.Body.Close()
				stopWatchdog()
				cancelAttempt()
				return cand.Host, openErr
			}

			var written int64
			var lastProg time.Time
			var ioErr error
			for {
				n, readErr := resp.Body.Read(buf)
				if n > 0 {
					lastActivity.Store(time.Now().UnixNano())
					if req.SpeedLimiter != nil {
						if limErr := req.SpeedLimiter.WaitN(attemptCtx, n); limErr != nil {
							ioErr = limErr
							break
						}
						lastActivity.Store(time.Now().UnixNano())
					}
					if _, wErr := f.Write(buf[:n]); wErr != nil {
						ioErr = wErr
						break
					}
					written += int64(n)
					if len(state.Chunks) == 1 {
						state.Chunks[0].Current = written
					}
					now := time.Now()
					if req.OnProgress != nil && now.Sub(lastProg) >= 100*time.Millisecond {
						lastProg = now
						req.OnProgress(written, state.TotalSize, cand.Host)
					}
				}
				if readErr == io.EOF {
					break
				}
				if readErr != nil {
					ioErr = readErr
					break
				}
			}

			_ = resp.Body.Close()
			stopWatchdog()
			cancelAttempt()
			if ioErr == nil {
				_ = f.Sync()
			}
			_ = f.Close()

			if ioErr == nil {
				if state.TotalSize > 0 && written != state.TotalSize {
					lastErr = fmt.Errorf("single-stream size mismatch on %s: got %d, want %d", cand.Host, written, state.TotalSize)
					req.HostHealth.RecordFailure(cand.Host, cand.IsOriginal)
					continue
				}
				if len(state.Chunks) == 1 {
					state.Chunks[0].Current = written
					state.Chunks[0].Completed = true
				}
				req.HostHealth.RecordSuccess(cand.Host, cand.IsOriginal)
				if req.OnProgress != nil {
					req.OnProgress(written, state.TotalSize, cand.Host)
				}
				return cand.Host, nil
			}

			if ctx.Err() != nil {
				return cand.Host, ctx.Err()
			}
			lastErr = ioErr
			req.HostHealth.RecordFailure(cand.Host, cand.IsOriginal)
			if err := sleepWithContext(ctx, computeRetryBackoff(req.RetryBaseDelay, attempt+1)); err != nil {
				return cand.Host, err
			}
		}

		if candIdx+1 == len(candidates) && expiredCount > 0 {
			return cand.Host, fmt.Errorf("%w: %v", ErrStreamURLExpired, lastErr)
		}
	}

	if lastErr == nil {
		lastErr = errors.New("bilibili download: single-stream download failed on all candidates")
	}
	return initialHost, lastErr
}

func startStallWatchdog(ctx context.Context, cancel context.CancelFunc, lastActivity *atomic.Int64, stallTimeout time.Duration) func() {
	if stallTimeout <= 0 {
		return func() {}
	}
	done := make(chan struct{})
	var once sync.Once
	go func() {
		checkInterval := stallTimeout / 3
		if checkInterval < 10*time.Millisecond {
			checkInterval = 10 * time.Millisecond
		}
		if checkInterval > time.Second {
			checkInterval = time.Second
		}
		ticker := time.NewTicker(checkInterval)
		defer ticker.Stop()
		for {
			select {
			case <-done:
				return
			case <-ctx.Done():
				return
			case now := <-ticker.C:
				last := time.Unix(0, lastActivity.Load())
				if now.Sub(last) >= stallTimeout {
					cancel()
					return
				}
			}
		}
	}()
	return func() {
		once.Do(func() { close(done) })
	}
}

func computeRetryBackoff(base time.Duration, attempt int) time.Duration {
	if base <= 0 {
		base = DefaultDownloadRetryBaseDelay
	}
	if attempt <= 1 {
		if base > maxBackoffDelay {
			return maxBackoffDelay
		}
		return base
	}
	shift := attempt - 1
	if shift > 6 {
		shift = 6
	}
	d := base * time.Duration(1<<shift)
	if d > maxBackoffDelay {
		d = maxBackoffDelay
	}
	return d
}

func sleepWithContext(ctx context.Context, d time.Duration) error {
	if d <= 0 {
		return ctx.Err()
	}
	timer := time.NewTimer(d)
	defer func() {
		if !timer.Stop() {
			select {
			case <-timer.C:
			default:
			}
		}
	}()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

func isAllowedStreamURL(raw string) bool {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u == nil || u.Hostname() == "" {
		return false
	}
	return HasAllowedStandardPort(u)
}

func isExpiryHTTPStatus(code int) bool {
	return code == http.StatusUnauthorized || code == http.StatusForbidden || code == http.StatusNotFound || code == http.StatusGone
}

func isPermanentCDNHTTPStatus(code int) bool {
	switch code {
	case http.StatusUnauthorized, http.StatusForbidden, http.StatusNotFound, http.StatusGone, http.StatusRequestedRangeNotSatisfiable, http.StatusUnavailableForLegalReasons:
		return true
	default:
		return false
	}
}

func isLikelyExpiredProbeErr(err error) bool {
	if err == nil {
		return false
	}
	msg := err.Error()
	return strings.Contains(msg, "HTTP 403") || strings.Contains(msg, "HTTP 404") || strings.Contains(msg, "HTTP 410") || strings.Contains(msg, "HTTP 401")
}

func sortCandidatesByHealth(cands []CDNCandidate, health *HostHealth) []CDNCandidate {
	if len(cands) <= 1 || health == nil {
		out := make([]CDNCandidate, len(cands))
		copy(out, cands)
		return out
	}
	var layer1, layer2 []CDNCandidate
	for _, c := range cands {
		if c.IsOriginal {
			layer1 = append(layer1, c)
		} else {
			layer2 = append(layer2, c)
		}
	}
	s1 := health.SortLayer(layer1)
	s2 := health.SortLayer(layer2)
	// Preserve whether original order started with Layer 2 (PreferMirror=true) or Layer 1.
	if !cands[0].IsOriginal {
		return append(s2, s1...)
	}
	return append(s1, s2...)
}

func promoteCandidate(cands []CDNCandidate, winningURL string) []CDNCandidate {
	if winningURL == "" || len(cands) <= 1 {
		return cands
	}
	idx := -1
	for i, c := range cands {
		if c.URL == winningURL {
			idx = i
			break
		}
	}
	if idx <= 0 {
		return cands
	}
	out := make([]CDNCandidate, 0, len(cands))
	out = append(out, cands[idx])
	out = append(out, cands[:idx]...)
	out = append(out, cands[idx+1:]...)
	return out
}

func demoteHostNow(health *HostHealth, cands []CDNCandidate, host string) {
	if health == nil || host == "" {
		return
	}
	threshold := DefaultHostFailureThreshold
	if health.failureThreshold > threshold {
		threshold = health.failureThreshold
	}
	matched := false
	for _, c := range cands {
		if strings.EqualFold(c.Host, host) {
			for i := 0; i < threshold; i++ {
				health.RecordFailure(c.Host, c.IsOriginal)
			}
			matched = true
		}
	}
	if !matched {
		for i := 0; i < threshold; i++ {
			health.RecordFailure(host, true)
			health.RecordFailure(host, false)
		}
	}
}
