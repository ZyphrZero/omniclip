package assets

import (
	"bytes"
	"compress/flate"
	"compress/gzip"
	"compress/zlib"
	"context"
	"encoding/binary"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"

	"github.com/ZyphrZero/omniclip/internal/httpx"
	"github.com/ZyphrZero/omniclip/internal/shareurl"
)

const (
	defaultBiliCommentBaseURL = "https://comment.bilibili.com"
	danmakuSegmentSeconds     = 360
	maxDanmakuSegments        = 100
	maxDanmakuBodyBytes       = 16 << 20
	maxDanmakuInflatedBytes   = 32 << 20
)

// DanmakuRequest configures FetchDanmaku for a Bilibili video episode.
type DanmakuRequest struct {
	CID         int64
	AID         int64
	DurationSec int64 // Used to compute ceil(duration/360) 6-minute protobuf segments; defaults to 1.
	Cookie      string
	APIBaseURL  string // Optional override for testing; defaults to https://api.bilibili.com.
	XMLBaseURL  string // Optional override for testing; defaults to https://comment.bilibili.com.
}

// DanmakuElem represents a single Bilibili danmaku item decoded from protobuf or XML.
type DanmakuElem struct {
	ID       int64  `json:"id"`
	Progress int32  `json:"progress"` // Milliseconds from start of video.
	Mode     int32  `json:"mode"`     // 1-3: scroll, 4: bottom, 5: top, 6: reverse, 7: pos.
	FontSize int32  `json:"fontsize"`
	Color    uint32 `json:"color"`
	MidHash  string `json:"mid_hash"`
	Content  string `json:"content"`
	CTime    int64  `json:"ctime"`
	Weight   int32  `json:"weight,omitempty"`
	Pool     int32  `json:"pool,omitempty"`
	IDStr    string `json:"id_str,omitempty"`
}

// DecodeDmSegMobileReply decodes Bilibili's protobuf `DmSegMobileReply` wire bytes
// (`repeated DanmakuElem elems = 1`) in pure Go stdlib without third-party dependencies.
// Unknown fields are skipped safely while enforcing strict length bounds.
func DecodeDmSegMobileReply(data []byte) ([]DanmakuElem, error) {
	if len(data) == 0 {
		return nil, nil
	}

	var elems []DanmakuElem
	rem := data

	for len(rem) > 0 {
		fieldNum, wireType, n, err := consumeProtoTag(rem)
		if err != nil {
			return nil, fmt.Errorf("bilibili assets: decode DmSegMobileReply tag: %w", err)
		}
		rem = rem[n:]

		if fieldNum == 1 && wireType == 2 {
			msgBytes, consumed, err := consumeProtoBytes(rem)
			if err != nil {
				return nil, fmt.Errorf("bilibili assets: decode DmSegMobileReply.elems: %w", err)
			}
			rem = rem[consumed:]

			elem, err := decodeDanmakuElem(msgBytes)
			if err != nil {
				return nil, fmt.Errorf("bilibili assets: decode DanmakuElem: %w", err)
			}
			elems = append(elems, elem)
			continue
		}

		skipped, err := skipProtoField(rem, wireType)
		if err != nil {
			return nil, fmt.Errorf("bilibili assets: skip DmSegMobileReply field %d: %w", fieldNum, err)
		}
		rem = rem[skipped:]
	}

	return elems, nil
}

