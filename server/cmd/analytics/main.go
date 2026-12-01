package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"sync/atomic"
	"syscall"
	"time"

	"gameanalytics/internal/config"
	"gameanalytics/internal/httpapi"
	"gameanalytics/internal/repository"
	"github.com/gin-gonic/gin"
)

func main() {
	configPath := flag.String("config", "", "YAML configuration file (default: ./config.yaml)")
	flag.Parse()
	log := slog.New(slog.NewJSONHandler(os.Stderr, nil))
	if flag.NArg() != 0 || (flag.NFlag() != 0 && *configPath == "") {
		log.Error("invalid command line; use -config followed by a YAML file path")
		os.Exit(2)
	}
	if err := run(log, *configPath); err != nil {
		log.Error("service stopped", "error", err)
		os.Exit(1)
	}
}

func run(log *slog.Logger, configPath string) error {
	cfg, err := config.Load(configPath)
	if err != nil {
		return err
	}
	store, err := repository.Open(cfg)
	if err != nil {
		return fmt.Errorf("mongodb.uri: %w", err)
	}
	defer func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		if err := store.Close(ctx); err != nil {
			log.Warn("close database", "error", err)
		}
	}()
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	var initialized atomic.Bool
	go func() {
		for ctx.Err() == nil {
			setup, cancel := context.WithTimeout(ctx, 10*time.Second)
			err := store.Initialize(setup)
			cancel()
			if err == nil {
				initialized.Store(true)
				log.Info("database initialized", "database", cfg.Database)
				reconcileHistory(ctx, store, log)
				return
			}
			log.Warn("database initialization will retry", "error", err)
			select {
			case <-ctx.Done():
			case <-time.After(time.Second):
			}
		}
	}()
	gin.SetMode(gin.ReleaseMode)
	server := &http.Server{
		Addr: cfg.Addr, Handler: httpapi.Router(ctx, cfg, store, initialized.Load, log),
		ReadHeaderTimeout: 3 * time.Second, ReadTimeout: 5 * time.Second,
		WriteTimeout: 6*time.Second + cfg.Timeout, IdleTimeout: 30 * time.Second, MaxHeaderBytes: 16 << 10,
	}
	stopped := make(chan error, 1)
	go func() {
		log.Info("listening", "address", cfg.Addr, "environment", cfg.Environment)
		stopped <- server.ListenAndServe()
	}()
	select {
	case err := <-stopped:
		if !errors.Is(err, http.ErrServerClosed) {
			return err
		}
		return nil
	case <-ctx.Done():
		shutdown, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		return server.Shutdown(shutdown)
	}
}

func reconcileHistory(ctx context.Context, store *repository.Store, log *slog.Logger) {
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			work, cancel := context.WithTimeout(ctx, 8*time.Second)
			err := store.ReconcileHistory(work)
			cancel()
			if err != nil && ctx.Err() == nil {
				log.Warn("retry projected user history", "error", err)
			}
		}
	}
}
