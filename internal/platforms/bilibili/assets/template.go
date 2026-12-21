// Package assets provides Bilibili companion asset utilities in pure Go stdlib:
// safe filename template rendering, Player v2 subtitle/chapter fetching and conversion,
// zero-dependency protobuf danmaku decoding with XML fallback and ASS/XML export,
// FFMETADATA1/Kodi NFO/JSON metadata generation, and atomic cover image downloading.
package assets

import (
	"fmt"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	// DefaultFilenameTemplate is the Bili23-style default filename template with an optional multi-P segment.
	DefaultFilenameTemplate = "{title}<_P{page}_{part}>_{bvid}_{quality}"

	// FallbackFilename is returned when a rendered filename sanitizes to empty.
	FallbackFilename = "bilibili_video"

	// MaxFilenameRunes caps rendered filenames safely below OS path/component limits.
	MaxFilenameRunes = 150

	maxTemplateDepth = 8
)

// TemplateVars supplies metadata fields for RenderFilename.
type TemplateVars struct {
	Title       string
	Part        string
	BVID        string
	AID         string
	CID         string
	EPID        string
	SSID        string
	Page        int
	TotalPages  int
	Quality     string
	Codec       string
	Author      string
	SeriesTitle string
	PublishDate string
	Index       int
}

var windowsReservedNames = map[string]struct{}{
	"CON": {}, "PRN": {}, "AUX": {}, "NUL": {},
	"COM1": {}, "COM2": {}, "COM3": {}, "COM4": {}, "COM5": {},
	"COM6": {}, "COM7": {}, "COM8": {}, "COM9": {},
	"LPT1": {}, "LPT2": {}, "LPT3": {}, "LPT4": {}, "LPT5": {},
	"LPT6": {}, "LPT7": {}, "LPT8": {}, "LPT9": {},
}

type templateNodeKind int

const (
	nodeLiteral templateNodeKind = iota
	nodeField
	nodeOptional
)

type templateNode struct {
	kind     templateNodeKind
	text     string
	field    string
	spec     string
	children []templateNode
}

// RenderFilename renders tmpl against vars using Bili23-style `{var}` placeholders and
// `<...>` optional segments, then strictly sanitizes every substituted field and the final name.
//
// Inside `<...>`, if every `{var}` resolves to blank (empty, `"0"`, or single-part `{page}` /
// identical `{part}` when TotalPages <= 1 && Page <= 1), the entire optional segment is omitted.
// Templates are parsed before variable substitution so `<` or `>` in metadata values cannot inject syntax.
func RenderFilename(tmpl string, vars TemplateVars) string {
	if strings.TrimSpace(tmpl) == "" {
		tmpl = DefaultFilenameTemplate
	}

	nodes, _ := parseTemplateNodes(tmpl, 0, 0)
	rendered, _ := renderNodes(nodes, vars, false)

	// Collapse any dangling separator artifacts produced when placeholders resolved to empty.
	cleaned := SanitizePathSegment(rendered)
	if cleaned == "" {
		return FallbackFilename
	}
	return cleaned
}

// SanitizePathSegment turns an arbitrary string into a single safe filesystem path component.
// It replaces path separators and forbidden characters, strips control characters, neutralizes
// `..` traversal and Windows reserved device names, trims leading/trailing dots and whitespace,
// and caps length to MaxFilenameRunes. Returns "" if nothing safe remains.
func SanitizePathSegment(s string) string {
	if s == "" {
		return ""
	}

	var b strings.Builder
	b.Grow(len(s))
	lastSpace := false

	for _, r := range s {
		switch {
		case r == '\r' || r == '\n' || r == '\t':
			if !lastSpace {
				b.WriteByte(' ')
				lastSpace = true
			}
		case r < 0x20 || r == 0x7f:
			// Strip ASCII control characters.
			continue
		case r == '/' || r == '\\' || r == ':' || r == '*' || r == '?' || r == '"' || r == '<' || r == '>' || r == '|':
			b.WriteByte('_')
			lastSpace = false
		case unicode.IsSpace(r):
			if !lastSpace {
				b.WriteByte(' ')
				lastSpace = true
			}
		default:
			b.WriteRune(r)
			lastSpace = false
		}
	}

	out := b.String()

	// Neutralize any `..` sequence so path traversal substrings can never survive.
	for strings.Contains(out, "..") {
		out = strings.ReplaceAll(out, "..", ".")
	}

	out = trimSpacesAndDots(out)
	if out == "" {
		return ""
	}

	// Cap UTF-8 rune length safely before checking Windows reserved names.
	out = truncateRunes(out, MaxFilenameRunes)
	out = trimSpacesAndDots(out)
	if out == "" {
		return ""
	}

	// Neutralize Windows reserved device names (exact or before first '.').
	if isWindowsReservedName(out) {
		out = "_" + out
		out = truncateRunes(out, MaxFilenameRunes)
		out = trimSpacesAndDots(out)
	}

	return out
}

