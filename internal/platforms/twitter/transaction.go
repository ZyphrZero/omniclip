package twitter

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/ZyphrZero/omniclip/internal/httpx"
	"github.com/ZyphrZero/omniclip/internal/shareurl"
)

const (
	txDefaultKeyword         = "obfiowerehiring"
	txAdditionalRandomNumber = byte(3)
	txEpochOffsetMillis      = int64(1682924400) * 1000
	txCacheTTL               = 25 * time.Minute
	txMaxHomeRedirects       = 4
)

var (
	reMetaVerification1 = regexp.MustCompile(`(?is)<meta[^>]*\bname\s*=\s*["']twitter-site-verification["'][^>]*\bcontent\s*=\s*["']([^"']+)["']`)
	reMetaVerification2 = regexp.MustCompile(`(?is)<meta[^>]*\bcontent\s*=\s*["']([^"']+)["'][^>]*\bname\s*=\s*["']twitter-site-verification["']`)

	reOndemandDirect = regexp.MustCompile(`["']ondemand\.s["']\s*:\s*["']([0-9a-f]+)["']`)
	reOndemandIdx    = regexp.MustCompile(`[,{](\d+)\s*:\s*["']ondemand\.s["']`)
	reOndemandJSURL  = regexp.MustCompile(`^https://abs\.twimg\.com/responsive-web/client-web/ondemand\.s\.[0-9a-f]+a\.js$`)

	reXWebEntryJS      = regexp.MustCompile(`/x-web/x-web/(entry-client-[A-Za-z0-9._-]+\.js)`)
	reXWebStartupDynJS = regexp.MustCompile(`(?:\./)?assets/(startup-dynamic-[A-Za-z0-9._-]+\.js)`)
	reXWebTxChunkJS    = regexp.MustCompile(`import\s*\(\s*["'` + "`" + `]\./([A-Za-z0-9._-]+\.js)["'` + "`" + `]\s*\)\s*\.then\s*\(\s*[A-Za-z0-9_$]+\s*=>\s*[A-Za-z0-9_$]+\.default\s*\(\s*\)\s*\)`)
	reXWebAssetURL     = regexp.MustCompile(`^https://abs\.twimg\.com/x-web/x-web/(?:assets/)?[A-Za-z0-9._-]+\.js$`)

	reKeyByteIndices = regexp.MustCompile(`\([A-Za-z0-9_$]{1,3}\[(\d{1,2})\],\s*16\)`)
	reLoadingAnimSVG = regexp.MustCompile(`(?is)<svg[^>]*\bid\s*=\s*["']loading-x-anim-\d+["'][^>]*>(.*?)</svg>`)
	reSVGPathD       = regexp.MustCompile(`(?is)<path[^>]*\bd\s*=\s*["']([^"']+)["']`)
	reDigits         = regexp.MustCompile(`\d+`)

	reMigrationRefresh = regexp.MustCompile(`https?://(?:www\.)?(?:twitter|x)\.com(?:/x)?/migrate[/?]tok=[A-Za-z0-9%_-]+`)
	reMigrationForm    = regexp.MustCompile(`(?is)<form[^>]*\b(?:name\s*=\s*["']f["']|action\s*=\s*["']https://x\.com/x/migrate["'])[^>]*>(.*?)</form>`)
	reFormAction       = regexp.MustCompile(`(?is)\baction\s*=\s*["']([^"']+)["']`)
	reFormInput        = regexp.MustCompile(`(?is)<input[^>]*>`)
	reInputName        = regexp.MustCompile(`(?is)\bname\s*=\s*["']([^"']+)["']`)
	reInputValue       = regexp.MustCompile(`(?is)\bvalue\s*=\s*["']([^"']*)["']`)
)

// ClientTransaction holds precomputed verification key bytes and SVG cubic-bezier animation key
// required to sign X / Twitter Web GraphQL requests with `X-Client-Transaction-ID`.
// Ported 1:1 to pure Go stdlib from XClientTransaction / twitter_download/core/transaction.py.
type ClientTransaction struct {
	keyBytes     []byte
	animationKey string
}