func decodeDanmakuElem(data []byte) (DanmakuElem, error) {
	var elem DanmakuElem
	rem := data

	for len(rem) > 0 {
		fieldNum, wireType, n, err := consumeProtoTag(rem)
		if err != nil {
			return elem, err
		}
		rem = rem[n:]

		switch fieldNum {
		case 1: // int64 id
			if wireType != 0 {
				return elem, fmt.Errorf("unexpected wire type %d for field id", wireType)
			}
			v, c, err := consumeProtoVarint(rem)
			if err != nil {
				return elem, err
			}
			elem.ID = int64(v)
			rem = rem[c:]

		case 2: // int32 progress
			if wireType != 0 {
				return elem, fmt.Errorf("unexpected wire type %d for field progress", wireType)
			}
			v, c, err := consumeProtoVarint(rem)
			if err != nil {
				return elem, err
			}
			elem.Progress = int32(v)
			rem = rem[c:]

		case 3: // int32 mode
			if wireType != 0 {
				return elem, fmt.Errorf("unexpected wire type %d for field mode", wireType)
			}
			v, c, err := consumeProtoVarint(rem)
			if err != nil {
				return elem, err
			}
			elem.Mode = int32(v)
			rem = rem[c:]

		case 4: // int32 fontsize
			if wireType != 0 {
				return elem, fmt.Errorf("unexpected wire type %d for field fontsize", wireType)
			}
			v, c, err := consumeProtoVarint(rem)
			if err != nil {
				return elem, err
			}
			elem.FontSize = int32(v)
			rem = rem[c:]

		case 5: // uint32 color
			if wireType != 0 {
				return elem, fmt.Errorf("unexpected wire type %d for field color", wireType)
			}
			v, c, err := consumeProtoVarint(rem)
			if err != nil {
				return elem, err
			}
			elem.Color = uint32(v)
			rem = rem[c:]

		case 6: // string midHash
			if wireType != 2 {
				return elem, fmt.Errorf("unexpected wire type %d for field midHash", wireType)
			}
			b, c, err := consumeProtoBytes(rem)
			if err != nil {
				return elem, err
			}
			elem.MidHash = string(b)
			rem = rem[c:]

		case 7: // string content
			if wireType != 2 {
				return elem, fmt.Errorf("unexpected wire type %d for field content", wireType)
			}
			b, c, err := consumeProtoBytes(rem)
			if err != nil {
				return elem, err
			}
			elem.Content = string(b)
			rem = rem[c:]

		case 8: // int64 ctime
			if wireType != 0 {
				return elem, fmt.Errorf("unexpected wire type %d for field ctime", wireType)
			}
			v, c, err := consumeProtoVarint(rem)
			if err != nil {
				return elem, err
			}
			elem.CTime = int64(v)
			rem = rem[c:]

		case 9: // int32 weight
			if wireType != 0 {
				return elem, fmt.Errorf("unexpected wire type %d for field weight", wireType)
			}
			v, c, err := consumeProtoVarint(rem)
			if err != nil {
				return elem, err
			}
			elem.Weight = int32(v)
			rem = rem[c:]

		case 11: // int32 pool
			if wireType != 0 {
				return elem, fmt.Errorf("unexpected wire type %d for field pool", wireType)
			}
			v, c, err := consumeProtoVarint(rem)
			if err != nil {
				return elem, err
			}
			elem.Pool = int32(v)
			rem = rem[c:]

		case 12: // string idStr
			if wireType != 2 {
				return elem, fmt.Errorf("unexpected wire type %d for field idStr", wireType)
			}
			b, c, err := consumeProtoBytes(rem)
			if err != nil {
				return elem, err
			}
			elem.IDStr = string(b)
			rem = rem[c:]

		default:
			skipped, err := skipProtoField(rem, wireType)
			if err != nil {
				return elem, err
			}
			rem = rem[skipped:]
		}
	}

	return elem, nil
}

func consumeProtoTag(buf []byte) (fieldNum uint64, wireType uint8, n int, err error) {
	v, c, err := consumeProtoVarint(buf)
	if err != nil {
		return 0, 0, 0, err
	}
	fieldNum = v >> 3
	wireType = uint8(v & 0x7)
	if fieldNum == 0 {
		return 0, 0, 0, errors.New("invalid protobuf field number 0")
	}
	return fieldNum, wireType, c, nil
}

