package assets

import (
	"bytes"
	"encoding/json"
	"encoding/xml"
	"fmt"
	"math"
	"strconv"
	"strings"
	"time"

	"github.com/ZyphrZero/omniclip/internal/contract"
)

// Chapter describes a timed video chapter (such as a Bilibili view_point).
type Chapter struct {
	Title    string  `json:"title"`
	StartSec float64 `json:"start_sec"`
	EndSec   float64 `json:"end_sec"`
}

// VideoMetadata holds structured Bilibili episode/video metadata for FFMETADATA1, Kodi NFO, and JSON output.
type VideoMetadata struct {
	Title       string   `json:"title,omitempty"`
	Part        string   `json:"part,omitempty"`
	SeriesTitle string   `json:"series_title,omitempty"`
	BVID        string   `json:"bvid,omitempty"`
	AID         int64    `json:"aid,omitempty"`
	CID         int64    `json:"cid,omitempty"`
	EPID        int64    `json:"ep_id,omitempty"`
	SSID        int64    `json:"season_id,omitempty"`
	Page        int      `json:"page,omitempty"`
	TotalPages  int      `json:"total_pages,omitempty"`
	Author      string   `json:"author,omitempty"`
	Mid         int64    `json:"mid,omitempty"`
	AuthorFace  string   `json:"author_face,omitempty"`
	Desc        string   `json:"desc,omitempty"`
	PublishTime int64    `json:"publish_time,omitempty"` // Unix timestamp in seconds.
	PublishDate string   `json:"publish_date,omitempty"` // Optional YYYY-MM-DD override.
	DurationSec float64  `json:"duration_sec,omitempty"`
	Tags        []string `json:"tags,omitempty"`
	CoverURL    string   `json:"cover_url,omitempty"`
	WebpageURL  string   `json:"webpage_url,omitempty"`
	Quality     string   `json:"quality,omitempty"`
	Codec       string   `json:"codec,omitempty"`
}

// FormatFFMetadata generates an FFmpeg `;FFMETADATA1` metadata and chapter file.
// Special characters (`\`, `=`, `;`, `#`, and newlines) are escaped per FFmpeg ffmetadata rules.
func FormatFFMetadata(meta VideoMetadata, chapters []Chapter) string {
	var b strings.Builder
	b.WriteString(";FFMETADATA1\n")

	displayTitle := strings.TrimSpace(meta.Title)
	if part := strings.TrimSpace(meta.Part); part != "" && !strings.EqualFold(part, displayTitle) {
		if displayTitle != "" && meta.TotalPages > 1 {
			displayTitle = fmt.Sprintf("%s - P%d %s", displayTitle, max(1, meta.Page), part)
		} else if displayTitle == "" {
			displayTitle = part
		}
	}

	writeFFTag := func(key, val string) {
		val = strings.TrimSpace(val)
		if val == "" {
			return
		}
		fmt.Fprintf(&b, "%s=%s\n", key, escapeFFMetadata(val))
	}

	writeFFTag("title", displayTitle)
	writeFFTag("artist", meta.Author)
	writeFFTag("album", meta.SeriesTitle)
	writeFFTag("date", resolvePublishDate(meta))
	writeFFTag("comment", meta.WebpageURL)
	writeFFTag("description", meta.Desc)
	if meta.BVID != "" {
		writeFFTag("episode_id", meta.BVID)
	} else if meta.EPID > 0 {
		writeFFTag("episode_id", fmt.Sprintf("ep%d", meta.EPID))
	}

	for i, ch := range chapters {
		startSec := ch.StartSec
		if startSec < 0 {
			startSec = 0
		}
		endSec := ch.EndSec
		if endSec <= startSec {
			if i+1 < len(chapters) && chapters[i+1].StartSec > startSec {
				endSec = chapters[i+1].StartSec
			} else if meta.DurationSec > startSec {
				endSec = meta.DurationSec
			} else {
				continue
			}
		}

		startMS := int64(math.Round(startSec * 1000))
		endMS := int64(math.Round(endSec * 1000))
		if endMS <= startMS {
			continue
		}

		b.WriteString("\n[CHAPTER]\n")
		b.WriteString("TIMEBASE=1/1000\n")
		fmt.Fprintf(&b, "START=%d\n", startMS)
		fmt.Fprintf(&b, "END=%d\n", endMS)
		fmt.Fprintf(&b, "title=%s\n", escapeFFMetadata(strings.TrimSpace(ch.Title)))
	}

	return b.String()
}

