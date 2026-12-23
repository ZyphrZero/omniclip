// Command server is the standard Go HTTP server entrypoint detected by Vercel's Go Framework Preset
// (`cmd/server/main.go`). It launches the same OmniClip HTTP server as `cmd/omniclip`.
package main

import (
	"context"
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