func consumeProtoVarint(buf []byte) (uint64, int, error) {
	v, n := binary.Uvarint(buf)
	if n == 0 {
		return 0, 0, io.ErrUnexpectedEOF
	}
	if n < 0 {
		return 0, 0, errors.New("protobuf varint overflow")
	}
	return v, n, nil
}

func consumeProtoBytes(buf []byte) ([]byte, int, error) {
	length, n, err := consumeProtoVarint(buf)
	if err != nil {
		return nil, 0, err
	}
	rem := buf[n:]
	if length > uint64(len(rem)) {
		return nil, 0, io.ErrUnexpectedEOF
	}
	end := int(length)
	return rem[:end], n + end, nil
}

func skipProtoField(buf []byte, wireType uint8) (int, error) {
	switch wireType {
	case 0: // Varint
		_, n, err := consumeProtoVarint(buf)
		return n, err
	case 1: // 64-bit
		if len(buf) < 8 {
			return 0, io.ErrUnexpectedEOF
		}
		return 8, nil
	case 2: // Length-delimited
		_, n, err := consumeProtoBytes(buf)
		return n, err
	case 5: // 32-bit
		if len(buf) < 4 {
			return 0, io.ErrUnexpectedEOF
		}
		return 4, nil
	default:
		return 0, fmt.Errorf("unsupported protobuf wire type %d", wireType)
	}
}

// FetchDanmaku retrieves danmaku segments from `/x/v2/dm/wbi/web/seg.so` (1 segment per 6 minutes)
// and falls back cleanly to `https://comment.bilibili.com/{cid}.xml` if the protobuf endpoint fails.
func FetchDanmaku(ctx context.Context, client *httpx.Client, req DanmakuRequest, signWBI WBISignFunc) ([]DanmakuElem, error) {
	if req.CID <= 0 {
		return nil, errors.New("bilibili assets: cid must be positive")
	}
	if client == nil {
		client = httpx.NewDefaultClient()
	}

	elems, segErr := fetchDanmakuProtobuf(ctx, client, req, signWBI)
	if segErr == nil {
		return normalizeDanmakuElems(elems), nil
	}

	xmlElems, xmlErr := fetchDanmakuXMLFallback(ctx, client, req)
	if xmlErr != nil {
		return nil, fmt.Errorf("bilibili assets: fetch danmaku failed (seg.so: %v; xml fallback: %w)", segErr, xmlErr)
	}
	return normalizeDanmakuElems(xmlElems), nil
}

func fetchDanmakuProtobuf(ctx context.Context, client *httpx.Client, req DanmakuRequest, signWBI WBISignFunc) ([]DanmakuElem, error) {
	parts := 1
	if req.DurationSec > 0 {
		parts = int((req.DurationSec + danmakuSegmentSeconds - 1) / danmakuSegmentSeconds)
		if parts < 1 {
			parts = 1
		}
		if parts > maxDanmakuSegments {
			parts = maxDanmakuSegments
		}
	}

	baseURL := strings.TrimRight(strings.TrimSpace(req.APIBaseURL), "/")
	if baseURL == "" {
		baseURL = defaultBiliAPIBaseURL
	}

	var all []DanmakuElem
	for segIdx := 1; segIdx <= parts; segIdx++ {
		params := url.Values{}
		params.Set("type", "1")
		params.Set("oid", strconv.FormatInt(req.CID, 10))
		params.Set("segment_index", strconv.Itoa(segIdx))
		if req.AID > 0 {
			params.Set("pid", strconv.FormatInt(req.AID, 10))
		}

		if signWBI != nil {
			signed, err := signWBI(ctx, params, req.Cookie)
			if err != nil {
				return nil, fmt.Errorf("sign seg.so wbi query: %w", err)
			}
			if signed != nil {
				params = signed
			}
		}

		endpoint := baseURL + "/x/v2/dm/wbi/web/seg.so?" + encodeWBIValues(params)
		headers := map[string]string{
			"User-Agent": httpx.DesktopUA,
			"Referer":    biliReferer,
			"Origin":     biliOrigin,
		}
		if cookie := strings.TrimSpace(req.Cookie); cookie != "" && shareurl.AllowsCredentials("bilibili", endpoint) {
			headers["Cookie"] = cookie
		}

		body, status, respHeader, err := client.GetBytes(ctx, endpoint, headers, maxDanmakuBodyBytes)
		if err != nil {
			return nil, err
		}
		if status == http.StatusNotModified {
			continue
		}
		if status < 200 || status >= 300 {
			return nil, fmt.Errorf("seg.so segment %d returned HTTP %d", segIdx, status)
		}
		if respHeader != nil && strings.Contains(strings.ToLower(respHeader.Get("Content-Type")), "application/json") {
			return nil, fmt.Errorf("seg.so segment %d returned json error response", segIdx)
		}

		decoded, err := DecodeDmSegMobileReply(body)
		if err != nil {
			return nil, err
		}
		all = append(all, decoded...)
	}

	return all, nil
}