// NewClientTransaction parses an x.com home HTML document and its `ondemand.s.<hash>a.js` bundle
// to construct a reusable ClientTransaction generator.
func NewClientTransaction(homeHTML, ondemandJS string) (*ClientTransaction, error) {
	rowIdxPos, keyByteIndices, err := extractKeyByteIndices(ondemandJS)
	if err != nil {
		return nil, err
	}

	verKey, err := extractVerificationKey(homeHTML)
	if err != nil {
		return nil, err
	}
	keyBytes, err := base64.StdEncoding.DecodeString(verKey)
	if err != nil || len(keyBytes) < 6 {
		return nil, errors.New("twitter: invalid twitter-site-verification base64 key")
	}

	if rowIdxPos < 0 || rowIdxPos >= len(keyBytes) {
		return nil, fmt.Errorf("twitter: row index position %d out of range for %d key bytes", rowIdxPos, len(keyBytes))
	}
	for _, idx := range keyByteIndices {
		if idx < 0 || idx >= len(keyBytes) {
			return nil, fmt.Errorf("twitter: key byte index %d out of range for %d key bytes", idx, len(keyBytes))
		}
	}

	animKey, err := computeAnimationKey(keyBytes, homeHTML, rowIdxPos, keyByteIndices)
	if err != nil {
		return nil, err
	}

	return &ClientTransaction{
		keyBytes:     keyBytes,
		animationKey: animKey,
	}, nil
}

// GenerateID produces a fresh `X-Client-Transaction-ID` header value for `(method, targetURL)`.
func (ct *ClientTransaction) GenerateID(method, targetURL string) (string, error) {
	if ct == nil || len(ct.keyBytes) == 0 {
		return "", errors.New("twitter: uninitialized ClientTransaction")
	}
	var rnd [1]byte
	if _, err := rand.Read(rnd[:]); err != nil {
		rnd[0] = 0x5a
	}
	nowSec := uint32((time.Now().UnixMilli() - txEpochOffsetMillis) / 1000)
	return ct.GenerateIDDeterministic(method, extractTransactionPath(targetURL), nowSec, rnd[0]), nil
}

// GenerateIDDeterministic computes the exact `X-Client-Transaction-ID` for fixed timeNow and randomNum (used in unit tests).
func (ct *ClientTransaction) GenerateIDDeterministic(method, urlPath string, timeNow uint32, randomNum byte) string {
	timeBytes := [4]byte{
		byte(timeNow & 0xff),
		byte((timeNow >> 8) & 0xff),
		byte((timeNow >> 16) & 0xff),
		byte((timeNow >> 24) & 0xff),
	}

	hashInput := fmt.Sprintf("%s!%s!%d%s%s", strings.ToUpper(strings.TrimSpace(method)), urlPath, timeNow, txDefaultKeyword, ct.animationKey)
	digest := sha256.Sum256([]byte(hashInput))

	payloadLen := len(ct.keyBytes) + 4 + 16 + 1
	out := make([]byte, 1+payloadLen)
	out[0] = randomNum

	pos := 1
	for _, b := range ct.keyBytes {
		out[pos] = b ^ randomNum
		pos++
	}
	for _, b := range timeBytes {
		out[pos] = b ^ randomNum
		pos++
	}
	for _, b := range digest[:16] {
		out[pos] = b ^ randomNum
		pos++
	}
	out[pos] = txAdditionalRandomNumber ^ randomNum

	return base64.RawStdEncoding.EncodeToString(out)
}

func extractTransactionPath(rawURL string) string {
	if u, err := url.Parse(rawURL); err == nil && u != nil && u.Path != "" {
		return u.Path
	}
	return rawURL
}

func extractVerificationKey(html string) (string, error) {
	if m := reMetaVerification1.FindStringSubmatch(html); len(m) == 2 && strings.TrimSpace(m[1]) != "" {
		return strings.TrimSpace(m[1]), nil
	}
	if m := reMetaVerification2.FindStringSubmatch(html); len(m) == 2 && strings.TrimSpace(m[1]) != "" {
		return strings.TrimSpace(m[1]), nil
	}
	return "", errors.New("twitter: missing twitter-site-verification meta key in x.com page")
}

