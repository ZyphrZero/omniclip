package assets

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/ZyphrZero/omniclip/internal/httpx"
)

// MaxCoverBytes caps cover image downloads at 20 MiB.
const MaxCoverBytes int64 = 20 << 20

// DownloadCover downloads a Bilibili cover image without sending auth cookies,
// detects the image type from magic bytes / Content-Type, and atomically writes
// it to `destPathWithoutExt + ext` via a same-directory temp file and rename.
func DownloadCover(ctx context.Context, client *httpx.Client, coverURL, destPathWithoutExt string) (savedPath string, mimeType string, err error) {
	normURL := normalizeHTTPSURL(coverURL)
	if normURL == "" {
		return "", "", errors.New("bilibili assets: cover URL is empty")
	}
	u, err := url.Parse(normURL)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" {
		return "", "", fmt.Errorf("bilibili assets: invalid cover URL %q", coverURL)
	}
	destBase := strings.TrimSpace(destPathWithoutExt)
	if destBase == "" {
		return "", "", errors.New("bilibili assets: destination path is empty")
	}
	if client == nil {
		client = httpx.NewDefaultClient()
	}

	// Never send authentication cookies when fetching cover assets from CDN hosts.
	headers := map[string]string{
		"User-Agent": httpx.DesktopUA,
		"Referer":    biliReferer,
		"Accept":     "image/avif,image/webp,image/png,image/jpeg,*/*;q=0.8",
	}

	data, status, respHeader, err := client.GetBytes(ctx, normURL, headers, MaxCoverBytes)
	if err != nil {
		return "", "", fmt.Errorf("bilibili assets: download cover: %w", err)
	}
	if status < 200 || status >= 300 {
		return "", "", fmt.Errorf("bilibili assets: cover download returned HTTP %d", status)
	}
	if len(data) == 0 {
		return "", "", errors.New("bilibili assets: cover response body is empty")
	}

	headerCT := ""
	if respHeader != nil {
		headerCT = respHeader.Get("Content-Type")
	}
	ext, detectedMIME, ok := sniffCoverImageType(data, headerCT, u.Path)
	if !ok {
		return "", "", fmt.Errorf("bilibili assets: cover response is not a supported image (content-type %q)", headerCT)
	}

	savedPath = destBase + ext
	if err := writeFileAtomically(savedPath, data); err != nil {
		return "", "", fmt.Errorf("bilibili assets: write cover atomically: %w", err)
	}
	return savedPath, detectedMIME, nil
}

func sniffCoverImageType(data []byte, contentType, urlPath string) (ext string, mimeType string, ok bool) {
	// 1. Sniff magic bytes first (more trustworthy than CDN headers or URL suffixes).
	switch {
	case len(data) >= 3 && data[0] == 0xFF && data[1] == 0xD8 && data[2] == 0xFF:
		return ".jpg", "image/jpeg", true
	case len(data) >= 8 && bytes.Equal(data[:8], []byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A}):
		return ".png", "image/png", true
	case len(data) >= 12 && bytes.Equal(data[:4], []byte("RIFF")) && bytes.Equal(data[8:12], []byte("WEBP")):
		return ".webp", "image/webp", true
	case len(data) >= 6 && (bytes.Equal(data[:6], []byte("GIF87a")) || bytes.Equal(data[:6], []byte("GIF89a"))):
		return ".gif", "image/gif", true
	case isAVIFMagic(data):
		return ".avif", "image/avif", true
	}

	// 2. Fallback to declared Content-Type (ignoring non-image responses such as text/html errors).
	mediaType := ""
	if ct := strings.TrimSpace(contentType); ct != "" {
		if mt, _, err := mime.ParseMediaType(ct); err == nil {
			mediaType = strings.ToLower(mt)
		}
	}
	if mediaType == "" || mediaType == "application/octet-stream" {
		detected := strings.ToLower(http.DetectContentType(data))
		if strings.HasPrefix(detected, "image/") {
			mediaType = detected
		}
	}

	switch mediaType {
	case "image/jpeg", "image/jpg":
		return ".jpg", "image/jpeg", true
	case "image/png":
		return ".png", "image/png", true
	case "image/webp":
		return ".webp", "image/webp", true
	case "image/gif":
		return ".gif", "image/gif", true
	case "image/avif":
		return ".avif", "image/avif", true
	}

	// 3. Reject obvious non-image responses (HTML/JSON/plain text).
	if strings.HasPrefix(mediaType, "text/") || strings.Contains(mediaType, "json") || strings.Contains(mediaType, "xml") {
		return "", "", false
	}

	// 4. Last resort: allow known image URL extension only when Content-Type was opaque octet-stream.
	if mediaType == "application/octet-stream" {
		switch strings.ToLower(filepath.Ext(urlPath)) {
		case ".jpg", ".jpeg":
			return ".jpg", "image/jpeg", true
		case ".png":
			return ".png", "image/png", true
		case ".webp":
			return ".webp", "image/webp", true
		case ".avif":
			return ".avif", "image/avif", true
		}
	}

	return "", "", false
}

func isAVIFMagic(data []byte) bool {
	if len(data) < 12 || !bytes.Equal(data[4:8], []byte("ftyp")) {
		return false
	}
	brand := string(data[8:12])
	return brand == "avif" || brand == "avis"
}

func writeFileAtomically(destPath string, data []byte) error {
	dir := filepath.Dir(destPath)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}

	tmp, err := os.CreateTemp(dir, ".cover-*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = removeFileWithWindowsRetry(tmpPath)
		}
	}()

	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}

	if err := renameFileWithWindowsRetry(tmpPath, destPath); err != nil {
		return err
	}
	cleanup = false
	return nil
}

func renameFileWithWindowsRetry(src, dst string) error {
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

func removeFileWithWindowsRetry(path string) error {
	err := os.Remove(path)
	if err == nil || os.IsNotExist(err) || runtime.GOOS != "windows" {
		return err
	}
	for attempt := 1; attempt <= 4; attempt++ {
		time.Sleep(time.Duration(attempt) * 20 * time.Millisecond)
		if err = os.Remove(path); err == nil || os.IsNotExist(err) {
			return err
		}
	}
	return err
}