func fetchDanmakuXMLFallback(ctx context.Context, client *httpx.Client, req DanmakuRequest) ([]DanmakuElem, error) {
	xmlBase := strings.TrimRight(strings.TrimSpace(req.XMLBaseURL), "/")
	if xmlBase == "" {
		xmlBase = defaultBiliCommentBaseURL
	}
	endpoint := fmt.Sprintf("%s/%d.xml", xmlBase, req.CID)

	// Never send authentication cookies to comment.bilibili.com.
	headers := map[string]string{
		"User-Agent": httpx.DesktopUA,
		"Referer":    biliReferer,
	}

	body, status, _, err := client.GetBytes(ctx, endpoint, headers, maxDanmakuBodyBytes)
	if err != nil {
		return nil, err
	}
	if status < 200 || status >= 300 {
		return nil, fmt.Errorf("comment xml returned HTTP %d", status)
	}
	return ParseDanmakuXML(body)
}

// ParseDanmakuXML parses Bilibili `<i><d p="...">text</d></i>` XML bytes,
// transparently decompressing gzip, zlib, or raw RFC 1951 deflate payloads.
func ParseDanmakuXML(raw []byte) ([]DanmakuElem, error) {
	xmlBytes, err := maybeDecompressDanmakuXML(raw)
	if err != nil {
		return nil, fmt.Errorf("bilibili assets: decompress danmaku xml: %w", err)
	}

	var doc struct {
		XMLName xml.Name `xml:"i"`
		Items   []struct {
			Attr string `xml:"p,attr"`
			Text string `xml:",chardata"`
		} `xml:"d"`
	}
	if err := xml.Unmarshal(xmlBytes, &doc); err != nil {
		return nil, fmt.Errorf("bilibili assets: parse danmaku xml: %w", err)
	}

	elems := make([]DanmakuElem, 0, len(doc.Items))
	for _, item := range doc.Items {
		parts := strings.Split(item.Attr, ",")
		if len(parts) < 5 {
			continue
		}
		sec, err := strconv.ParseFloat(strings.TrimSpace(parts[0]), 64)
		if err != nil {
			continue
		}
		mode, _ := strconv.ParseInt(strings.TrimSpace(parts[1]), 10, 32)
		fontSize, _ := strconv.ParseInt(strings.TrimSpace(parts[2]), 10, 32)
		color, _ := strconv.ParseUint(strings.TrimSpace(parts[3]), 10, 32)
		ctime, _ := strconv.ParseInt(strings.TrimSpace(parts[4]), 10, 64)

		var pool int32
		var midHash string
		var idStr string
		var id int64
		var weight int32

		if len(parts) >= 6 {
			p, _ := strconv.ParseInt(strings.TrimSpace(parts[5]), 10, 32)
			pool = int32(p)
		}
		if len(parts) >= 7 {
			midHash = strings.TrimSpace(parts[6])
		}
		if len(parts) >= 8 {
			idStr = strings.TrimSpace(parts[7])
			if parsedID, parseErr := strconv.ParseInt(idStr, 10, 64); parseErr == nil {
				id = parsedID
			}
		}
		if len(parts) >= 9 {
			w, _ := strconv.ParseInt(strings.TrimSpace(parts[8]), 10, 32)
			weight = int32(w)
		}

		elems = append(elems, DanmakuElem{
			ID:       id,
			Progress: int32(math.Round(sec * 1000)),
			Mode:     int32(mode),
			FontSize: int32(fontSize),
			Color:    uint32(color),
			MidHash:  midHash,
			Content:  item.Text,
			CTime:    ctime,
			Weight:   weight,
			Pool:     pool,
			IDStr:    idStr,
		})
	}

	return elems, nil
}