func extractOndemandURL(html, ondemandOrigin string) (string, error) {
	origin := strings.TrimRight(strings.TrimSpace(ondemandOrigin), "/")
	if origin == "" {
		origin = "https://abs.twimg.com"
	}

	if m := reOndemandDirect.FindStringSubmatch(html); len(m) == 2 && m[1] != "" {
		return fmt.Sprintf("%s/responsive-web/client-web/ondemand.s.%sa.js", origin, m[1]), nil
	}

	if idxMatch := reOndemandIdx.FindStringSubmatch(html); len(idxMatch) == 2 && idxMatch[1] != "" {
		chunkID := idxMatch[1]
		hashRe, err := regexp.Compile(`[,{]` + regexp.QuoteMeta(chunkID) + `\s*:\s*["']([0-9a-f]+)["']`)
		if err == nil {
			if hm := hashRe.FindStringSubmatch(html); len(hm) == 2 && hm[1] != "" {
				return fmt.Sprintf("%s/responsive-web/client-web/ondemand.s.%sa.js", origin, hm[1]), nil
			}
		}
	}

	return "", errors.New("twitter: unable to locate ondemand.s bundle hash in x.com page")
}

func extractKeyByteIndices(ondemandJS string) (int, []int, error) {
	matches := reKeyByteIndices.FindAllStringSubmatch(ondemandJS, -1)
	if len(matches) < 2 {
		return 0, nil, errors.New("twitter: unable to extract key byte indices from ondemand.s")
	}
	indices := make([]int, 0, len(matches))
	for _, m := range matches {
		if len(m) < 2 {
			continue
		}
		v, err := strconv.Atoi(m[1])
		if err != nil {
			return 0, nil, err
		}
		indices = append(indices, v)
	}
	if len(indices) < 2 {
		return 0, nil, errors.New("twitter: insufficient key byte indices in ondemand.s")
	}
	return indices[0], indices[1:], nil
}

func extractAnimFrames2D(html string, frameIdx int) ([][]int, error) {
	svgs := reLoadingAnimSVG.FindAllStringSubmatch(html, -1)
	if len(svgs) == 0 {
		return nil, errors.New("twitter: missing loading-x-anim SVG elements in x.com page")
	}
	if frameIdx < 0 || frameIdx >= len(svgs) {
		return nil, fmt.Errorf("twitter: loading-x-anim index %d out of bounds (%d frames)", frameIdx, len(svgs))
	}

	paths := reSVGPathD.FindAllStringSubmatch(svgs[frameIdx][1], -1)
	if len(paths) < 2 {
		return nil, errors.New("twitter: expected at least 2 <path> elements in loading-x-anim SVG")
	}

	dAttr := paths[1][1]
	if len(dAttr) <= 9 {
		return nil, errors.New("twitter: malformed loading-x-anim SVG path data")
	}

	segments := strings.Split(dAttr[9:], "C")
	rows := make([][]int, 0, len(segments))
	for _, seg := range segments {
		numStrs := reDigits.FindAllString(seg, -1)
		if len(numStrs) == 0 {
			continue
		}
		row := make([]int, 0, len(numStrs))
		for _, ns := range numStrs {
			v, err := strconv.Atoi(ns)
			if err != nil {
				return nil, err
			}
			row = append(row, v)
		}
		rows = append(rows, row)
	}
	if len(rows) == 0 {
		return nil, errors.New("twitter: empty animation frame matrix")
	}
	return rows, nil
}

func computeAnimationKey(keyBytes []byte, html string, rowIdxPos int, keyByteIndices []int) (string, error) {
	const totalTime = 4096.0

	rowIndex := int(keyBytes[rowIdxPos]) % 16
	frameTime := 1
	for _, idx := range keyByteIndices {
		frameTime *= int(keyBytes[idx]) % 16
	}
	roundedFrameTime := jsMathRound(float64(frameTime)/10.0) * 10.0

	arr, err := extractAnimFrames2D(html, int(keyBytes[5])%4)
	if err != nil {
		return "", err
	}
	if rowIndex < 0 || rowIndex >= len(arr) {
		return "", fmt.Errorf("twitter: animation row %d out of range (%d rows)", rowIndex, len(arr))
	}
	frameRow := arr[rowIndex]
	if len(frameRow) < 11 {
		return "", fmt.Errorf("twitter: animation frame row too short (%d values)", len(frameRow))
	}

	targetTime := roundedFrameTime / totalTime
	return animateFrameRow(frameRow, targetTime), nil
}

