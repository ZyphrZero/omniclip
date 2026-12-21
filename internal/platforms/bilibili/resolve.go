package bilibili

import (
	"context"
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/ZyphrZero/omniclip/internal/contract"
	"github.com/ZyphrZero/omniclip/internal/httpx"
	"github.com/ZyphrZero/omniclip/internal/registry"
	"github.com/ZyphrZero/omniclip/internal/shareurl"
)

// DownloadResolveOptions configures Parser.ResolveMediaForDownload stream selection and CDN probing.
type DownloadResolveOptions struct {
	Cookie       string
	Quality      string // e.g. "4k", "1080p", "80", "original", "" (highest unlocked)
	Codec        string // "h264", "h265", "av1", "" (default h264 > h265 > av1)
	AudioQuality int    // preferred DASH audio ID (30251/30250/30280/30232/30216); 0 = auto
	Format       string // "dash" | "mp4" | "" (auto)
	Page         int    // optional 1-based multi-P / episode index override
	CDN          *CDNOptions
	ProbeStreams bool // optionally run Range 0-0 GET probe on selected video/audio candidates
}

// ResolvedStream holds a resolved media stream (DASH video/audio or progressive durl segment)
// along with filtered native URLs and ordered two-layer CDN candidates.
type ResolvedStream struct {
	ID         int            `json:"id"`
	Label      string         `json:"label"`
	URL        string         `json:"url"`
	BackupURLs []string       `json:"backup_urls,omitempty"`
	Candidates []CDNCandidate `json:"-"`
	Bandwidth  int64          `json:"bandwidth,omitempty"`
	Size       int64          `json:"size,omitempty"`
	ETag       string         `json:"etag,omitempty"`
	Width      int            `json:"width,omitempty"`
	Height     int            `json:"height,omitempty"`
	FrameRate  string         `json:"frame_rate,omitempty"`
	Codec      string         `json:"codec,omitempty"`
	CodecID    int            `json:"codec_id,omitempty"`
	Format     string         `json:"format"`
}

// ResolvedDownloadMedia is the complete download-ready payload returned by Parser.ResolveMediaForDownload
// for downstream server-side chunked downloading, FFmpeg/fMP4 muxing, and extra asset generation.
type ResolvedDownloadMedia struct {
	ContentType        ContentType      `json:"content_type"`
	StreamMode         string           `json:"stream_mode"` // "dash" | "progressive"
	Title              string           `json:"title"`
	Desc               string           `json:"desc,omitempty"`
	Part               string           `json:"part,omitempty"`
	SeriesTitle        string           `json:"series_title,omitempty"`
	Author             string           `json:"author,omitempty"`
	AuthorID           string           `json:"author_id,omitempty"`
	AuthorAvatar       string           `json:"author_avatar,omitempty"`
	CoverURL           string           `json:"cover_url,omitempty"`
	WebpageURL         string           `json:"webpage_url"`
	Referer            string           `json:"referer"`
	BVID               string           `json:"bvid,omitempty"`
	AID                int64            `json:"aid,omitempty"`
	CID                int64            `json:"cid,omitempty"`
	EPID               int64            `json:"ep_id,omitempty"`
	SSID               int64            `json:"season_id,omitempty"`
	Page               int              `json:"page"`
	TotalPages         int              `json:"total_pages"`
	DurationSec        float64          `json:"duration_sec"`
	PublishTime        int64            `json:"publish_time,omitempty"`
	PublishDate        string           `json:"publish_date,omitempty"` // YYYY-MM-DD in Asia/Shanghai
	Quality            string           `json:"quality"`
	QualityID          int              `json:"quality_id"`
	Codec              string           `json:"codec,omitempty"`
	IsPreview          bool             `json:"is_preview,omitempty"`
	IsVIPRequired      bool             `json:"is_vip_required,omitempty"`
	Video              *ResolvedStream  `json:"video,omitempty"`
	Audio              *ResolvedStream  `json:"audio,omitempty"`
	DurlSegments       []ResolvedStream `json:"durl_segments,omitempty"`
	AllVideos          []ResolvedStream `json:"all_videos,omitempty"`
	AllAudios          []ResolvedStream `json:"all_audios,omitempty"`
	AvailableQualities []QualityOption  `json:"available_qualities,omitempty"`
	AvailableCodecs    []string         `json:"available_codecs,omitempty"`
	Cookie             string           `json:"-"` // never serialized to JSON
}

