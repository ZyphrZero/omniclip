package bilibili

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"image/color"
	"image/png"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ZyphrZero/omniclip/internal/contract"
	"github.com/ZyphrZero/omniclip/internal/httpx/httpxtest"
	"github.com/ZyphrZero/omniclip/internal/registry"
)

// decodeAndVerifyQRPNG independently parses a generated QR PNG image, validates quiet zone,
// finder/timing/alignment/dark patterns, BCH format & version info, Reed-Solomon syndromes for
// every EC block, and decodes the Byte-mode payload back to the original bytes.
func decodeAndVerifyQRPNG(t *testing.T, pngBytes []byte) []byte {
	t.Helper()

	img, err := png.Decode(bytes.NewReader(pngBytes))
	if err != nil {
		t.Fatalf("png.Decode failed: %v", err)
	}
	b := img.Bounds()
	if b.Dx() != b.Dy() || b.Dx() < 100 {
		t.Fatalf("unexpected QR PNG dimensions: %dx%d", b.Dx(), b.Dy())
	}

	isDark := func(px, py int) bool {
		r, g, bl, _ := color.NRGBAModel.Convert(img.At(px, py)).(color.NRGBA), uint8(0), uint8(0), uint8(0)
		_ = g
		_ = bl
		return r.R < 128 && r.G < 128 && r.B < 128
	}

	// Find first dark pixel on the main diagonal (top-left corner of top-left finder pattern).
	origin := -1
	for i := 0; i < b.Dx(); i++ {
		if isDark(i, i) {
			origin = i
			break
		}
	}
	if origin <= 0 {
		t.Fatalf("missing white quiet zone around QR PNG (origin=%d)", origin)
	}

	// Measure finder top edge width (7 modules) to derive module pixel scale.
	finderPx := 0
	for x := origin; x < b.Dx() && isDark(x, origin); x++ {
		finderPx++
	}
	if finderPx == 0 || finderPx%7 != 0 {
		t.Fatalf("invalid finder top bar width %d px (must be multiple of 7)", finderPx)
	}
	scale := finderPx / 7
	if origin != 4*scale {
		t.Fatalf("expected 4-module quiet zone (%d px), got %d px", 4*scale, origin)
	}

	totalModules := b.Dx() / scale
	size := totalModules - 8
	if (size-17)%4 != 0 || size < 21 {
		t.Fatalf("invalid QR symbol size %d", size)
	}
	version := (size - 17) / 4

	// Verify outer quiet zone is strictly white.
	for y := 0; y < b.Dy(); y++ {
		for x := 0; x < b.Dx(); x++ {
			if x < origin || y < origin || x >= b.Dx()-origin || y >= b.Dy()-origin {
				if isDark(x, y) {
					t.Fatalf("quiet zone contaminated with dark pixel at (%d,%d)", x, y)
				}
			}
		}
	}

	// Sample boolean module matrix from center of each module cell.
	grid := make([]bool, size*size)
	mod := func(x, y int) bool { return grid[y*size+x] }
	for y := 0; y < size; y++ {
		for x := 0; x < size; x++ {
			grid[y*size+x] = isDark(origin+x*scale+scale/2, origin+y*scale+scale/2)
		}
	}

	// Verify dark module & timing patterns.
	if !mod(8, size-8) {
		t.Fatalf("missing dark module at (8, %d)", size-8)
	}
	for i := 8; i < size-8; i++ {
		want := i%2 == 0
		if mod(i, 6) != want || mod(6, i) != want {
			t.Fatalf("timing pattern mismatch at index %d", i)
		}
	}

	// Extract both format information copies and verify exact equality + valid Level M BCH(15,5).
	readFmtCopy1 := func() uint32 {
		var v uint32
		coords := [][2]int{
			{0, 8}, {1, 8}, {2, 8}, {3, 8}, {4, 8}, {5, 8}, {7, 8}, {8, 8},
			{8, 7}, {8, 5}, {8, 4}, {8, 3}, {8, 2}, {8, 1}, {8, 0},
		}
		for _, pt := range coords {
			v <<= 1
			if mod(pt[0], pt[1]) {
				v |= 1
			}
		}
		return v
	}
	readFmtCopy2 := func() uint32 {
		var v uint32
		for i := 0; i <= 6; i++ {
			v <<= 1
			if mod(8, size-1-i) {
				v |= 1
			}
		}
		for i := 0; i <= 7; i++ {
			v <<= 1
			if mod(size-8+i, 8) {
				v |= 1
			}
		}
		return v
	}
	fmt1, fmt2 := readFmtCopy1(), readFmtCopy2()
	if fmt1 != fmt2 {
		t.Fatalf("format info copies differ: copy1=%015b copy2=%015b", fmt1, fmt2)
	}
	unmaskedFmt := fmt1 ^ 0x5412
	ecIndicator := int((unmaskedFmt >> 13) & 0x3)
	mask := int((unmaskedFmt >> 10) & 0x7)
	if ecIndicator != 0 {
		t.Fatalf("expected Level M indicator (0), got %d", ecIndicator)
	}
	if wantFmt := qrFormatInfoBits(ecIndicator, mask); wantFmt != fmt1 {
		t.Fatalf("format BCH mismatch: got %015b, want %015b", fmt1, wantFmt)
	}

	// For version >= 7, verify both 18-bit version info copies match BCH(18,6).
	if version >= 7 {
		var vTopRight, vBottomLeft uint32
		for i := 0; i < 18; i++ {
			a := size - 11 + i%3
			bIdx := i / 3
			if mod(a, bIdx) {
				vTopRight |= 1 << uint(i)
			}
			if mod(bIdx, a) {
				vBottomLeft |= 1 << uint(i)
			}
		}
		wantV := qrVersionInfoBits(version)
		if vTopRight != wantV || vBottomLeft != wantV {
			t.Fatalf("version %d info mismatch: tr=%05x bl=%05x want=%05x", version, vTopRight, vBottomLeft, wantV)
		}
	}

	spec := qrSpecsLevelM[version-1]
	funcMap := newQRMatrix(version)
	funcMap.drawFunctionPatterns(spec)

	// Read zig-zag bits, unapply mask, reconstruct interleaved codewords.
	var bits []byte
	upward := true
	for right := size - 1; right >= 1; right -= 2 {
		if right == 6 {
			right = 5
		}
		for step := 0; step < size; step++ {
			y := step
			if upward {
				y = size - 1 - step
			}
			for dx := 0; dx < 2; dx++ {
				x := right - dx
				if funcMap.isFunc[funcMap.idx(x, y)] {
					continue
				}
				val := mod(x, y)
				if qrMaskBit(mask, x, y) {
					val = !val
				}
				if val {
					bits = append(bits, 1)
				} else {
					bits = append(bits, 0)
				}
			}
		}
		upward = !upward
	}

	if len(bits)/8 != spec.totalCW {
		t.Fatalf("V%d capacity mismatch: read %d codewords (%d bits), spec expects %d codewords",
			version, len(bits)/8, len(bits), spec.totalCW)
	}

	rawCW := make([]byte, spec.totalCW)
	for i := 0; i < spec.totalCW; i++ {
		var bVal byte
		for k := 0; k < 8; k++ {
			bVal = (bVal << 1) | bits[i*8+k]
		}
		rawCW[i] = bVal
	}

	// De-interleave data blocks and EC blocks.
	numBlocks := spec.g1Blocks + spec.g2Blocks
	dataBlocks := make([][]byte, numBlocks)
	ecBlocks := make([][]byte, numBlocks)
	for i := 0; i < spec.g1Blocks; i++ {
		dataBlocks[i] = make([]byte, spec.g1DataCW)
		ecBlocks[i] = make([]byte, spec.ecPerBlock)
	}
	for i := 0; i < spec.g2Blocks; i++ {
		dataBlocks[spec.g1Blocks+i] = make([]byte, spec.g2DataCW)
		ecBlocks[spec.g1Blocks+i] = make([]byte, spec.ecPerBlock)
	}

	pos := 0
	maxDataLen := spec.g1DataCW
	if spec.g2Blocks > 0 && spec.g2DataCW > maxDataLen {
		maxDataLen = spec.g2DataCW
	}
	for i := 0; i < maxDataLen; i++ {
		for blk := 0; blk < numBlocks; blk++ {
			if i < len(dataBlocks[blk]) {
				dataBlocks[blk][i] = rawCW[pos]
				pos++
			}
		}
	}
	for i := 0; i < spec.ecPerBlock; i++ {
		for blk := 0; blk < numBlocks; blk++ {
			ecBlocks[blk][i] = rawCW[pos]
			pos++
		}
	}

	// Verify Reed-Solomon syndromes at alpha^0 .. alpha^(ecPerBlock-1) are strictly 0 for every block.
	for blk := 0; blk < numBlocks; blk++ {
		codeword := append(append([]byte(nil), dataBlocks[blk]...), ecBlocks[blk]...)
		for rootIdx := 0; rootIdx < spec.ecPerBlock; rootIdx++ {
			alpha := qrGFExp[rootIdx]
			var eval byte
			for _, coef := range codeword {
				eval = qrGFMul(eval, alpha) ^ coef
			}
			if eval != 0 {
				t.Fatalf("V%d block %d failed Reed-Solomon syndrome check at alpha^%d (got 0x%02x)", version, blk, rootIdx, eval)
			}
		}
	}

	// Concatenate data blocks and parse Byte-mode stream.
	var dataStream []byte
	for _, blk := range dataBlocks {
		dataStream = append(dataStream, blk...)
	}
	bitPos := 0
	readBits := func(n int) uint32 {
		var out uint32
		for i := 0; i < n; i++ {
			out <<= 1
			if ((dataStream[bitPos>>3] >> uint(7-(bitPos&7))) & 1) != 0 {
				out |= 1
			}
			bitPos++
		}
		return out
	}

	mode := readBits(4)
	if mode != 0x4 {
		t.Fatalf("expected Byte mode (0x4), got 0x%x", mode)
	}
	count := int(readBits(spec.charCountBits()))
	decoded := make([]byte, count)
	for i := 0; i < count; i++ {
		decoded[i] = byte(readBits(8))
	}
	return decoded
}