func escapeFFMetadata(s string) string {
	s = strings.ReplaceAll(s, "\r\n", "\n")
	s = strings.ReplaceAll(s, "\r", "\n")

	var b strings.Builder
	b.Grow(len(s))
	for i := 0; i < len(s); i++ {
		switch s[i] {
		case '\\', '=', ';', '#', '\n':
			b.WriteByte('\\')
			b.WriteByte(s[i])
		default:
			b.WriteByte(s[i])
		}
	}
	return b.String()
}

type nfoActor struct {
	Name    string `xml:"name"`
	Role    string `xml:"role,omitempty"`
	Profile string `xml:"profile,omitempty"`
	Thumb   string `xml:"thumb,omitempty"`
}

type nfoUniqueID struct {
	Type    string `xml:"type,attr"`
	Default bool   `xml:"default,attr,omitempty"`
	Value   string `xml:",chardata"`
}

type nfoMovie struct {
	XMLName   xml.Name      `xml:"movie"`
	Title     string        `xml:"title"`
	Plot      string        `xml:"plot,omitempty"`
	Runtime   int           `xml:"runtime,omitempty"`
	Premiered string        `xml:"premiered,omitempty"`
	Year      string        `xml:"year,omitempty"`
	Studio    string        `xml:"studio,omitempty"`
	Actors    []nfoActor    `xml:"actor,omitempty"`
	Tags      []string      `xml:"tag,omitempty"`
	Thumb     string        `xml:"thumb,omitempty"`
	UniqueIDs []nfoUniqueID `xml:"uniqueid,omitempty"`
}

type nfoEpisodeDetails struct {
	XMLName   xml.Name      `xml:"episodedetails"`
	Title     string        `xml:"title"`
	ShowTitle string        `xml:"showtitle,omitempty"`
	Episode   int           `xml:"episode,omitempty"`
	Plot      string        `xml:"plot,omitempty"`
	Runtime   int           `xml:"runtime,omitempty"`
	Premiered string        `xml:"premiered,omitempty"`
	Year      string        `xml:"year,omitempty"`
	Studio    string        `xml:"studio,omitempty"`
	Director  string        `xml:"director,omitempty"`
	Actors    []nfoActor    `xml:"actor,omitempty"`
	Tags      []string      `xml:"tag,omitempty"`
	Thumb     string        `xml:"thumb,omitempty"`
	UniqueIDs []nfoUniqueID `xml:"uniqueid,omitempty"`
}