func maybeDecompressDanmakuXML(raw []byte) ([]byte, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return nil, errors.New("empty danmaku payload")
	}
	// Plain XML starts with '<' (optionally preceded by UTF-8 BOM).
	bomStripped := bytes.TrimPrefix(trimmed, []byte{0xEF, 0xBB, 0xBF})
	if len(bomStripped) > 0 && bomStripped[0] == '<' {
		return bomStripped, nil
	}

	// Gzip header: 0x1F 0x8B
	if len(raw) >= 2 && raw[0] == 0x1f && raw[1] == 0x8b {
		gz, err := gzip.NewReader(bytes.NewReader(raw))
		if err != nil {
			return nil, err
		}
		defer gz.Close()
		return httpx.ReadBodyLimit(gz, maxDanmakuInflatedBytes)
	}

	// Try zlib first, then raw RFC 1951 deflate (used by comment.bilibili.com/{cid}.xml).
	if zr, err := zlib.NewReader(bytes.NewReader(raw)); err == nil {
		defer zr.Close()
		if out, readErr := httpx.ReadBodyLimit(zr, maxDanmakuInflatedBytes); readErr == nil {
			return out, nil
		}
	}

	fr := flate.NewReader(bytes.NewReader(raw))
	defer fr.Close()
	out, err := httpx.ReadBodyLimit(fr, maxDanmakuInflatedBytes)
	if err != nil {
		return nil, err
	}
	return out, nil
}

// FormatDanmakuXML serializes danmaku elements into valid Bilibili `<i>...</i>` XML.
func FormatDanmakuXML(cid int64, elems []DanmakuElem) ([]byte, error) {
	var b bytes.Buffer
	b.WriteString(xml.Header)
	fmt.Fprintf(&b, "<i>\n"+
		"    <chatserver>chat.bilibili.com</chatserver>\n"+
		"    <chatid>%d</chatid>\n"+
		"    <mission>0</mission>\n"+
		"    <maxlimit>1500</maxlimit>\n"+
		"    <state>0</state>\n"+
		"    <real_name>0</real_name>\n"+
		"    <source>k-v</source>\n", cid)

	for _, e := range elems {
		text := stripInvalidXMLChars(e.Content)
		if text == "" {
			continue
		}
		mode := e.Mode
		if mode == 0 {
			mode = 1
		}
		fontSize := e.FontSize
		if fontSize == 0 {
			fontSize = 25
		}
		color := e.Color
		if color == 0 {
			color = 16777215
		}
		dmid := strings.TrimSpace(e.IDStr)
		if dmid == "" {
			dmid = strconv.FormatInt(e.ID, 10)
		}
		uhash := stripInvalidXMLChars(e.MidHash)
		if uhash == "" {
			uhash = "0"
		}

		attr := fmt.Sprintf("%.5f,%d,%d,%d,%d,%d,%s,%s",
			float64(e.Progress)/1000.0, mode, fontSize, color, e.CTime, e.Pool, uhash, dmid)
		if e.Weight > 0 {
			attr += "," + strconv.Itoa(int(e.Weight))
		}

		b.WriteString(`    <d p="`)
		if err := xml.EscapeText(&b, []byte(attr)); err != nil {
			return nil, err
		}
		b.WriteString(`">`)
		if err := xml.EscapeText(&b, []byte(text)); err != nil {
			return nil, err
		}
		b.WriteString("</d>\n")
	}

	b.WriteString("</i>\n")
	return b.Bytes(), nil
}