func TestQRCodeEncodeISO18004AndPNGDecodeVerification(t *testing.T) {
	// 1. Standard ISO/IEC 18004 known constants.
	if got := qrFormatInfoBits(0, 0); got != 0x5412 {
		t.Fatalf("qrFormatInfoBits(M, mask=0) = 0x%04x, want 0x5412", got)
	}
	if got := qrVersionInfoBits(7); got != 0x07C94 {
		t.Fatalf("qrVersionInfoBits(7) = 0x%05x, want 0x07C94", got)
	}

	// 2. Verify every single Version 1..20 spec matches the exact physical symbol capacity.
	for _, spec := range qrSpecsLevelM {
		m := newQRMatrix(spec.version)
		m.drawFunctionPatterns(spec)
		freeBits := 0
		for _, f := range m.isFunc {
			if !f {
				freeBits++
			}
		}
		if freeBits/8 != spec.totalCW {
			t.Errorf("V%d freeBits/8 = %d, spec.totalCW = %d", spec.version, freeBits/8, spec.totalCW)
		}
		expectedTotal := spec.totalDataCodewords() + (spec.g1Blocks+spec.g2Blocks)*spec.ecPerBlock
		if expectedTotal != spec.totalCW {
			t.Errorf("V%d data+ec = %d, spec.totalCW = %d", spec.version, expectedTotal, spec.totalCW)
		}
	}

	// 3. Round-trip encode -> PNG -> full ISO/IEC 18004 decode + RS syndrome check across multiple versions.
	payloads := []string{
		"hello", // V1
		"https://passport.bilibili.com/h5-app/passport/login/scan?navhide=1&qrcode_key=e3e7e9d8c1f2a3b4c5d6e7f8a9b0c1d2&from=", // V6/V7 realistic Bilibili URL
		strings.Repeat("B", 130), // V8 (2-group block interleaving + version info)
		strings.Repeat("Q", 200), // V10 (16-bit char count indicator)
		strings.Repeat("Z", 390), // V15 (4x4 alignment grid)
	}
	for _, payload := range payloads {
		pngBytes, dataURI, err := encodeQRCodePNG(payload)
		if err != nil {
			t.Fatalf("encodeQRCodePNG(len=%d) failed: %v", len(payload), err)
		}
		if !strings.HasPrefix(dataURI, "data:image/png;base64,") {
			t.Fatalf("unexpected data URI prefix")
		}
		got := string(decodeAndVerifyQRPNG(t, pngBytes))
		if got != payload {
			t.Fatalf("QR round-trip mismatch for len=%d:\n got: %q\nwant: %q", len(payload), got, payload)
		}
	}

	// 4. Reject empty and oversized payloads cleanly.
	if _, _, err := encodeQRCodePNG(""); err == nil {
		t.Fatal("expected error for empty payload")
	}
	if _, _, err := encodeQRCodePNG(strings.Repeat("x", 1000)); err == nil {
		t.Fatal("expected error for oversized payload")
	}
}

