package server

import (
	"fmt"
	"log/slog"
	"strings"

	"github.com/ZyphrZero/omniclip/internal/httpx"
	"github.com/ZyphrZero/omniclip/internal/platforms/bilibili"
	"github.com/ZyphrZero/omniclip/internal/platforms/doubao"
	"github.com/ZyphrZero/omniclip/internal/platforms/douyin"
	"github.com/ZyphrZero/omniclip/internal/platforms/douyinhome"
	"github.com/ZyphrZero/omniclip/internal/platforms/jimeng"
	"github.com/ZyphrZero/omniclip/internal/platforms/kuaishou"
	"github.com/ZyphrZero/omniclip/internal/platforms/netease"
	"github.com/ZyphrZero/omniclip/internal/platforms/pipigx"
	"github.com/ZyphrZero/omniclip/internal/platforms/pipixia"
	"github.com/ZyphrZero/omniclip/internal/platforms/toutiao"
	"github.com/ZyphrZero/omniclip/internal/platforms/twitter"
	"github.com/ZyphrZero/omniclip/internal/platforms/weibo"
	"github.com/ZyphrZero/omniclip/internal/platforms/xiaohongshu"
	"github.com/ZyphrZero/omniclip/internal/platforms/zuiyou"
	"github.com/ZyphrZero/omniclip/internal/registry"
)

// RegistryOptions configures optional stateful capabilities (such as Xiaohongshu, Douyin, Bilibili,
// and NetEase Cloud Music Web QR login and local session persistence) for built-in platform parsers.
type RegistryOptions struct {
	BrowserBin              string
	BrowserCDPURL           string
	EnableXHSBrowserAuth    bool
	XHSSessionDir           string
	XHSBrowserBin           string
	XHSBrowserProxy         string
	XHSBrowserCDPURL        string
	EnableDouyinBrowserAuth bool
	DouyinSessionDir        string
	DouyinBrowserBin        string
	DouyinBrowserProxy      string
	DouyinBrowserCDPURL     string
	EnableBilibiliQRAuth    bool
	BilibiliSessionDir      string
	EnableNeteaseQRAuth     bool
	NeteaseSessionDir       string
	TwitterProxy            string
}

// NewDefaultRegistry constructs a hermetic Registry pre-populated with all 14 platform parsers and common aliases.
// Note: douyinhome is registered before douyin so its Matcher captures user profile URLs first.
func NewDefaultRegistry(client *httpx.Client) *registry.Registry {
	return NewDefaultRegistryWithOptions(client, RegistryOptions{})
}