// FormatNFO generates valid Kodi/Emby/Jellyfin `.nfo` XML (`<episodedetails>` for episodes/series,
// `<movie>` for standalone UGC videos).
func FormatNFO(meta VideoMetadata) ([]byte, error) {
	premiered := resolvePublishDate(meta)
	year := ""
	if len(premiered) >= 4 {
		year = premiered[:4]
	}
	runtimeMin := 0
	if meta.DurationSec > 0 {
		runtimeMin = int(math.Ceil(meta.DurationSec / 60.0))
	}

	var actors []nfoActor
	if author := stripInvalidXMLChars(strings.TrimSpace(meta.Author)); author != "" {
		actor := nfoActor{
			Name:  author,
			Role:  "UP主",
			Thumb: stripInvalidXMLChars(normalizeHTTPSURL(meta.AuthorFace)),
		}
		if meta.Mid > 0 {
			actor.Profile = fmt.Sprintf("https://space.bilibili.com/%d", meta.Mid)
		}
		actors = append(actors, actor)
	}

	tags := make([]string, 0, len(meta.Tags))
	for _, t := range meta.Tags {
		if cleaned := stripInvalidXMLChars(strings.TrimSpace(t)); cleaned != "" {
			tags = append(tags, cleaned)
		}
	}

	var uniqueIDs []nfoUniqueID
	if meta.EPID > 0 {
		uniqueIDs = append(uniqueIDs, nfoUniqueID{
			Type:    "ep_id",
			Default: true,
			Value:   strconv.FormatInt(meta.EPID, 10),
		})
	}
	if bvid := stripInvalidXMLChars(strings.TrimSpace(meta.BVID)); bvid != "" {
		uniqueIDs = append(uniqueIDs, nfoUniqueID{
			Type:    "bvid",
			Default: len(uniqueIDs) == 0,
			Value:   bvid,
		})
	}
	if meta.AID > 0 {
		uniqueIDs = append(uniqueIDs, nfoUniqueID{
			Type:    "aid",
			Default: len(uniqueIDs) == 0,
			Value:   strconv.FormatInt(meta.AID, 10),
		})
	}
	if meta.SSID > 0 {
		uniqueIDs = append(uniqueIDs, nfoUniqueID{
			Type:  "season_id",
			Value: strconv.FormatInt(meta.SSID, 10),
		})
	}

	thumb := stripInvalidXMLChars(normalizeHTTPSURL(meta.CoverURL))
	plot := stripInvalidXMLChars(strings.TrimSpace(meta.Desc))

	var doc any
	isEpisode := meta.EPID > 0 || meta.SSID > 0 || (strings.TrimSpace(meta.SeriesTitle) != "" && (meta.TotalPages > 1 || meta.Page > 0))
	if isEpisode {
		epTitle := stripInvalidXMLChars(strings.TrimSpace(meta.Part))
		if epTitle == "" {
			epTitle = stripInvalidXMLChars(strings.TrimSpace(meta.Title))
		}
		showTitle := stripInvalidXMLChars(strings.TrimSpace(meta.SeriesTitle))
		if showTitle == "" {
			showTitle = stripInvalidXMLChars(strings.TrimSpace(meta.Title))
		}
		doc = nfoEpisodeDetails{
			Title:     epTitle,
			ShowTitle: showTitle,
			Episode:   meta.Page,
			Plot:      plot,
			Runtime:   runtimeMin,
			Premiered: premiered,
			Year:      year,
			Studio:    "Bilibili",
			Director:  stripInvalidXMLChars(strings.TrimSpace(meta.Author)),
			Actors:    actors,
			Tags:      tags,
			Thumb:     thumb,
			UniqueIDs: uniqueIDs,
		}
	} else {
		doc = nfoMovie{
			Title:     stripInvalidXMLChars(strings.TrimSpace(meta.Title)),
			Plot:      plot,
			Runtime:   runtimeMin,
			Premiered: premiered,
			Year:      year,
			Studio:    "Bilibili",
			Actors:    actors,
			Tags:      tags,
			Thumb:     thumb,
			UniqueIDs: uniqueIDs,
		}
	}

	body, err := xml.MarshalIndent(doc, "", "    ")
	if err != nil {
		return nil, fmt.Errorf("bilibili assets: marshal nfo xml: %w", err)
	}

	var buf bytes.Buffer
	buf.WriteString(xml.Header)
	buf.Write(body)
	buf.WriteByte('\n')
	return buf.Bytes(), nil
}

// FormatMetadataJSON serializes VideoMetadata into pretty-printed UTF-8 JSON.
func FormatMetadataJSON(meta VideoMetadata) ([]byte, error) {
	raw, err := json.MarshalIndent(meta, "", "  ")
	if err != nil {
		return nil, err
	}
	return append(raw, '\n'), nil
}

func resolvePublishDate(meta VideoMetadata) string {
	if s := strings.TrimSpace(meta.PublishDate); s != "" {
		return s
	}
	if meta.PublishTime > 0 {
		return time.Unix(meta.PublishTime, 0).In(contract.ShanghaiZone).Format("2006-01-02")
	}
	return ""
}