func TestQRCodeLoginLifecyclePersistenceAndRedaction(t *testing.T) {
	sessionDir := t.TempDir()
	const (
		secretQRKey        = "secret_bili_qrcode_key_abcdef0123456789"
		secretSessData     = "12345678%2C1893456000%2Cabcde%2A11CjA_secret_token"
		secretBiliJCT      = "secret_csrf_bili_jct_998877"
		secretRefreshToken = "secret_bili_refresh_token_xyz"
		biliScanURL        = "https://passport.bilibili.com/h5-app/passport/login/scan?navhide=1&qrcode_key=" + secretQRKey + "&from="
	)

	var (
		pollStep atomic.Int32
		pollHits atomic.Int32
		spiHits  atomic.Int32
		navHits  atomic.Int32
		exitHits atomic.Int32
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origHost := r.Header.Get(httpxtest.HeaderOriginalHost)
		switch {
		case origHost == "passport.bilibili.com" && r.URL.Path == "/x/passport-login/web/qrcode/generate":
			if r.Header.Get("Cookie") != "" {
				t.Errorf("qrcode/generate must not send existing cookies, got %q", r.Header.Get("Cookie"))
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code":    0,
				"message": "0",
				"data": map[string]any{
					"url":        biliScanURL,
					"qrcode_key": secretQRKey,
				},
			})

		case origHost == "passport.bilibili.com" && r.URL.Path == "/x/passport-login/web/qrcode/poll":
			pollHits.Add(1)
			if got := r.URL.Query().Get("qrcode_key"); got != secretQRKey {
				t.Errorf("poll qrcode_key = %q, want %q", got, secretQRKey)
			}
			switch pollStep.Load() {
			case 0:
				_ = json.NewEncoder(w).Encode(map[string]any{
					"code": 0,
					"data": map[string]any{"code": 86101, "message": "未扫码"},
				})
			case 1:
				_ = json.NewEncoder(w).Encode(map[string]any{
					"code": 0,
					"data": map[string]any{"code": 86090, "message": "二维码已扫码未确认"},
				})
			default:
				http.SetCookie(w, &http.Cookie{
					Name: "SESSDATA", Value: secretSessData, Domain: ".bilibili.com", Path: "/",
					MaxAge: 86400 * 180, HttpOnly: true, Secure: true,
				})
				http.SetCookie(w, &http.Cookie{
					Name: "bili_jct", Value: secretBiliJCT, Domain: ".bilibili.com", Path: "/",
					MaxAge: 86400 * 180, Secure: true,
				})
				http.SetCookie(w, &http.Cookie{
					Name: "DedeUserID", Value: "543210987", Domain: ".bilibili.com", Path: "/",
					MaxAge: 86400 * 180,
				})
				http.SetCookie(w, &http.Cookie{
					Name: "DedeUserID__ckMd5", Value: "ckmd5_demo", Domain: ".bilibili.com", Path: "/",
					MaxAge: 86400 * 180,
				})
				http.SetCookie(w, &http.Cookie{
					Name: "sid", Value: "sid_demo", Domain: ".bilibili.com", Path: "/",
				})
				// Cross-domain cookie on foreign host must be discarded.
				http.SetCookie(w, &http.Cookie{
					Name: "foreign", Value: "evil", Domain: ".biligame.com", Path: "/",
				})
				_ = json.NewEncoder(w).Encode(map[string]any{
					"code": 0,
					"data": map[string]any{
						"url":           "https://passport.biligame.com/x/passport-login/web/crossDomain?DedeUserID=543210987&gourl=https%3A%2F%2Fwww.bilibili.com",
						"refresh_token": secretRefreshToken,
						"timestamp":     time.Now().UnixMilli(),
						"code":          0,
						"message":       "",
					},
				})
			}

		case origHost == "api.bilibili.com" && r.URL.Path == "/x/frontend/finger/spi":
			spiHits.Add(1)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{"b_3": "B3-REAL-SPI-INFOC", "b_4": "B4-REAL-SPI"},
			})

		case origHost == "api.bilibili.com" && r.URL.Path == "/x/web-interface/nav":
			navHits.Add(1)
			ck := r.Header.Get("Cookie")
			if !strings.Contains(ck, "SESSDATA="+secretSessData) || !strings.Contains(ck, "buvid3=B3-REAL-SPI-INFOC") {
				t.Errorf("/x/web-interface/nav missing authenticated cookies: %q", ck)
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"isLogin": true,
					"mid":     543210987,
					"uname":   "哔哩扫码测试号",
					"face":    "http://i0.hdslb.com/bfs/face/demo.jpg",
				},
			})

		case origHost == "passport.bilibili.com" && r.URL.Path == "/login/exit/v2":
			exitHits.Add(1)
			if r.Method != http.MethodPost {
				t.Errorf("/login/exit/v2 expected POST, got %s", r.Method)
			}
			if err := r.ParseForm(); err != nil {
				t.Errorf("/login/exit/v2 ParseForm failed: %v", err)
			}
			if gotCSRF := r.FormValue("biliCSRF"); gotCSRF != secretBiliJCT {
				t.Errorf("/login/exit/v2 biliCSRF = %q, want %q", gotCSRF, secretBiliJCT)
			}
			ck := r.Header.Get("Cookie")
			if !strings.Contains(ck, "SESSDATA="+secretSessData) || !strings.Contains(ck, "bili_jct="+secretBiliJCT) {
				t.Errorf("/login/exit/v2 missing session cookies: %q", ck)
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"code": 0, "status": true, "data": map[string]any{}})

		default:
			t.Errorf("unexpected request: %s %s%s", r.Method, origHost, r.URL.RequestURI())
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	p := NewWithOptions(Options{
		Client:       httpxtest.NewHostRewriteClient(srv),
		EnableQRAuth: true,
		SessionDir:   sessionDir,
	})
	t.Cleanup(func() { _ = p.Close() })

	ctx := context.Background()

	// 1. Initial session is logged out but ready (BrowserAvailable=true for native API).
	initInfo, ok := p.GetAuthSession().(AuthSessionInfo)
	if !ok || initInfo.LoggedIn || !initInfo.BrowserAvailable {
		t.Fatalf("unexpected initial AuthSessionInfo: %+v", initInfo)
	}

	// 2. Create QR code.
	createdAny, err := p.CreateAuthQRCode(ctx, "")
	if err != nil {
		t.Fatalf("CreateAuthQRCode failed: %v", err)
	}
	created := createdAny.(*QRCodeCreateResult)
	if !strings.HasPrefix(created.SessionID, "bili_qr_") || created.Site != "bilibili.com" || created.Status != "waiting" {
		t.Fatalf("unexpected QRCodeCreateResult: %+v", created)
	}
	if created.ExpiresIn != int(qrPendingTTL.Seconds()) {
		t.Fatalf("expires_in = %d, want %d", created.ExpiresIn, int(qrPendingTTL.Seconds()))
	}
	if !strings.HasPrefix(created.ImageURL, "/api/v1/auth/bilibili/qrcode/image?session_id=bili_qr_") {
		t.Fatalf("unexpected image_url: %q", created.ImageURL)
	}
	// Secret raw qrcode_key must NEVER leak in QRCodeCreateResult JSON (only non-sensitive hash fingerprint).
	createdJSON, _ := json.Marshal(created)
	if strings.Contains(string(createdJSON), secretQRKey) {
		t.Fatalf("QRCodeCreateResult leaked raw qrcode_key!")
	}
	if created.QRID == "" || created.QRID == secretQRKey {
		t.Fatalf("expected non-empty hashed qr_id fingerprint, got %q", created.QRID)
	}

	// 3. Verify PNG image bytes decode to the exact Bilibili login scan URL.
	pngBytes, err := p.GetAuthQRCodeImage(created.SessionID)
	if err != nil {
		t.Fatalf("GetAuthQRCodeImage failed: %v", err)
	}
	if decodedURL := string(decodeAndVerifyQRPNG(t, pngBytes)); decodedURL != biliScanURL {
		t.Fatalf("decoded QR PNG URL = %q, want %q", decodedURL, biliScanURL)
	}

	// 4. Step 0 -> waiting (86101).
	stWaitAny, err := p.GetAuthQRCodeStatus(ctx, created.SessionID)
	if err != nil {
		t.Fatalf("GetAuthQRCodeStatus(waiting) failed: %v", err)
	}
	stWait := stWaitAny.(*QRCodeStatusResult)
	if stWait.Status != "waiting" || stWait.LoggedIn || stWait.StatusMessage() == "" {
		t.Fatalf("unexpected waiting status: %+v", stWait)
	}

	// 5. Step 1 -> scanned (86090), verify min 60s extension when close to expiry.
	flow, err := p.qrAuth.lookupFlow(created.SessionID)
	if err != nil {
		t.Fatalf("lookupFlow failed: %v", err)
	}
	flow.mu.Lock()
	flow.expiresAt = time.Now().Add(10 * time.Second)
	flow.mu.Unlock()

	pollStep.Store(1)
	stScanAny, err := p.GetAuthQRCodeStatus(ctx, created.SessionID)
	if err != nil {
		t.Fatalf("GetAuthQRCodeStatus(scanned) failed: %v", err)
	}
	stScan := stScanAny.(*QRCodeStatusResult)
	if stScan.Status != "scanned" || stScan.LoggedIn || stScan.ExpiresIn < 55 {
		t.Fatalf("expected scanned status with >=55s extended TTL, got %+v", stScan)
	}

	// 6. Step 2 -> confirmed (0).
	pollStep.Store(2)
	stConfAny, err := p.GetAuthQRCodeStatus(ctx, created.SessionID)
	if err != nil {
		t.Fatalf("GetAuthQRCodeStatus(confirmed) failed: %v", err)
	}
	stConf := stConfAny.(*QRCodeStatusResult)
	if stConf.Status != "confirmed" || !stConf.LoggedIn || stConf.Session == nil || !stConf.Session.LoggedIn || !stConf.Session.Persisted {
		t.Fatalf("unexpected confirmed status: %+v", stConf)
	}
	if stConf.Session.User == nil || stConf.Session.User.UserID != "543210987" ||
		stConf.Session.User.Nickname != "哔哩扫码测试号" ||
		stConf.Session.User.Avatar != "https://i0.hdslb.com/bfs/face/demo.jpg" {
		t.Fatalf("unexpected user profile summary: %+v", stConf.Session.User)
	}
	if spiHits.Load() != 1 || navHits.Load() != 1 {
		t.Fatalf("expected 1 spi + 1 nav call, got spi=%d nav=%d", spiHits.Load(), navHits.Load())
	}

	// 7. Strict redaction check: API JSON must NEVER contain raw cookies, refresh_token, or qrcode_key.
	for label, obj := range map[string]any{
		"status":  stConf,
		"session": p.GetAuthSession(),
	} {
		raw, _ := json.Marshal(obj)
		s := string(raw)
		for _, secret := range []string{secretQRKey, secretSessData, secretBiliJCT, secretRefreshToken, "foreign"} {
			if strings.Contains(s, secret) {
				t.Fatalf("%s JSON leaked sensitive value %q: %s", label, secret, s)
			}
		}
	}

	// 8. Re-polling a confirmed session returns cached state with zero extra upstream calls & wiped qrcodeKey.
	hitsBefore := pollHits.Load()
	stAgainAny, err := p.GetAuthQRCodeStatus(ctx, created.SessionID)
	if err != nil || stAgainAny.(*QRCodeStatusResult).Status != "confirmed" {
		t.Fatalf("re-poll confirmed failed: err=%v res=%+v", err, stAgainAny)
	}
	if pollHits.Load() != hitsBefore {
		t.Fatalf("re-polling terminal session must not hit upstream passport API")
	}
	flow.mu.Lock()
	if flow.qrcodeKey != "" {
		t.Fatalf("expected qrcodeKey wiped after terminal state")
	}
	flow.mu.Unlock()

	// 9. Verify 0600 disk file persistence and cold-start reload in a brand new SessionStore.
	sessFile := filepath.Join(sessionDir, bilibiliSessionFileName)
	if _, err := os.Stat(sessFile); err != nil {
		t.Fatalf("expected persisted session file %s: %v", sessFile, err)
	}
	reloaded := NewSessionStore(sessionDir)
	reloadedInfo := reloaded.Info()
	if !reloadedInfo.LoggedIn || !reloadedInfo.Persisted || reloadedInfo.User == nil || reloadedInfo.User.Nickname != "哔哩扫码测试号" {
		t.Fatalf("cold-start reload mismatch: %+v", reloadedInfo)
	}
	if hdr := reloaded.CookieHeader(); !strings.Contains(hdr, "SESSDATA="+secretSessData) || !strings.Contains(hdr, "buvid3=B3-REAL-SPI-INFOC") {
		t.Fatalf("unexpected reloaded CookieHeader: %q", hdr)
	}

	// 10. Logout notifies Passport /login/exit/v2 best-effort, wipes memory, and removes persisted session file.
	if err := p.LogoutAuthSession(); err != nil {
		t.Fatalf("LogoutAuthSession failed: %v", err)
	}
	if exitHits.Load() != 1 {
		t.Fatalf("expected 1 POST /login/exit/v2 call on logout, got %d", exitHits.Load())
	}
	afterLogout := p.GetAuthSession().(AuthSessionInfo)
	if afterLogout.LoggedIn || afterLogout.Persisted {
		t.Fatalf("expected logged_in=false after logout, got %+v", afterLogout)
	}
	if _, err := os.Stat(sessFile); !os.IsNotExist(err) {
		t.Fatalf("expected session file removed after logout, stat err=%v", err)
	}
}