type scrollTrack struct {
	screenWidth  int
	minGap       int
	lastStime    int64
	lastDuration int64
	lastWidth    int
	lastSpeed    float64
}

func (t *scrollTrack) canFit(stime int64, speed float64) bool {
	if t.lastStime < 0 {
		return true
	}
	cond1 := float64(stime) >= float64(t.lastStime)+(float64(t.lastWidth+t.minGap)/t.lastSpeed)
	cond2 := float64(stime) >= float64(t.lastStime+t.lastDuration)-(float64(t.screenWidth-t.minGap)/speed)
	return cond1 && cond2
}

func (t *scrollTrack) push(stime, durationMS int64, textWidth int, speed float64) {
	t.lastStime = stime
	t.lastDuration = durationMS
	t.lastWidth = textWidth
	t.lastSpeed = speed
}

type staticTrack struct {
	endTime int64
}

func (t *staticTrack) canFit(stime int64) bool {
	return stime >= t.endTime
}

func (t *staticTrack) push(endTime int64) {
	t.endTime = endTime
}

// FormatDanmakuASS converts Bilibili danmaku into a collision-managed ASS v4.00+ script
// supporting scrolling (modes 1–3), bottom (mode 4), and top (mode 5) danmaku.
func FormatDanmakuASS(elems []DanmakuElem, width, height int) string {
	if width <= 0 {
		width = 1280
	}
	if height <= 0 {
		height = 720
	}

	fontSize := max(20, height/20)
	lineHeight := fontSize + 6
	const (
		scrollDurationMS int64 = 10000
		staticDurationMS int64 = 5000
		minGapPx         int   = 100
		displayAreaRatio       = 0.60
	)

	maxRows := max(1, int(float64(height)*displayAreaRatio)/lineHeight)
	scrollTracks := make([]scrollTrack, maxRows)
	for i := range scrollTracks {
		scrollTracks[i] = scrollTrack{
			screenWidth: width,
			minGap:      minGapPx,
			lastStime:   -1,
		}
	}
	topTracks := make([]staticTrack, maxRows)
	bottomTracks := make([]staticTrack, maxRows)
	for i := range maxRows {
		topTracks[i].endTime = -1
		bottomTracks[i].endTime = -1
	}

	sorted := slices.Clone(elems)
	slices.SortStableFunc(sorted, func(a, b DanmakuElem) int {
		if a.Progress < b.Progress {
			return -1
		}
		if a.Progress > b.Progress {
			return 1
		}
		return 0
	})

	var b strings.Builder
	fmt.Fprintf(&b, "[Script Info]\n"+
		"; Script generated by OmniClip\n"+
		"ScriptType: v4.00+\n"+
		"WrapStyle: 2\n"+
		"Collisions: Normal\n"+
		"ScaledBorderAndShadow: yes\n"+
		"PlayResX: %d\n"+
		"PlayResY: %d\n\n"+
		"[V4+ Styles]\n"+
		"Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n"+
		"Style: Default,Microsoft YaHei,%d,&H33FFFFFF,&H330000FF,&H33000000,&H33000000,0,0,0,0,100,100,0,0,1,1.0,0,7,0,0,0,1\n\n"+
		"[Events]\n"+
		"Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n",
		width, height, fontSize,
	)

	for _, e := range sorted {
		text := escapeASSText(e.Content)
		if text == "" {
			continue
		}
		stime := int64(e.Progress)
		if stime < 0 {
			stime = 0
		}

		var (
			durationMS int64
			effectTag  string
			allocated  bool
		)

		switch e.Mode {
		case 0, 1, 2, 3:
			durationMS = scrollDurationMS
			textWidth := estimateDanmakuWidth(e.Content, fontSize)
			speed := float64(width+textWidth) / float64(durationMS)
			for row := range scrollTracks {
				if scrollTracks[row].canFit(stime, speed) {
					scrollTracks[row].push(stime, durationMS, textWidth, speed)
					yPos := row * lineHeight
					effectTag = fmt.Sprintf(`\move(%d,%d,-%d,%d)`, width, yPos, textWidth, yPos)
					allocated = true
					break
				}
			}

		case 5: // Top static
			durationMS = staticDurationMS
			for row := range topTracks {
				if topTracks[row].canFit(stime) {
					topTracks[row].push(stime + durationMS)
					yPos := row * lineHeight
					effectTag = fmt.Sprintf(`\an8\pos(%d,%d)`, width/2, yPos)
					allocated = true
					break
				}
			}

		case 4: // Bottom static
			durationMS = staticDurationMS
			for row := range bottomTracks {
				if bottomTracks[row].canFit(stime) {
					bottomTracks[row].push(stime + durationMS)
					yPos := height - row*lineHeight
					effectTag = fmt.Sprintf(`\an2\pos(%d,%d)`, width/2, yPos)
					allocated = true
					break
				}
			}

		default:
			continue
		}

		if !allocated {
			continue
		}

		colorTag := ""
		if e.Color != 0 && e.Color != 0xFFFFFF {
			bgr := ((e.Color & 0xFF) << 16) | (e.Color & 0xFF00) | ((e.Color >> 16) & 0xFF)
			colorTag = fmt.Sprintf(`\c&H%06X&`, bgr)
		}

		fmt.Fprintf(&b, "Dialogue: 0,%s,%s,Default,,0,0,0,,{%s%s}%s\n",
			formatASSTimeMS(stime), formatASSTimeMS(stime+durationMS), effectTag, colorTag, text)
	}

	return b.String()
}