// NewDefaultRegistryWithOptions constructs a Registry pre-populated with all 14 platform parsers and custom options.
func NewDefaultRegistryWithOptions(client *httpx.Client, opts RegistryOptions) *registry.Registry {
	if client == nil {
		client = httpx.NewDefaultClient()
	}
	twitterClient := client
	if strings.TrimSpace(opts.TwitterProxy) != "" {
		twitterClient = httpx.NewHostScopedProxyClient(opts.TwitterProxy, httpx.IsTwitterOutboundHost)
	}

	dyBin := strings.TrimSpace(opts.DouyinBrowserBin)
	if dyBin == "" {
		dyBin = strings.TrimSpace(opts.BrowserBin)
	}
	dyCDP := strings.TrimSpace(opts.DouyinBrowserCDPURL)
	if dyCDP == "" {
		dyCDP = strings.TrimSpace(opts.BrowserCDPURL)
	}
	xhsBin := strings.TrimSpace(opts.XHSBrowserBin)
	if xhsBin == "" {
		xhsBin = strings.TrimSpace(opts.BrowserBin)
	}
	xhsCDP := strings.TrimSpace(opts.XHSBrowserCDPURL)
	if xhsCDP == "" {
		xhsCDP = strings.TrimSpace(opts.BrowserCDPURL)
	}

	dyParser := douyin.NewWithOptions(douyin.Options{
		Client:            client,
		EnableBrowserAuth: opts.EnableDouyinBrowserAuth,
		SessionDir:        opts.DouyinSessionDir,
		BrowserBin:        dyBin,
		BrowserProxy:      opts.DouyinBrowserProxy,
		BrowserCDPURL:     dyCDP,
	})

	reg := registry.New()
	reg.MustRegister(
		douyinhome.NewWithOptions(douyinhome.Options{
			Client:            client,
			SessionStore:      dyParser.SessionStore(),
			EnableBrowserAuth: opts.EnableDouyinBrowserAuth,
			BrowserBin:        dyBin,
			BrowserProxy:      opts.DouyinBrowserProxy,
			BrowserCDPURL:     dyCDP,
		}),
		dyParser,
		kuaishou.New(client),
		xiaohongshu.NewWithOptions(xiaohongshu.Options{
			Client:            client,
			EnableBrowserAuth: opts.EnableXHSBrowserAuth,
			SessionDir:        opts.XHSSessionDir,
			BrowserBin:        xhsBin,
			BrowserProxy:      opts.XHSBrowserProxy,
			BrowserCDPURL:     xhsCDP,
		}),
		bilibili.NewWithOptions(bilibili.Options{
			Client:       client,
			EnableQRAuth: opts.EnableBilibiliQRAuth,
			SessionDir:   opts.BilibiliSessionDir,
		}),
		weibo.New(client),
		toutiao.New(client),
		pipixia.New(client),
		pipigx.New(client),
		zuiyou.New(client),
		netease.NewWithOptions(netease.Options{
			Client:       client,
			EnableQRAuth: opts.EnableNeteaseQRAuth,
			SessionDir:   opts.NeteaseSessionDir,
		}),
		doubao.New(client),
		jimeng.New(client),
		twitter.New(twitterClient),
	)

	// Register friendly platform aliases for /api/v1/parse/{platform}
	aliases := map[string]string{
		"douyin-home":   "douyinhome",
		"dyzy":          "douyinhome",
		"dy":            "douyin",
		"iesdouyin":     "douyin",
		"ks":            "kuaishou",
		"ksjx":          "kuaishou",
		"xhs":           "xiaohongshu",
		"xhsjx":         "xiaohongshu",
		"rednote":       "xiaohongshu",
		"bili":          "bilibili",
		"b23":           "bilibili",
		"bili2233":      "bilibili",
		"weibo_v":       "weibo",
		"wb":            "weibo",
		"ppxia":         "pipixia",
		"ppx":           "pipixia",
		"ippzone":       "pipigx",
		"izuiyou":       "zuiyou",
		"wyy":           "netease",
		"music163":      "netease",
		"doubao-video":  "doubao",
		"doubao-duihua": "doubao",
		"jimengai":      "jimeng",
		"dreamina":      "jimeng",
		"x":             "twitter",
		"twitter-home":  "twitter",
		"x-home":        "twitter",
	}
	for alias, canonical := range aliases {
		reg.RegisterAlias(alias, canonical)
	}

	return reg
}

// NewBilibiliDownloadManager constructs a bilibili.DownloadManager wired to the registered
// *bilibili.Parser inside reg using the Bilibili download settings from cfg.
// Returns (nil, nil) if no *bilibili.Parser is registered in reg.
func NewBilibiliDownloadManager(reg *registry.Registry, cfg Config, logger *slog.Logger) (*bilibili.DownloadManager, error) {
	if reg == nil {
		return nil, nil
	}
	p, ok := reg.Get("bilibili")
	if !ok || p == nil {
		return nil, nil
	}
	biliParser, ok := p.(*bilibili.Parser)
	if !ok || biliParser == nil {
		return nil, nil
	}
	dm, err := bilibili.NewDownloadManager(biliParser, cfg.BilibiliDownloadConfig(logger))
	if err != nil {
		return nil, fmt.Errorf("init bilibili download manager: %w", err)
	}
	return dm, nil
}