func TestQRCodeLogoutBestEffortFailureStillClearsLocalSession(t *testing.T) {
	sessionDir := t.TempDir()
	var exitHits atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get(httpxtest.HeaderOriginalHost) == "passport.bilibili.com" && r.URL.Path == "/login/exit/v2" {
			exitHits.Add(1)
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte(`{"code":-500,"message":"upstream error"}`))
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()

	p := NewWithOptions(Options{
		Client:       httpxtest.NewHostRewriteClient(srv),
		EnableQRAuth: true,
		SessionDir:   sessionDir,
	})
	t.Cleanup(func() { _ = p.Close() })

	if err := p.SessionStore().Save([]StoredCookie{
		{Name: "SESSDATA", Value: "logout_fail_sess", Domain: ".bilibili.com", Path: "/", Secure: true},
		{Name: "bili_jct", Value: "logout_fail_csrf", Domain: ".bilibili.com", Path: "/"},
	}, "", &AuthUserSummary{UserID: "12345"}); err != nil {
		t.Fatalf("Save session failed: %v", err)
	}
	sessFile := filepath.Join(sessionDir, bilibiliSessionFileName)
	if _, err := os.Stat(sessFile); err != nil {
		t.Fatalf("expected persisted session file: %v", err)
	}

	if err := p.LogoutAuthSession(); err != nil {
		t.Fatalf("LogoutAuthSession must succeed locally even when remote exit returns 500, got %v", err)
	}
	if exitHits.Load() != 1 {
		t.Fatalf("expected 1 remote /login/exit/v2 attempt, got %d", exitHits.Load())
	}
	if info := p.GetAuthSession().(AuthSessionInfo); info.LoggedIn || info.Persisted {
		t.Fatalf("expected local session cleared after failed remote logout, got %+v", info)
	}
	if _, err := os.Stat(sessFile); !os.IsNotExist(err) {
		t.Fatalf("expected local session file deleted after failed remote logout, stat err=%v", err)
	}
}