func animateFrameRow(frames []int, targetTime float64) string {
	fromColor := [4]float64{float64(frames[0]), float64(frames[1]), float64(frames[2]), 1.0}
	toColor := [4]float64{float64(frames[3]), float64(frames[4]), float64(frames[5]), 1.0}
	toRotation := txSolve(float64(frames[6]), 60.0, 360.0, true)

	curveFrames := frames[7:]
	curves := make([]float64, len(curveFrames))
	for i, item := range curveFrames {
		minVal := 0.0
		if i%2 == 1 {
			minVal = -1.0
		}
		curves[i] = txSolve(float64(item), minVal, 1.0, false)
	}

	val := cubicBezierValue(curves, targetTime)

	var parts []string
	for i := 0; i < 3; i++ {
		c := fromColor[i]*(1.0-val) + toColor[i]*val
		if c < 0 {
			c = 0
		} else if c > 255 {
			c = 255
		}
		parts = append(parts, fmt.Sprintf("%x", int(math.RoundToEven(c))))
	}

	rotationDeg := toRotation * val
	rad := rotationDeg * math.Pi / 180.0
	matrix := [4]float64{math.Cos(rad), -math.Sin(rad), math.Sin(rad), math.Cos(rad)}

	for _, mv := range matrix {
		rounded := math.RoundToEven(mv*100.0) / 100.0
		if rounded < 0 {
			rounded = -rounded
		}
		hexVal := floatToHex(rounded)
		switch {
		case strings.HasPrefix(hexVal, "."):
			parts = append(parts, strings.ToLower("0"+hexVal))
		case hexVal != "":
			parts = append(parts, strings.ToLower(hexVal))
		default:
			parts = append(parts, "0")
		}
	}
	parts = append(parts, "0", "0")

	joined := strings.Join(parts, "")
	joined = strings.ReplaceAll(joined, ".", "")
	joined = strings.ReplaceAll(joined, "-", "")
	return joined
}

func txSolve(value, minVal, maxVal float64, rounding bool) float64 {
	res := value*(maxVal-minVal)/255.0 + minVal
	if rounding {
		return math.Floor(res)
	}
	return math.RoundToEven(res*100.0) / 100.0
}

func jsMathRound(num float64) float64 {
	x := math.Floor(num)
	if (num - x) >= 0.5 {
		x = math.Ceil(num)
	}
	return math.Copysign(x, num)
}

func cubicBezierValue(curves []float64, t float64) float64 {
	if len(curves) < 4 {
		return t
	}
	if t <= 0.0 {
		startGrad := 0.0
		if curves[0] > 0.0 {
			startGrad = curves[1] / curves[0]
		} else if curves[1] == 0.0 && curves[2] > 0.0 {
			startGrad = curves[3] / curves[2]
		}
		return startGrad * t
	}
	if t >= 1.0 {
		endGrad := 0.0
		if curves[2] < 1.0 {
			endGrad = (curves[3] - 1.0) / (curves[2] - 1.0)
		} else if curves[2] == 1.0 && curves[0] < 1.0 {
			endGrad = (curves[1] - 1.0) / (curves[0] - 1.0)
		}
		return 1.0 + endGrad*(t-1.0)
	}

	start := 0.0
	mid := 0.0
	end := 1.0
	for i := 0; i < 64 && start < end; i++ {
		mid = (start + end) / 2.0
		if mid == start || mid == end {
			break
		}
		xEst := cubicCalc(curves[0], curves[2], mid)
		if math.Abs(t-xEst) < 0.00001 {
			return cubicCalc(curves[1], curves[3], mid)
		}
		if xEst < t {
			start = mid
		} else {
			end = mid
		}
	}
	return cubicCalc(curves[1], curves[3], mid)
}

func cubicCalc(a, b, m float64) float64 {
	om := 1.0 - m
	return 3.0*a*om*om*m + 3.0*b*om*m*m + m*m*m
}

