package qrcode

import (
	"strings"
	"testing"
)

func TestEncodeAndDecodeISO18004PNGVerification(t *testing.T) {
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
		"https://music.163.com/login?codekey=a1b2c3d4-e5f6-4789-abcd-ef0123456789",                                             // V4/V5 realistic NetEase URL
		"https://passport.bilibili.com/h5-app/passport/login/scan?navhide=1&qrcode_key=e3e7e9d8c1f2a3b4c5d6e7f8a9b0c1d2&from=", // V6/V7 realistic Bilibili URL
		strings.Repeat("B", 130), // V8 (2-group block interleaving + version info)
		strings.Repeat("Q", 200), // V10 (16-bit char count indicator)
		strings.Repeat("Z", 390), // V15 (4x4 alignment grid)
	}
	for _, payload := range payloads {
		pngBytes, dataURI, err := EncodePNG(payload)
		if err != nil {
			t.Fatalf("EncodePNG(len=%d) failed: %v", len(payload), err)
		}
		if !strings.HasPrefix(dataURI, "data:image/png;base64,") {
			t.Fatalf("unexpected data URI prefix")
		}
		decoded, err := DecodePNG(pngBytes)
		if err != nil {
			t.Fatalf("DecodePNG(len=%d) failed: %v", len(payload), err)
		}
		if string(decoded) != payload {
			t.Fatalf("QR round-trip mismatch for len=%d:\n got: %q\nwant: %q", len(payload), string(decoded), payload)
		}
	}

	// 4. Reject empty and oversized payloads cleanly.
	if _, _, err := EncodePNG(""); err == nil {
		t.Fatal("expected error for empty payload")
	}
	if _, _, err := EncodePNG(strings.Repeat("x", 1000)); err == nil {
		t.Fatal("expected error for oversized payload")
	}
}