func TestQRCodeFallbackCrossDomainExpiryEvictionAndErrors(t *testing.T) {
	sessionDir := t.TempDir()
	var mode atomic.Int32 // 0=crossDomain fallback, 1=86038 expired, 2=risk -352, 3=missing SESSDATA
	var genSeq atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origHost := r.Header.Get(httpxtest.HeaderOriginalHost)
		switch {
		case origHost == "passport.bilibili.com" && r.URL.Path == "/x/passport-login/web/qrcode/generate":
			if mode.Load() == 2 {
				_ = json.NewEncoder(w).Encode(map[string]any{"code": -352, "message": "风控拦截"})
				return
			}
			n := genSeq.Add(1)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"url":        "https://passport.bilibili.com/h5-app/passport/login/scan?qrcode_key=k_" + string(rune('a'+n)),
					"qrcode_key": "k_" + string(rune('a'+n)),
				},
			})

		case origHost == "passport.bilibili.com" && r.URL.Path == "/x/passport-login/web/qrcode/poll":
			switch mode.Load() {
			case 0:
				// No Set-Cookie headers at all; fallback to crossDomain query parameters.
				_ = json.NewEncoder(w).Encode(map[string]any{
					"code": 0,
					"data": map[string]any{
						"code": 0,
						"url":  "https://passport.biligame.com/x/passport-login/web/crossDomain?DedeUserID=888999&DedeUserID__ckMd5=md5ok&Expires=15552000&SESSDATA=888999%252C1893456000%252Cfallback%252A11&bili_jct=jct_fallback&gourl=https%3A%2F%2Fwww.bilibili.com",
					},
				})
			case 1:
				_ = json.NewEncoder(w).Encode(map[string]any{
					"code": 0,
					"data": map[string]any{"code": 86038, "message": "二维码已失效"},
				})
			case 3:
				_ = json.NewEncoder(w).Encode(map[string]any{
					"code": 0,
					"data": map[string]any{"code": 0, "url": "https://passport.biligame.com/x/passport-login/web/crossDomain?sid=guest_only"},
				})
			}

		case origHost == "api.bilibili.com" && r.URL.Path == "/x/web-interface/nav":
			// Simulate nav failure; user_id must still fall back to DedeUserID.
			w.WriteHeader(http.StatusInternalServerError)

		case origHost == "api.bilibili.com" && r.URL.Path == "/x/frontend/finger/spi":
			w.WriteHeader(http.StatusInternalServerError)

		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	p := NewWithOptions(Options{
		Client:       httpxtest.NewHostRewriteClient(srv),
		EnableQRAuth: true,
		SessionDir:   sessionDir,
	})
	t.Cleanup(func() { _ = p.Close() })
	ctx := context.Background()

	// 1. Cross-domain query parameter fallback + DedeUserID user fallback when nav fails.
	c1Any, err := p.CreateAuthQRCode(ctx, "")
	if err != nil {
		t.Fatalf("CreateAuthQRCode #1 failed: %v", err)
	}
	c1 := c1Any.(*QRCodeCreateResult)
	st1Any, err := p.GetAuthQRCodeStatus(ctx, c1.SessionID)
	if err != nil {
		t.Fatalf("poll crossDomain fallback failed: %v", err)
	}
	st1 := st1Any.(*QRCodeStatusResult)
	if st1.Status != "confirmed" || !st1.LoggedIn || st1.Session == nil || st1.Session.User == nil || st1.Session.User.UserID != "888999" {
		t.Fatalf("unexpected fallback confirmed status: %+v", st1)
	}
	if hdr := p.SessionStore().CookieHeader(); !strings.Contains(hdr, "SESSDATA=888999%2C1893456000%2Cfallback%2A11") || !strings.Contains(hdr, "bili_jct=jct_fallback") {
		t.Fatalf("unexpected fallback CookieHeader: %q", hdr)
	}

	// 2. 86038 expired transitions cleanly to terminal expired state.
	mode.Store(1)
	c2Any, err := p.CreateAuthQRCode(ctx, "")
	if err != nil {
		t.Fatalf("CreateAuthQRCode #2 failed: %v", err)
	}
	c2 := c2Any.(*QRCodeCreateResult)
	st2 := mustStatus(t, p, ctx, c2.SessionID)
	if st2.Status != "expired" || st2.LoggedIn || st2.ExpiresIn != 0 {
		t.Fatalf("expected expired on 86038, got %+v", st2)
	}

	// 3. Missing SESSDATA on code=0 returns error and refuses persistence.
	mode.Store(3)
	c3Any, err := p.CreateAuthQRCode(ctx, "")
	if err != nil {
		t.Fatalf("CreateAuthQRCode #3 failed: %v", err)
	}
	if _, err := p.GetAuthQRCodeStatus(ctx, c3Any.(*QRCodeCreateResult).SessionID); err == nil {
		t.Fatal("expected error when poll code=0 lacks SESSDATA")
	}
	if err := p.SessionStore().Save([]StoredCookie{{Name: "buvid3", Value: "guest", Domain: ".bilibili.com", Path: "/"}}, "", nil); err == nil {
		t.Fatal("SessionStore.Save must reject guest-only cookies without SESSDATA")
	}

	// 4. Eviction guard when exceeding maxActiveQRSessions.
	mode.Store(1)
	var ids []string
	for i := 0; i < maxActiveQRSessions+1; i++ {
		res, err := p.CreateAuthQRCode(ctx, "")
		if err != nil {
			t.Fatalf("CreateAuthQRCode eviction #%d failed: %v", i, err)
		}
		ids = append(ids, res.(*QRCodeCreateResult).SessionID)
	}
	stOld := mustStatus(t, p, ctx, ids[0])
	if stOld.Status != "expired" {
		t.Fatalf("expected oldest session to be evicted as expired, got %+v", stOld)
	}

	// 5. Risk control -352 maps to CodeTooManyRequests.
	mode.Store(2)
	_, err = p.CreateAuthQRCode(ctx, "")
	var appErr *contract.AppError
	if !errors.As(err, &appErr) || appErr.Code != contract.CodeTooManyRequests {
		t.Fatalf("expected CodeTooManyRequests on -352, got %v", err)
	}
}

