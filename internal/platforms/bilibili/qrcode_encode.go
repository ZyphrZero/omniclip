package bilibili

import "github.com/ZyphrZero/omniclip/internal/qrcode"

// encodeQRCodePNG encodes text into a crisp black-on-white PNG with a standard 4-module quiet zone
// and returns both raw PNG bytes and its `data:image/png;base64,...` URI.
func encodeQRCodePNG(text string) ([]byte, string, error) {
	return qrcode.EncodePNG(text)
}
