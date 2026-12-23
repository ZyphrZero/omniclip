// Command omniclip runs the unified zero-dependency Go HTTP server for multi-platform
// short video, image gallery, live photo, AI media, and music parsing & anti-403 streaming proxy.
package main

import (
	"context"
	"log/slog"
	"os"
	"os/signal"
	"syscall"

	"github.com/ZyphrZero/omniclip/internal/server"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx); err != nil {
		os.Exit(1)
	}
}

func run(ctx context.Context) error {
	return server.Run(ctx)
}

func runServer(ctx context.Context, onListen func(addr string)) error {
	return server.RunServer(ctx, onListen)
}

func buildLogger() *slog.Logger {
	return server.BuildLogger()
}