func sanitizeFieldValue(s string) string {
	if s == "" {
		return ""
	}
	var b strings.Builder
	b.Grow(len(s))
	lastSpace := false
	for _, r := range s {
		switch {
		case r == '\r' || r == '\n' || r == '\t':
			if !lastSpace {
				b.WriteByte(' ')
				lastSpace = true
			}
		case r < 0x20 || r == 0x7f:
			continue
		case r == '/' || r == '\\' || r == ':' || r == '*' || r == '?' || r == '"' || r == '<' || r == '>' || r == '|':
			b.WriteByte('_')
			lastSpace = false
		case unicode.IsSpace(r):
			if !lastSpace {
				b.WriteByte(' ')
				lastSpace = true
			}
		default:
			b.WriteRune(r)
			lastSpace = false
		}
	}
	out := b.String()
	for strings.Contains(out, "..") {
		out = strings.ReplaceAll(out, "..", ".")
	}
	return trimSpacesAndDots(out)
}

func trimSpacesAndDots(s string) string {
	return strings.TrimFunc(s, func(r rune) bool {
		return r == '.' || unicode.IsSpace(r)
	})
}

func truncateRunes(s string, maxRunes int) string {
	if maxRunes <= 0 || utf8.RuneCountInString(s) <= maxRunes {
		return s
	}
	count := 0
	for idx := range s {
		if count == maxRunes {
			return s[:idx]
		}
		count++
	}
	return s
}

func isWindowsReservedName(name string) bool {
	base := name
	if dot := strings.IndexByte(base, '.'); dot >= 0 {
		base = base[:dot]
	}
	base = strings.ToUpper(strings.TrimSpace(base))
	_, reserved := windowsReservedNames[base]
	return reserved
}

func parseTemplateNodes(tmpl string, pos, depth int) ([]templateNode, int) {
	var nodes []templateNode
	var lit strings.Builder

	flushLit := func() {
		if lit.Len() > 0 {
			nodes = append(nodes, templateNode{kind: nodeLiteral, text: lit.String()})
			lit.Reset()
		}
	}

	i := pos
	n := len(tmpl)
	for i < n {
		ch := tmpl[i]
		switch ch {
		case '{':
			if i+1 < n && tmpl[i+1] == '{' {
				lit.WriteByte('{')
				i += 2
				continue
			}
			end := strings.IndexByte(tmpl[i+1:], '}')
			if end < 0 {
				lit.WriteByte('{')
				i++
				continue
			}
			flushLit()
			rawField := tmpl[i+1 : i+1+end]
			name := rawField
			spec := ""
			if colon := strings.IndexByte(rawField, ':'); colon >= 0 {
				name = rawField[:colon]
				spec = rawField[colon+1:]
			}
			nodes = append(nodes, templateNode{
				kind:  nodeField,
				field: strings.ToLower(strings.TrimSpace(name)),
				spec:  strings.TrimSpace(spec),
			})
			i = i + 1 + end + 1

		case '}':
			if i+1 < n && tmpl[i+1] == '}' {
				lit.WriteByte('}')
				i += 2
				continue
			}
			lit.WriteByte('}')
			i++

		case '<':
			if depth+1 > maxTemplateDepth {
				i++
				continue
			}
			flushLit()
			children, nextIdx := parseTemplateNodes(tmpl, i+1, depth+1)
			if nextIdx >= n || tmpl[nextIdx] != '>' {
				// Unclosed '<': degrade gracefully to literal children.
				nodes = append(nodes, children...)
				i = nextIdx
				continue
			}
			nodes = append(nodes, templateNode{
				kind:     nodeOptional,
				children: children,
			})
			i = nextIdx + 1

		case '>':
			if depth == 0 {
				// Stray '>' at top level: drop rather than emitting illegal filename char.
				i++
				continue
			}
			flushLit()
			return nodes, i

		default:
			lit.WriteByte(ch)
			i++
		}
	}

	flushLit()
	return nodes, i
}

type templatePiece struct {
	text       string
	isField    bool
	isEmptyVar bool
}