func floatToHex(x float64) string {
	var intDigits []byte
	quotient := int64(x)
	fraction := x - float64(quotient)

	cur := x
	for quotient > 0 {
		quotient = int64(cur / 16.0)
		rem := int64(cur - float64(quotient)*16.0)
		var ch byte
		if rem > 9 {
			ch = byte(rem + 55)
		} else {
			ch = byte('0' + rem)
		}
		intDigits = append([]byte{ch}, intDigits...)
		cur = float64(quotient)
	}

	if fraction == 0 {
		return string(intDigits)
	}

	var b strings.Builder
	b.Write(intDigits)
	b.WriteByte('.')

	// Bound fractional hex loop to 32 digits (IEEE-754 mantissa exhausts within <= 14 hex digits).
	for step := 0; step < 32 && fraction > 0; step++ {
		fraction *= 16.0
		digit := int64(fraction)
		fraction -= float64(digit)
		if digit > 9 {
			b.WriteByte(byte(digit + 55))
		} else {
			b.WriteByte(byte('0' + digit))
		}
	}
	return b.String()
}

// TransactionProvider caches and refreshes ClientTransaction state safely across goroutines.
type TransactionProvider struct {
	client         *httpx.Client
	homePageURL    string
	ondemandOrigin string

	mu        sync.Mutex
	cached    *ClientTransaction
	expiresAt time.Time
}

// NewTransactionProvider constructs a concurrency-safe TransactionProvider.
func NewTransactionProvider(client *httpx.Client, homePageURL, ondemandOrigin string) *TransactionProvider {
	if strings.TrimSpace(homePageURL) == "" {
		homePageURL = "https://x.com/home"
	}
	if strings.TrimSpace(ondemandOrigin) == "" {
		ondemandOrigin = "https://abs.twimg.com"
	}
	return &TransactionProvider{
		client:         client,
		homePageURL:    homePageURL,
		ondemandOrigin: ondemandOrigin,
	}
}

// GenerateID returns a valid `X-Client-Transaction-ID`, initializing or refreshing cached keys if expired.
func (tp *TransactionProvider) GenerateID(ctx context.Context, auth AuthCredentials, method, targetURL string) (string, error) {
	tp.mu.Lock()
	ct := tp.cached
	expired := ct == nil || time.Now().After(tp.expiresAt)
	tp.mu.Unlock()

	if expired {
		var err error
		ct, err = tp.Refresh(ctx, auth)
		if err != nil {
			return "", err
		}
	}
	return ct.GenerateID(method, targetURL)
}

// Refresh forces fetching fresh x.com home HTML and transaction bundle keys (supporting both
// legacy `responsive-web` `ondemand.s.<hash>a.js` and 2026 `x-web` `entry-client -> startup-dynamic -> tx chunk`).
func (tp *TransactionProvider) Refresh(ctx context.Context, auth AuthCredentials) (*ClientTransaction, error) {
	homeHTML, err := tp.fetchHomePage(ctx, auth)
	if err != nil {
		return nil, err
	}

	var bundleJS string
	if ondemandURL, odErr := extractOndemandURL(homeHTML, tp.ondemandOrigin); odErr == nil {
		if tp.ondemandOrigin == "https://abs.twimg.com" && !reOndemandJSURL.MatchString(ondemandURL) {
			return nil, errors.New("twitter: rejected untrusted ondemand.s script URL")
		}
		bundleJS, err = tp.fetchPublicScript(ctx, ondemandURL)
		if err != nil {
			return nil, err
		}
	} else {
		bundleJS, err = tp.fetchXWebTransactionBundle(ctx, homeHTML)
		if err != nil {
			return nil, err
		}
	}

	ct, err := NewClientTransaction(homeHTML, bundleJS)
	if err != nil {
		return nil, err
	}

	tp.mu.Lock()
	tp.cached = ct
	tp.expiresAt = time.Now().Add(txCacheTTL)
	tp.mu.Unlock()
	return ct, nil
}