func estimateDanmakuWidth(text string, fontSize int) int {
	var units float64
	for _, r := range text {
		if r == '\r' || r == '\n' {
			continue
		}
		if r >= 0x1100 {
			units += 1.0
		} else {
			units += 0.55
		}
	}
	w := int(math.Ceil(units * float64(fontSize)))
	if w < fontSize {
		return fontSize
	}
	return w
}

func normalizeDanmakuElems(elems []DanmakuElem) []DanmakuElem {
	if len(elems) == 0 {
		return nil
	}
	out := make([]DanmakuElem, 0, len(elems))
	seenID := make(map[int64]struct{}, len(elems))
	seenIDStr := make(map[string]struct{}, len(elems))

	for _, e := range elems {
		if strings.TrimSpace(e.Content) == "" {
			continue
		}
		if e.ID != 0 {
			if _, dup := seenID[e.ID]; dup {
				continue
			}
			seenID[e.ID] = struct{}{}
		} else if e.IDStr != "" {
			if _, dup := seenIDStr[e.IDStr]; dup {
				continue
			}
			seenIDStr[e.IDStr] = struct{}{}
		}
		out = append(out, e)
	}

	slices.SortStableFunc(out, func(a, b DanmakuElem) int {
		if a.Progress < b.Progress {
			return -1
		}
		if a.Progress > b.Progress {
			return 1
		}
		return 0
	})
	return out
}

func stripInvalidXMLChars(s string) string {
	return strings.Map(func(r rune) rune {
		if r == 0x09 || r == 0x0A || r == 0x0D ||
			(r >= 0x20 && r <= 0xD7FF) ||
			(r >= 0xE000 && r <= 0xFFFD) ||
			(r >= 0x10000 && r <= 0x10FFFF) {
			return r
		}
		return -1
	}, s)
}