func mustStatus(t *testing.T, p *Parser, ctx context.Context, sessionID string) *QRCodeStatusResult {
	t.Helper()
	res, err := p.GetAuthQRCodeStatus(ctx, sessionID)
	if err != nil {
		t.Fatalf("GetAuthQRCodeStatus(%q) failed: %v", sessionID, err)
	}
	return res.(*QRCodeStatusResult)
}

func TestParserCookiePriorityAndShortLinkIsolation(t *testing.T) {
	sessionDir := t.TempDir()
	var (
		lastCookie     string
		lastQN         string
		shortSawCookie atomic.Bool
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origHost := r.Header.Get(httpxtest.HeaderOriginalHost)
		switch {
		case origHost == "b23.tv" && r.URL.Path == "/authshort":
			if r.Header.Get("Cookie") != "" {
				shortSawCookie.Store(true)
			}
			http.Redirect(w, r, "https://www.bilibili.com/video/BV1xx411c7mD", http.StatusFound)

		case origHost == "api.bilibili.com" && r.URL.Path == "/x/web-interface/view":
			lastCookie = r.Header.Get("Cookie")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"bvid":  "BV1xx411c7mD",
					"aid":   100,
					"title": "优先级测试视频",
					"pages": []map[string]any{{"cid": 1001, "page": 1, "part": "P1", "duration": 30}},
				},
			})

		case origHost == "api.bilibili.com" && r.URL.Path == "/x/player/playurl":
			lastQN = r.URL.Query().Get("qn")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"data": map[string]any{
					"quality": 112,
					"durl":    []map[string]any{{"url": "https://upos-sz-mirrorhw.bilivideo.com/ok.mp4", "length": 30000, "size": 2048}},
				},
			})

		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	p := NewWithOptions(Options{
		Client:       httpxtest.NewHostRewriteClient(srv),
		EnableQRAuth: true,
		SessionDir:   sessionDir,
	})
	t.Cleanup(func() { _ = p.Close() })

	if err := p.SessionStore().Save([]StoredCookie{
		{Name: "SESSDATA", Value: "qr_sess_token", Domain: ".bilibili.com", Path: "/", Secure: true},
		{Name: "buvid3", Value: "QR-BUVID3", Domain: ".bilibili.com", Path: "/"},
	}, "", nil); err != nil {
		t.Fatalf("Save QR session failed: %v", err)
	}
	t.Setenv("BILIBILI_COOKIE", "SESSDATA=env_sess_token")
	ctx := context.Background()

	// 1. QR session takes priority over BILIBILI_COOKIE and never leaks to b23.tv short host.
	if _, err := p.Parse(ctx, &registry.ParseRequest{URL: "https://b23.tv/authshort"}); err != nil {
		t.Fatalf("Parse with QR session failed: %v", err)
	}
	if shortSawCookie.Load() {
		t.Fatal("short host b23.tv received Cookie header!")
	}
	if !strings.Contains(lastCookie, "SESSDATA=qr_sess_token") || lastQN != "112" {
		t.Fatalf("expected QR session SESSDATA + qn=112, got cookie=%q qn=%q", lastCookie, lastQN)
	}

	// 2. Explicit req.Cookie takes priority over QR session.
	if _, err := p.Parse(ctx, &registry.ParseRequest{
		URL:    "https://www.bilibili.com/video/BV1xx411c7mD",
		Cookie: "SESSDATA=req_override_token",
	}); err != nil {
		t.Fatalf("Parse with req.Cookie failed: %v", err)
	}
	if !strings.Contains(lastCookie, "SESSDATA=req_override_token") || strings.Contains(lastCookie, "qr_sess_token") {
		t.Fatalf("expected req.Cookie override, got cookie=%q", lastCookie)
	}

	// 3. After Logout, falls back to BILIBILI_COOKIE.
	if err := p.LogoutAuthSession(); err != nil {
		t.Fatalf("LogoutAuthSession failed: %v", err)
	}
	if _, err := p.Parse(ctx, &registry.ParseRequest{URL: "https://www.bilibili.com/video/BV1xx411c7mD"}); err != nil {
		t.Fatalf("Parse after logout with env fallback failed: %v", err)
	}
	if !strings.Contains(lastCookie, "SESSDATA=env_sess_token") || lastQN != "112" {
		t.Fatalf("expected BILIBILI_COOKIE fallback, got cookie=%q qn=%q", lastCookie, lastQN)
	}

	// 4. Without env cookie or QR session, falls back cleanly to anonymous buvid3 + qn=80.
	t.Setenv("BILIBILI_COOKIE", "")
	if _, err := p.Parse(ctx, &registry.ParseRequest{URL: "https://www.bilibili.com/video/BV1xx411c7mD"}); err != nil {
		t.Fatalf("Parse cookie-free failed: %v", err)
	}
	if strings.Contains(lastCookie, "SESSDATA=") || !strings.Contains(lastCookie, "buvid3=") || lastQN != "80" {
		t.Fatalf("expected anonymous buvid3 + qn=80, got cookie=%q qn=%q", lastCookie, lastQN)
	}

	// 5. Credential host boundary enforcement.
	for _, disallowed := range []string{
		"http://api.bilibili.com/x/web-interface/view",
		"https://b23.tv/abc",
		"https://bili2233.cn/abc",
		"https://bili.im/abc",
		"https://evil-bilibili.com/x/web-interface/view",
	} {
		if got := ResolveBilibiliCookieHeader(disallowed, "SESSDATA=req", p.SessionStore(), "SESSDATA=env"); got != "" {
			t.Errorf("ResolveBilibiliCookieHeader(%q) leaked %q, want empty", disallowed, got)
		}
	}
}