// fetchPublicScript downloads a public JS bundle from abs.twimg.com (or test origin) strictly WITHOUT user credentials.
func (tp *TransactionProvider) fetchPublicScript(ctx context.Context, scriptURL string) (string, error) {
	jsReq, err := http.NewRequestWithContext(ctx, http.MethodGet, scriptURL, nil)
	if err != nil {
		return "", err
	}
	jsReq.Header.Set("User-Agent", defaultTwitterUA)
	jsReq.Header.Set("Referer", "https://x.com/")

	jsResp, err := tp.client.DoNoRedirect(jsReq)
	if err != nil {
		return "", err
	}
	jsBytes, err := httpx.ReadResponseBody(jsResp, 8<<20)
	if err != nil {
		return "", err
	}
	if jsResp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("twitter: script %s HTTP %d", scriptURL, jsResp.StatusCode)
	}
	return string(jsBytes), nil
}

// fetchXWebTransactionBundle resolves the 3-hop `x-web` ES module bundle chain:
// HTML (`entry-client-*.js`) -> `assets/startup-dynamic-*.js` -> `assets/<tx_chunk>.js`.
func (tp *TransactionProvider) fetchXWebTransactionBundle(ctx context.Context, homeHTML string) (string, error) {
	origin := strings.TrimRight(strings.TrimSpace(tp.ondemandOrigin), "/")
	if origin == "" {
		origin = "https://abs.twimg.com"
	}

	entryMatch := reXWebEntryJS.FindStringSubmatch(homeHTML)
	if len(entryMatch) != 2 || entryMatch[1] == "" {
		return "", errors.New("twitter: unable to locate ondemand.s or x-web entry-client bundle in x.com page")
	}
	entryURL := origin + "/x-web/x-web/" + entryMatch[1]
	if origin == "https://abs.twimg.com" && !reXWebAssetURL.MatchString(entryURL) {
		return "", errors.New("twitter: rejected untrusted x-web entry-client URL")
	}

	entryJS, err := tp.fetchPublicScript(ctx, entryURL)
	if err != nil {
		return "", err
	}

	dynMatch := reXWebStartupDynJS.FindStringSubmatch(entryJS)
	if len(dynMatch) != 2 || dynMatch[1] == "" {
		return "", errors.New("twitter: unable to locate startup-dynamic bundle in x-web entry-client")
	}
	dynURL := origin + "/x-web/x-web/assets/" + dynMatch[1]
	if origin == "https://abs.twimg.com" && !reXWebAssetURL.MatchString(dynURL) {
		return "", errors.New("twitter: rejected untrusted x-web startup-dynamic URL")
	}

	dynJS, err := tp.fetchPublicScript(ctx, dynURL)
	if err != nil {
		return "", err
	}

	searchRegion := dynJS
	if hdrIdx := strings.Index(strings.ToLower(dynJS), "x-client-transaction-id"); hdrIdx >= 0 {
		lo := hdrIdx - 1200
		if lo < 0 {
			lo = 0
		}
		hi := hdrIdx + 400
		if hi > len(dynJS) {
			hi = len(dynJS)
		}
		searchRegion = dynJS[lo:hi]
	}

	txMatch := reXWebTxChunkJS.FindStringSubmatch(searchRegion)
	if len(txMatch) != 2 || txMatch[1] == "" {
		txMatch = reXWebTxChunkJS.FindStringSubmatch(dynJS)
	}
	if len(txMatch) != 2 || txMatch[1] == "" {
		return "", errors.New("twitter: unable to locate transaction chunk import in x-web startup-dynamic")
	}

	txURL := origin + "/x-web/x-web/assets/" + txMatch[1]
	if origin == "https://abs.twimg.com" && !reXWebAssetURL.MatchString(txURL) {
		return "", errors.New("twitter: rejected untrusted x-web transaction chunk URL")
	}

	return tp.fetchPublicScript(ctx, txURL)
}