// Client exposes the underlying *httpx.Client for downstream Bilibili downloader/asset helpers.
func (p *Parser) Client() *httpx.Client {
	if p == nil {
		return nil
	}
	return p.client
}

// HostHealth exposes the shared thread-safe CDN HostHealth circuit breaker.
func (p *Parser) HostHealth() *HostHealth {
	if p == nil {
		return nil
	}
	return p.hostHealth
}

// ResolveCookie resolves the effective sanitized Cookie header for primary Bilibili API endpoints
// (`https://api.bilibili.com/`) with priority: reqCookie -> SessionStore -> BILIBILI_COOKIE.
func (p *Parser) ResolveCookie(reqCookie string) string {
	return p.ResolveCookieForURL(p.apiBaseURL+"/x/web-interface/view", reqCookie)
}

// ResolveCookieForURL resolves the effective sanitized Cookie header gated by shareurl.AllowsCredentials.
func (p *Parser) ResolveCookieForURL(targetURL, reqCookie string) string {
	var store *SessionStore
	if p != nil {
		store = p.sessionStore
	}
	return ResolveBilibiliCookieHeader(targetURL, reqCookie, store, os.Getenv("BILIBILI_COOKIE"))
}

// ExpandEpisodes expands any supported Bilibili video, multi-P, ugc_season, bangumi, cheese,
// favlist, collection/series, or UP space URL into a unified EpisodeCollection with zero playurl calls.
func (p *Parser) ExpandEpisodes(ctx context.Context, rawURL, cookie string, page, pageSize int) (*EpisodeCollection, error) {
	if p == nil {
		return nil, contract.ErrInternal("哔哩哔哩解析器未初始化")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if page <= 0 {
		page = 1
	}
	pageSize = clampPageSize(pageSize)

	req := &registry.ParseRequest{
		URL:     strings.TrimSpace(rawURL),
		RawText: strings.TrimSpace(rawURL),
		Cookie:  cookie,
		Page:    page,
		Count:   pageSize,
	}
	target, err := p.resolveBiliTarget(ctx, req)
	if err != nil {
		return nil, err
	}
	baseCookie := p.resolveCookieForURL(p.apiBaseURL+"/x/web-interface/view", req)

	switch target.kind {
	case ContentTypeUGC:
		vd, activeCk, err := p.fetchUGCView(ctx, target, baseCookie)
		if err != nil {
			return nil, err
		}
		if redirTarget := parseRedirectTarget(vd.RedirectURL); redirTarget != nil {
			return p.expandNonUGCTarget(ctx, redirTarget, activeCk, page, pageSize)
		}
		eps := buildUGCEpisodes(vd)
		title := strings.TrimSpace(vd.Title)
		cover := toHTTPS(vd.Pic)
		id := vd.Bvid
		if vd.UgcSeason != nil && vd.UgcSeason.ID > 0 && len(vd.Pages) <= 1 {
			title = firstNonEmpty(strings.TrimSpace(vd.UgcSeason.Title), title)
			cover = firstNonEmpty(toHTTPS(vd.UgcSeason.Cover), cover)
			id = strconv.FormatInt(vd.UgcSeason.ID, 10)
		}
		return &EpisodeCollection{
			ContentType: ContentTypeUGC,
			ID:          id,
			Title:       title,
			Cover:       cover,
			Author:      strings.TrimSpace(vd.Owner.Name),
			AuthorID:    int64ToNonZeroString(vd.Owner.Mid),
			Page:        1,
			PageSize:    len(eps),
			Total:       len(eps),
			HasMore:     false,
			Episodes:    eps,
		}, nil

	default:
		return p.expandNonUGCTarget(ctx, target, baseCookie, page, pageSize)
	}
}

func (p *Parser) expandNonUGCTarget(ctx context.Context, target *parsedBiliTarget, baseCookie string, page, pageSize int) (*EpisodeCollection, error) {
	switch target.kind {
	case ContentTypeBangumi:
		sr, _, err := p.fetchBangumiSeason(ctx, target, baseCookie)
		if err != nil {
			return nil, err
		}
		_, eps := flattenBangumiEpisodes(sr)
		author, authorID := "", ""
		if sr.UpInfo != nil {
			author = strings.TrimSpace(sr.UpInfo.Uname)
			authorID = int64ToNonZeroString(sr.UpInfo.Mid)
		}
		return &EpisodeCollection{
			ContentType: ContentTypeBangumi,
			ID:          int64ToNonZeroString(sr.SeasonID),
			Title:       firstNonEmpty(strings.TrimSpace(sr.SeasonTitle), strings.TrimSpace(sr.Title)),
			Cover:       toHTTPS(sr.Cover),
			Author:      author,
			AuthorID:    authorID,
			Page:        1,
			PageSize:    len(eps),
			Total:       len(eps),
			HasMore:     false,
			Episodes:    eps,
		}, nil

	case ContentTypeCheese:
		cs, _, err := p.fetchCheeseSeason(ctx, target, baseCookie)
		if err != nil {
			return nil, err
		}
		eps := flattenCheeseEpisodes(cs)
		author, authorID := "", ""
		if cs.UpInfo != nil {
			author = strings.TrimSpace(cs.UpInfo.Uname)
			authorID = int64ToNonZeroString(cs.UpInfo.Mid)
		}
		return &EpisodeCollection{
			ContentType: ContentTypeCheese,
			ID:          int64ToNonZeroString(cs.SeasonID),
			Title:       strings.TrimSpace(cs.Title),
			Cover:       toHTTPS(cs.Cover),
			Author:      author,
			AuthorID:    authorID,
			Page:        1,
			PageSize:    len(eps),
			Total:       len(eps),
			HasMore:     false,
			Episodes:    eps,
		}, nil

	case ContentTypeFavlist:
		col, _, err := p.fetchFavlistCollection(ctx, target, baseCookie, page, pageSize)
		return col, err

	case ContentTypeSeasonList, ContentTypeSeriesList:
		col, _, err := p.fetchSeasonOrSeriesCollection(ctx, target, baseCookie, page, pageSize)
		return col, err

	case ContentTypeSpace:
		col, _, err := p.fetchSpaceCollection(ctx, target, baseCookie, page, pageSize)
		return col, err

	default:
		return nil, contract.ErrBadRequest("不支持的哔哩哔哩列表类型")
	}
}

// ResolveMediaForDownload resolves a Bilibili URL or ID into complete download metadata,
// filtered two-layer CDN candidates (Layer 1 native + Layer 2 official UPOS mirrors),
// quality/codec matrices, and optional Range 0-0 probed sizes/ETags.
func (p *Parser) ResolveMediaForDownload(ctx context.Context, rawURL string, opts DownloadResolveOptions) (*ResolvedDownloadMedia, error) {
	if p == nil {
		return nil, contract.ErrInternal("哔哩哔哩解析器未初始化")
	}
	if ctx == nil {
		ctx = context.Background()
	}

	cdnOpts := DefaultCDNOptions()
	if opts.CDN != nil {
		cdnOpts = *opts.CDN
	}

	req := &registry.ParseRequest{
		URL:     strings.TrimSpace(rawURL),
		RawText: strings.TrimSpace(rawURL),
		Cookie:  opts.Cookie,
		Quality: opts.Quality,
		Page:    opts.Page,
		Params:  map[string]string{},
	}
	if opts.Codec != "" {
		req.Params["codec"] = opts.Codec
	}
	if opts.Format != "" {
		req.Params["format"] = opts.Format
	}

	target, err := p.resolveBiliTarget(ctx, req)
	if err != nil {
		return nil, err
	}

	baseCookie := p.resolveCookieForURL(p.apiBaseURL+"/x/web-interface/view", req)
	hasAuthCookie := hasAuthenticatedSessData(baseCookie)

	// For collection/list URLs, resolve target episode (explicit bvid/aid or first item).
	var seriesTitle string
	if target.kind == ContentTypeFavlist || target.kind == ContentTypeSeasonList || target.kind == ContentTypeSeriesList || target.kind == ContentTypeSpace {
		col, err := p.expandNonUGCTarget(ctx, target, baseCookie, max(1, target.collectionPage), 20)
		if err != nil {
			return nil, err
		}
		seriesTitle = col.Title
		epTarget, err := pickCollectionTargetEpisode(target, col)
		if err != nil {
			return nil, err
		}
		target = epTarget
	}

	return p.resolveSinglePlayableForDownload(ctx, req, target, baseCookie, hasAuthCookie, opts, cdnOpts, seriesTitle, true)
}

func (p *Parser) resolveSinglePlayableForDownload(
	ctx context.Context,
	req *registry.ParseRequest,
	target *parsedBiliTarget,
	baseCookie string,
	hasAuthCookie bool,
	opts DownloadResolveOptions,
	cdnOpts CDNOptions,
	seriesTitle string,
	allowRedirect bool,
) (*ResolvedDownloadMedia, error) {
	requestedQN, explicitQN := resolveTargetQNWithExplicit(req, hasAuthCookie)
	preferredCodec := normalizePreferredCodec(opts.Codec)
	preferFormat := strings.ToLower(strings.TrimSpace(opts.Format))
	wantDASH := preferFormat != "mp4" && preferFormat != "durl" && preferFormat != "progressive"
	initialQN := requestedQN
	if wantDASH && hasAuthCookie {
		// Probe at qn=127 first so `available_qualities` reflects full account ceiling,
		// then supplement on demand with `qn=requestedQN` if Bilibili omitted that lower tier.
		initialQN = 127
	}

	switch target.kind {
	case ContentTypeUGC:
		if target.page <= 0 {
			target.page = 1
		}
		vd, activeCookie, err := p.fetchUGCView(ctx, target, baseCookie)
		if err != nil {
			return nil, err
		}
		if allowRedirect {
			if redirTarget := parseRedirectTarget(vd.RedirectURL); redirTarget != nil {
				return p.resolveSinglePlayableForDownload(ctx, req, redirTarget, activeCookie, hasAuthCookie, opts, cdnOpts, seriesTitle, false)
			}
		}

		selectedPage, err := selectUGCPage(vd, target.page)
		if err != nil {
			return nil, err
		}

		pd, err := p.fetchUGCPlayData(ctx, req, vd, target, selectedPage.Cid, activeCookie, hasAuthCookie, initialQN, requestedQN, explicitQN)
		if err != nil {
			return nil, err
		}

		bvid := vd.Bvid
		if bvid == "" && vd.Aid > 0 {
			bvid = AIDToBVID(vd.Aid)
		}
		webpageURL := fmt.Sprintf("https://www.bilibili.com/video/%s", bvid)
		if target.page > 1 {
			webpageURL += fmt.Sprintf("?p=%d", target.page)
		}
		if seriesTitle == "" && vd.UgcSeason != nil {
			seriesTitle = strings.TrimSpace(vd.UgcSeason.Title)
		}
		pubTime := vd.Pubdate
		if pubTime <= 0 {
			pubTime = vd.Ctime
		}
		totalPages := len(vd.Pages)
		if totalPages == 0 {
			totalPages = 1
		}

		rm := &ResolvedDownloadMedia{
			ContentType:  ContentTypeUGC,
			Title:        strings.TrimSpace(vd.Title),
			Desc:         strings.TrimSpace(vd.Desc),
			Part:         strings.TrimSpace(selectedPage.Part),
			SeriesTitle:  seriesTitle,
			Author:       strings.TrimSpace(vd.Owner.Name),
			AuthorID:     int64ToNonZeroString(vd.Owner.Mid),
			AuthorAvatar: toHTTPS(vd.Owner.Face),
			CoverURL:     toHTTPS(vd.Pic),
			WebpageURL:   webpageURL,
			Referer:      webpageURL,
			BVID:         bvid,
			AID:          vd.Aid,
			CID:          selectedPage.Cid,
			Page:         target.page,
			TotalPages:   totalPages,
			DurationSec:  float64(selectedPage.Duration),
			PublishTime:  pubTime,
			PublishDate:  formatShanghaiDate(pubTime),
			Cookie:       activeCookie,
		}
		return p.populateResolvedStreams(ctx, rm, pd, selectedPage.Dimension, requestedQN, explicitQN, hasAuthCookie, preferredCodec, opts.AudioQuality, cdnOpts, opts.ProbeStreams)

	case ContentTypeBangumi:
		sr, activeCookie, err := p.fetchBangumiSeason(ctx, target, baseCookie)
		if err != nil {
			return nil, err
		}
		rawEps, _ := flattenBangumiEpisodes(sr)
		ep, pageIdx, err := selectBangumiEpisode(rawEps, target)
		if err != nil {
			return nil, err
		}
		pd, err := p.fetchBangumiPlayData(ctx, ep, activeCookie, initialQN, requestedQN, explicitQN, preferFormat)
		if err != nil {
			return nil, err
		}
		bvid := ep.Bvid
		if bvid == "" && ep.Aid > 0 {
			bvid = AIDToBVID(ep.Aid)
		}
		webpageURL := fmt.Sprintf("https://www.bilibili.com/bangumi/play/ep%d", ep.ID)
		durSec := float64(ep.Duration)
		if durSec >= 10000 {
			durSec = durSec / 1000.0
		}
		author, authorID, authorAvatar := "", "", ""
		if sr.UpInfo != nil {
			author = strings.TrimSpace(sr.UpInfo.Uname)
			authorID = int64ToNonZeroString(sr.UpInfo.Mid)
			authorAvatar = toHTTPS(sr.UpInfo.Avatar)
		}
		sTitle := firstNonEmpty(strings.TrimSpace(sr.SeasonTitle), strings.TrimSpace(sr.Title))
		rm := &ResolvedDownloadMedia{
			ContentType:  ContentTypeBangumi,
			Title:        firstNonEmpty(formatBangumiEpisodeTitle(ep), sTitle),
			Desc:         strings.TrimSpace(sr.Evaluate),
			Part:         strings.TrimSpace(ep.LongTitle),
			SeriesTitle:  sTitle,
			Author:       author,
			AuthorID:     authorID,
			AuthorAvatar: authorAvatar,
			CoverURL:     toHTTPS(firstNonEmpty(ep.Cover, sr.Cover)),
			WebpageURL:   webpageURL,
			Referer:      webpageURL,
			BVID:         bvid,
			AID:          ep.Aid,
			CID:          ep.Cid,
			EPID:         ep.ID,
			SSID:         sr.SeasonID,
			Page:         pageIdx,
			TotalPages:   len(rawEps),
			DurationSec:  durSec,
			PublishTime:  ep.PubTime,
			PublishDate:  formatShanghaiDate(ep.PubTime),
			Cookie:       activeCookie,
		}
		dim := biliDimension{Width: ep.Dimension.Width, Height: ep.Dimension.Height}
		return p.populateResolvedStreams(ctx, rm, pd, dim, requestedQN, explicitQN, hasAuthCookie, preferredCodec, opts.AudioQuality, cdnOpts, opts.ProbeStreams)

	case ContentTypeCheese:
		cs, activeCookie, err := p.fetchCheeseSeason(ctx, target, baseCookie)
		if err != nil {
			return nil, err
		}
		ep, pageIdx, err := selectCheeseEpisode(cs, target)
		if err != nil {
			return nil, err
		}
		pd, err := p.fetchCheesePlayData(ctx, ep, activeCookie, initialQN, requestedQN, explicitQN, preferFormat)
		if err != nil {
			return nil, err
		}
		bvid := ""
		if ep.Aid > 0 {
			bvid = AIDToBVID(ep.Aid)
		}
		webpageURL := fmt.Sprintf("https://www.bilibili.com/cheese/play/ep%d", ep.ID)
		author, authorID, authorAvatar := "", "", ""
		if cs.UpInfo != nil {
			author = strings.TrimSpace(cs.UpInfo.Uname)
			authorID = int64ToNonZeroString(cs.UpInfo.Mid)
			authorAvatar = toHTTPS(cs.UpInfo.Avatar)
		}
		rm := &ResolvedDownloadMedia{
			ContentType:  ContentTypeCheese,
			Title:        firstNonEmpty(strings.TrimSpace(ep.Title), strings.TrimSpace(cs.Title)),
			Desc:         strings.TrimSpace(cs.Subtitle),
			Part:         strings.TrimSpace(ep.Title),
			SeriesTitle:  strings.TrimSpace(cs.Title),
			Author:       author,
			AuthorID:     authorID,
			AuthorAvatar: authorAvatar,
			CoverURL:     toHTTPS(firstNonEmpty(ep.Cover, cs.Cover)),
			WebpageURL:   webpageURL,
			Referer:      webpageURL,
			BVID:         bvid,
			AID:          ep.Aid,
			CID:          ep.Cid,
			EPID:         ep.ID,
			SSID:         cs.SeasonID,
			Page:         pageIdx,
			TotalPages:   len(cs.Episodes),
			DurationSec:  float64(ep.Duration),
			PublishTime:  ep.ReleaseDate,
			PublishDate:  formatShanghaiDate(ep.ReleaseDate),
			Cookie:       activeCookie,
		}
		return p.populateResolvedStreams(ctx, rm, pd, biliDimension{}, requestedQN, explicitQN, hasAuthCookie, preferredCodec, opts.AudioQuality, cdnOpts, opts.ProbeStreams)

	default:
		return nil, contract.ErrBadRequest("不支持解析该类型的哔哩哔哩下载资源")
	}
}

func (p *Parser) populateResolvedStreams(
	ctx context.Context,
	rm *ResolvedDownloadMedia,
	pd *biliPlayData,
	dim biliDimension,
	requestedQN int,
	explicitQN bool,
	hasAuthCookie bool,
	preferredCodec string,
	preferredAudioID int,
	cdnOpts CDNOptions,
	probeStreams bool,
) (*ResolvedDownloadMedia, error) {
	if pd == nil {
		return nil, contract.ErrNotFound("无法获取哔哩哔哩视频流")
	}
	if pd.IsDRM {
		return nil, contract.ErrBadRequest("该视频受 DRM 版权保护，暂不支持解析下载")
	}

	qualities, codecs, isVIP := buildQualityDiscovery(pd, requestedQN, explicitQN, hasAuthCookie)
	rm.AvailableQualities = qualities
	rm.AvailableCodecs = codecs
	rm.IsPreview = pd.IsPreview == 1
	rm.IsVIPRequired = isVIP

	// DASH separated streams
	if pd.Dash != nil && len(pd.Dash.Video) > 0 {
		dashVideos := extractDashVideoStreams(pd.Dash, requestedQN, explicitQN, preferredCodec)
		dashAudios := extractDashAudioTracks(pd.Dash)
		if len(dashVideos) > 0 {
			rm.StreamMode = "dash"
			if pd.Dash.Duration > 0 {
				rm.DurationSec = float64(pd.Dash.Duration)
			}

			for _, dv := range dashVideos {
				rawList := append([]string{dv.URL}, dv.BackupURL...)
				cands := BuildCDNCandidates(rawList, cdnOpts, p.hostHealth)
				rs := ResolvedStream{
					ID:         dv.ID,
					Label:      dv.Label,
					URL:        dv.URL,
					BackupURLs: dv.BackupURL,
					Candidates: cands,
					Bandwidth:  dv.Bandwidth,
					Width:      dv.Width,
					Height:     dv.Height,
					FrameRate:  dv.FrameRate,
					Codec:      dv.Codec,
					CodecID:    dv.CodecID,
					Format:     dv.Format,
				}
				if len(cands) > 0 {
					rs.URL = cands[0].URL
				}
				rm.AllVideos = append(rm.AllVideos, rs)
			}
			for _, da := range dashAudios {
				rawList := append([]string{da.URL}, da.BackupURL...)
				cands := BuildCDNCandidates(rawList, cdnOpts, p.hostHealth)
				rs := ResolvedStream{
					ID:         da.ID,
					Label:      da.Label,
					URL:        da.URL,
					BackupURLs: da.BackupURL,
					Candidates: cands,
					Bandwidth:  da.Bandwidth,
					Codec:      da.Codec,
					Format:     da.Format,
				}
				if len(cands) > 0 {
					rs.URL = cands[0].URL
				}
				rm.AllAudios = append(rm.AllAudios, rs)
			}

			primaryV := rm.AllVideos[0]
			rm.Video = &primaryV
			rm.Quality = primaryV.Label
			rm.QualityID = primaryV.ID
			rm.Codec = primaryV.Codec

			if len(rm.AllAudios) > 0 {
				chosenA := selectPreferredAudioStream(rm.AllAudios, preferredAudioID)
				rm.Audio = &chosenA
			}

			if probeStreams {
				if rm.Video != nil && len(rm.Video.Candidates) > 0 {
					if pr, err := ProbeStreamURL(ctx, p.client, rm.Video.Candidates, p.hostHealth, rm.Referer); err == nil && pr != nil {
						rm.Video.URL = pr.URL
						rm.Video.Size = pr.ContentLength
						rm.Video.ETag = pr.ETag
					}
				}
				if rm.Audio != nil && len(rm.Audio.Candidates) > 0 {
					if pr, err := ProbeStreamURL(ctx, p.client, rm.Audio.Candidates, p.hostHealth, rm.Referer); err == nil && pr != nil {
						rm.Audio.URL = pr.URL
						rm.Audio.Size = pr.ContentLength
						rm.Audio.ETag = pr.ETag
					}
				}
			}
			return rm, nil
		}
	}

	// Progressive MP4 / FLV (`durl`)
	if len(pd.Durl) > 0 {
		fmtName := normalizeBiliFormat(pd.Format)
		qLabel := qnToLabel(pd.Quality)
		var totalDurMS int64
		for _, seg := range pd.Durl {
			rawList := append([]string{seg.URL}, seg.BackupURL...)
			filtered := FilterStreamURLs(rawList)
			if len(filtered) == 0 {
				continue
			}
			cands := BuildCDNCandidates(filtered, cdnOpts, p.hostHealth)
			var bks []string
			if len(filtered) > 1 {
				bks = filtered[1:]
			}
			rs := ResolvedStream{
				ID:         pd.Quality,
				Label:      qLabel,
				URL:        filtered[0],
				BackupURLs: bks,
				Candidates: cands,
				Size:       seg.Size,
				Width:      dim.Width,
				Height:     dim.Height,
				Codec:      "h264",
				CodecID:    7,
				Format:     fmtName,
			}
			if len(cands) > 0 {
				rs.URL = cands[0].URL
			}
			if probeStreams && len(cands) > 0 {
				if pr, err := ProbeStreamURL(ctx, p.client, cands, p.hostHealth, rm.Referer); err == nil && pr != nil {
					rs.URL = pr.URL
					rs.Size = pr.ContentLength
					rs.ETag = pr.ETag
				}
			}
			rm.DurlSegments = append(rm.DurlSegments, rs)
			totalDurMS += seg.Length
		}
		if len(rm.DurlSegments) > 0 {
			rm.StreamMode = "progressive"
			first := rm.DurlSegments[0]
			rm.Video = &first
			rm.AllVideos = append([]ResolvedStream(nil), rm.DurlSegments...)
			rm.Quality = qLabel
			rm.QualityID = pd.Quality
			rm.Codec = "h264"
			if totalDurMS > 0 {
				rm.DurationSec = float64(totalDurMS) / 1000.0
			} else if pd.Timelength > 0 {
				rm.DurationSec = float64(pd.Timelength) / 1000.0
			}
			return rm, nil
		}
	}

	return nil, contract.ErrNotFound("无法获取哔哩哔哩视频直链")
}

func selectPreferredAudioStream(audios []ResolvedStream, preferredID int) ResolvedStream {
	if preferredID > 0 {
		wantID := normalizeDashAudioID(preferredID)
		for _, a := range audios {
			if a.ID == wantID {
				return a
			}
		}
	}
	return audios[0]
}

func pickCollectionTargetEpisode(target *parsedBiliTarget, col *EpisodeCollection) (*parsedBiliTarget, error) {
	if target.bvid != "" || target.aid != "" {
		return &parsedBiliTarget{
			kind:     ContentTypeUGC,
			bvid:     target.bvid,
			aid:      target.aid,
			page:     max(1, target.page),
			pageSize: target.pageSize,
		}, nil
	}
	if col == nil || len(col.Episodes) == 0 {
		return nil, contract.ErrNotFound("该列表/合集暂无可解析视频")
	}
	ep := col.Episodes[0]
	if ep.BVID != "" || ep.AID != "" {
		return &parsedBiliTarget{
			kind:     ContentTypeUGC,
			bvid:     ep.BVID,
			aid:      ep.AID,
			page:     max(1, ep.Page),
			pageSize: target.pageSize,
		}, nil
	}
	return nil, contract.ErrNotFound("未能在列表中定位到有效视频")
}

func parseRedirectTarget(redirectURL string) *parsedBiliTarget {
	raw := strings.TrimSpace(redirectURL)
	if raw == "" {
		return nil
	}
	parsed, err := shareurl.ParseForPlatform(raw, "bilibili")
	if err != nil || parsed == nil || parsed.Parsed == nil {
		return nil
	}
	t := parseBiliURLTarget(parsed.Parsed)
	if t == nil || (t.kind != ContentTypeBangumi && t.kind != ContentTypeCheese) {
		return nil
	}
	return t
}

func formatShanghaiDate(unixSec int64) string {
	ts := contract.NormalizeUnixSeconds(unixSec)
	if ts <= 0 {
		return ""
	}
	return time.Unix(ts, 0).In(contract.ShanghaiZone).Format("2006-01-02")
}