// renderNodes renders a slice of template nodes and reports whether at least one
// non-blank field (or kept nested optional node) contributed content.
func renderNodes(nodes []templateNode, vars TemplateVars, inOptional bool) (string, bool) {
	pieces := make([]templatePiece, 0, len(nodes))
	anyNonBlank := false

	for _, node := range nodes {
		switch node.kind {
		case nodeLiteral:
			pieces = append(pieces, templatePiece{text: node.text})

		case nodeField:
			val, optBlank := lookupTemplateVar(vars, node.field, node.spec)
			sanitized := sanitizeFieldValue(val)
			if sanitized == "" {
				pieces = append(pieces, templatePiece{isField: true, isEmptyVar: true})
				continue
			}
			if !inOptional || !optBlank {
				anyNonBlank = true
			}
			pieces = append(pieces, templatePiece{text: sanitized, isField: true})

		case nodeOptional:
			subText, subKept := renderNodes(node.children, vars, true)
			if subKept && subText != "" {
				anyNonBlank = true
				pieces = append(pieces, templatePiece{text: subText, isField: true})
			} else {
				pieces = append(pieces, templatePiece{isField: true, isEmptyVar: true})
			}
		}
	}

	if inOptional && !anyNonBlank {
		return "", false
	}

	// Stitch pieces while trimming orphaned literal separators directly attached to empty fields
	// (e.g. `{title}_{quality}` when quality is empty -> `{title}`, or `_P{page}_{part}` when part is empty -> `_P2`).
	var out strings.Builder
	for i, p := range pieces {
		if !p.isField {
			lit := p.text
			prevEmpty := i > 0 && pieces[i-1].isEmptyVar
			nextEmpty := i+1 < len(pieces) && pieces[i+1].isEmptyVar

			if prevEmpty && nextEmpty && isPureSeparator(lit) {
				continue
			}
			if nextEmpty && restAllEmptyOrSep(pieces[i+1:]) {
				lit = trimTrailingSeparator(lit)
			}
			if prevEmpty && out.Len() == 0 {
				lit = trimLeadingSeparator(lit)
			}
			// If an empty field sits between two identical separators (e.g. `foo_{empty}_bar`),
			// suppress the duplicate separator on the right side.
			if prevEmpty && out.Len() > 0 && isPureSeparator(lit) && strings.HasSuffix(out.String(), lit) {
				continue
			}
			out.WriteString(lit)
			continue
		}
		if p.isEmptyVar {
			continue
		}
		out.WriteString(p.text)
	}

	return out.String(), anyNonBlank
}

func restAllEmptyOrSep(pieces []templatePiece) bool {
	for _, p := range pieces {
		if p.isField {
			if !p.isEmptyVar {
				return false
			}
			continue
		}
		if !isPureSeparator(p.text) {
			return false
		}
	}
	return true
}

func isPureSeparator(s string) bool {
	if s == "" {
		return false
	}
	for _, r := range s {
		if r != '_' && r != '-' && r != ' ' {
			return false
		}
	}
	return true
}

func trimTrailingSeparator(s string) string {
	return strings.TrimRight(s, "_- ")
}

func trimLeadingSeparator(s string) string {
	return strings.TrimLeft(s, "_- ")
}

// lookupTemplateVar resolves a field name and optional format spec (such as `02d`).
// It returns (renderedValue, isBlankForOptionalSegment).
func lookupTemplateVar(vars TemplateVars, name, spec string) (string, bool) {
	singlePage := vars.TotalPages <= 1 && vars.Page <= 1

	switch name {
	case "title":
		v := strings.TrimSpace(vars.Title)
		return v, isBlankText(v)

	case "part":
		v := strings.TrimSpace(vars.Part)
		blank := isBlankText(v) || (singlePage && strings.EqualFold(v, strings.TrimSpace(vars.Title)))
		return v, blank

	case "bvid":
		v := strings.TrimSpace(vars.BVID)
		return v, isBlankText(v)

	case "aid":
		v := strings.TrimSpace(vars.AID)
		return v, isBlankText(v) || v == "0"

	case "cid":
		v := strings.TrimSpace(vars.CID)
		return v, isBlankText(v) || v == "0"

	case "epid", "ep_id":
		v := strings.TrimSpace(vars.EPID)
		return v, isBlankText(v) || v == "0"

	case "ssid", "season_id":
		v := strings.TrimSpace(vars.SSID)
		return v, isBlankText(v) || v == "0"

	case "page", "p":
		if vars.Page <= 0 {
			return "", true
		}
		return formatIntWithSpec(vars.Page, spec), singlePage

	case "totalpages", "total_pages":
		if vars.TotalPages <= 0 {
			return "", true
		}
		return formatIntWithSpec(vars.TotalPages, spec), vars.TotalPages <= 1

	case "quality":
		v := strings.TrimSpace(vars.Quality)
		return v, isBlankText(v)

	case "codec":
		v := strings.TrimSpace(vars.Codec)
		return v, isBlankText(v)

	case "author", "uploader":
		v := strings.TrimSpace(vars.Author)
		return v, isBlankText(v)

	case "seriestitle", "series_title", "series":
		v := strings.TrimSpace(vars.SeriesTitle)
		return v, isBlankText(v)

	case "publishdate", "publish_date", "pubdate", "pub_date":
		v := strings.TrimSpace(vars.PublishDate)
		return v, isBlankText(v)

	case "index":
		if vars.Index <= 0 {
			return "", true
		}
		return formatIntWithSpec(vars.Index, spec), false

	default:
		return "", true
	}
}

func isBlankText(s string) bool {
	return trimSpacesAndDots(s) == ""
}

func formatIntWithSpec(v int, spec string) string {
	if spec != "" && strings.HasSuffix(spec, "d") {
		widthSpec := strings.TrimSuffix(spec, "d")
		zeroPad := strings.HasPrefix(widthSpec, "0")
		widthSpec = strings.TrimPrefix(widthSpec, "0")
		if w, err := strconv.Atoi(widthSpec); err == nil && w > 0 && w <= 12 {
			if zeroPad {
				return fmt.Sprintf("%0*d", w, v)
			}
			return fmt.Sprintf("%*d", w, v)
		}
	}
	return strconv.Itoa(v)
}