func (tp *TransactionProvider) fetchHomePage(ctx context.Context, auth AuthCredentials) (string, error) {
	currentURL := tp.homePageURL
	var bodyStr string

	// Hop-by-hop manual redirect following with strict shareurl credential boundary checks.
	for hop := 0; hop <= txMaxHomeRedirects; hop++ {
		if _, err := shareurl.ParseForPlatform(currentURL, "twitter"); err != nil {
			return "", err
		}

		req, err := http.NewRequestWithContext(ctx, http.MethodGet, currentURL, nil)
		if err != nil {
			return "", err
		}
		req.Header.Set("User-Agent", defaultTwitterUA)
		req.Header.Set("Accept-Language", "en-US,en;q=0.9")
		req.Header.Set("Cache-Control", "no-cache")
		req.Header.Set("Referer", "https://x.com/")
		req.Header.Set("X-Twitter-Active-User", "yes")
		req.Header.Set("X-Twitter-Client-Language", "en")
		if ck := auth.CookieForURL(currentURL); ck != "" {
			req.Header.Set("Cookie", ck)
		}

		resp, err := tp.client.DoNoRedirect(req)
		if err != nil {
			return "", err
		}

		if httpx.IsRedirectStatus(resp.StatusCode) {
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
			_ = resp.Body.Close()

			locs := resp.Header.Values("Location")
			if len(locs) != 1 {
				return "", errors.New("twitter: invalid redirect Location on x.com/home")
			}
			nextURL, parseErr := req.URL.Parse(strings.TrimSpace(locs[0]))
			if parseErr != nil || nextURL == nil {
				return "", errors.New("twitter: malformed redirect Location on x.com/home")
			}
			parsedNext, valErr := shareurl.ParseForPlatform(nextURL.String(), "twitter")
			if valErr != nil {
				return "", valErr
			}
			currentURL = parsedNext.RequestURL()
			continue
		}

		rawBody, readErr := httpx.ReadResponseBody(resp, 8<<20)
		if readErr != nil {
			return "", readErr
		}
		if resp.StatusCode != http.StatusOK {
			return "", fmt.Errorf("twitter: x.com/home HTTP %d", resp.StatusCode)
		}
		bodyStr = string(rawBody)
		break
	}

	if bodyStr == "" {
		return "", errors.New("twitter: exceeded x.com/home redirect limit")
	}

	// Handle guest x.com migration meta-refresh & form POST when cookieless (matching handle_x_migration).
	if !auth.HasAuth {
		if migURL := reMigrationRefresh.FindString(bodyStr); migURL != "" {
			if parsedMig, err := shareurl.ParseForPlatform(migURL, "twitter"); err == nil {
				req, err := http.NewRequestWithContext(ctx, http.MethodGet, parsedMig.RequestURL(), nil)
				if err == nil {
					req.Header.Set("User-Agent", defaultTwitterUA)
					req.Header.Set("Referer", "https://x.com/")
					if resp, doErr := tp.client.DoNoRedirect(req); doErr == nil {
						if b, rErr := httpx.ReadResponseBody(resp, 8<<20); rErr == nil && resp.StatusCode == http.StatusOK {
							bodyStr = string(b)
						}
					}
				}
			}
		}

		if formMatch := reMigrationForm.FindStringSubmatch(bodyStr); len(formMatch) == 2 {
			actionURL := "https://x.com/x/migrate"
			if am := reFormAction.FindStringSubmatch(formMatch[0]); len(am) == 2 && strings.TrimSpace(am[1]) != "" {
				actionURL = strings.TrimSpace(am[1])
			}
			if parsedAct, err := shareurl.ParseForPlatform(actionURL, "twitter"); err == nil {
				formVals := url.Values{}
				for _, inp := range reFormInput.FindAllString(formMatch[1], -1) {
					nm := reInputName.FindStringSubmatch(inp)
					vm := reInputValue.FindStringSubmatch(inp)
					if len(nm) == 2 && nm[1] != "" {
						val := ""
						if len(vm) == 2 {
							val = vm[1]
						}
						formVals.Set(nm[1], val)
					}
				}
				req, err := http.NewRequestWithContext(ctx, http.MethodPost, parsedAct.RequestURL(), strings.NewReader(formVals.Encode()))
				if err == nil {
					req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
					req.Header.Set("User-Agent", defaultTwitterUA)
					req.Header.Set("Referer", "https://x.com/")
					if resp, doErr := tp.client.DoNoRedirect(req); doErr == nil {
						if b, rErr := httpx.ReadResponseBody(resp, 8<<20); rErr == nil && resp.StatusCode == http.StatusOK {
							bodyStr = string(b)
						}
					}
				}
			}
		}
	}

	return bodyStr, nil
}
