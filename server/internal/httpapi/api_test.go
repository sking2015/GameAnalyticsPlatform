package httpapi

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"gameanalytics/internal/config"
	"gameanalytics/internal/model"
	"gameanalytics/internal/repository"
)

type blockingStore struct {
	Store
	started chan struct{}
	release chan struct{}
}

func (b blockingStore) Insert(ctx context.Context, events []model.Event) (repository.Receipt, error) {
	close(b.started)
	select {
	case <-b.release:
		return repository.Receipt{Accepted: len(events)}, nil
	case <-ctx.Done():
		return repository.Receipt{}, ctx.Err()
	}
}

func TestOverloadDoesNotAcknowledgeEarly(t *testing.T) {
	store := blockingStore{started: make(chan struct{}), release: make(chan struct{})}
	cfg := config.Config{
		Environment: "test", Games: map[string]bool{"demo-game": true},
		BatchMax: 50, BodyMax: 256 << 10, PropertiesMax: 16 << 10, Concurrent: 1, Timeout: 2 * time.Second,
	}
	handler := Router(t.Context(), cfg, store, func() bool { return true }, slog.New(slog.NewTextHandler(io.Discard, nil)))
	payload := `{"game_id":"demo-game","environment":"test","events":[{"event_id":"event","schema_version":1,
		"event_name":"app_boot","anonymous_id":"user","session_id":"session","sequence":0,"elapsed_ms":0,
		"timestamp":"2020-01-01T00:00:00Z","game_version":"1","platform":"tiktok","properties":{}}]}`
	post := func() int {
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/api/v1/events/batch", strings.NewReader(payload)))
		return response.Code
	}
	first := make(chan int, 1)
	go func() { first <- post() }()
	select {
	case <-store.started:
	case <-time.After(time.Second):
		t.Fatal("first write did not enter store")
	}
	if got := post(); got != http.StatusTooManyRequests {
		t.Errorf("overload status = %d", got)
	}
	select {
	case <-first:
		t.Error("write was acknowledged before database confirmation")
	default:
	}
	close(store.release)
	if got := <-first; got != http.StatusOK {
		t.Errorf("confirmed write status = %d", got)
	}
}
