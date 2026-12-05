package httpapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"
	"time"

	"gameanalytics/internal/analytics"
	"gameanalytics/internal/config"
	"gameanalytics/internal/model"
	"gameanalytics/internal/repository"
	"github.com/gin-gonic/gin"
	"go.mongodb.org/mongo-driver/v2/bson"
)

type exceptionFixture struct {
	Store
	events  []model.Event
	scope   repository.Filter
	filters analytics.ExceptionFilters
}

func (s *exceptionFixture) ExceptionEvents(_ context.Context, f repository.Filter, filters analytics.ExceptionFilters) ([]model.Event, error) {
	s.scope, s.filters = f, filters
	return slices.Clone(s.events), nil
}

func TestExceptionCheckboxFilters(t *testing.T) {
	store := &exceptionFixture{}
	event := func(name, code, stage, fingerprint, result string) model.Event {
		return model.Event{
			EventName: name, GameID: "demo-game", GameVersion: "99.0.0", Platform: "tiktok",
			AnonymousID: "player-1", Timestamp: time.Date(2026, 11, 1, 1, 0, 0, 0, time.UTC),
			Properties: bson.M{"error_code": code, "stage": stage, "error_fingerprint": fingerprint, "result": result},
		}
	}
	store.events = []model.Event{
		event("runtime_error", "JS_ERROR", "gameplay", "gap1-js", ""),
		event("runtime_error", "ASSET_LOAD_FAILED", "scene_load", "gap1-asset", ""),
		event("runtime_error", "JS_ERROR", "gameplay", "", ""),
		event("startup_error", "OTHER_ERROR", "gameplay", "", ""),
		event("login_result", "SUCCESS", "login", "", "success"),
	}
	a := api{
		cfg:   config.Config{Environment: "test", Games: map[string]bool{"demo-game": true}, Zone: time.UTC, MaxRange: 7 * 24 * time.Hour},
		store: store, initialized: func() bool { return true }, analyticsSlots: make(chan struct{}, 1),
	}
	router := gin.New()
	router.GET("/exceptions", a.exceptions)
	router.GET("/exceptions/details", a.exceptionDetails)
	router.GET("/exceptions/filter-values", a.exceptionFilterValues)
	scope := "game_id=demo-game&date_from=2026-11-01&date_to=2026-11-01&environment=test&platform=tiktok&game_version=99.0.0"
	get := func(path, query string, status int) *httptest.ResponseRecorder {
		t.Helper()
		w := httptest.NewRecorder()
		router.ServeHTTP(w, httptest.NewRequest(http.MethodGet, path+"?"+scope+"&"+query, nil))
		if w.Code != status {
			t.Fatalf("status %d, want %d: %s", w.Code, status, w.Body)
		}
		return w
	}
	values := get("/exceptions/filter-values", "field=error_fingerprint&search=GAP1", http.StatusOK)
	var options struct{ Values []string }
	if err := json.Unmarshal(values.Body.Bytes(), &options); err != nil || !slices.Equal(options.Values, []string{"gap1-asset", "gap1-js"}) {
		t.Fatalf("fingerprint options = %+v, %v", options, err)
	}
	if store.scope.Version != "99.0.0" || store.scope.Environment != "test" ||
		!slices.Equal(store.scope.Platforms, []string{"tiktok"}) || !slices.Equal(store.scope.Games, []string{"demo-game"}) ||
		store.scope.From.Format("2006-01-02") != "2026-11-01" {
		t.Fatalf("option scope = %+v", store.scope)
	}
	values = get("/exceptions/filter-values", "field=stage", http.StatusOK)
	if err := json.Unmarshal(values.Body.Bytes(), &options); err != nil || !slices.Equal(options.Values, []string{"gameplay", "scene_load"}) {
		t.Fatalf("stage options = %+v, %v", options, err)
	}
	w := get("/exceptions", "event_name=runtime_error&event_name=login_result&error_code=JS_ERROR&error_code=ASSET_LOAD_FAILED&stage=gameplay&error_fingerprint=gap1-js&error_fingerprint=legacy", http.StatusOK)
	var result analytics.ExceptionPage
	if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil || result.Events != 2 || result.Users != 1 || result.Total != 2 {
		t.Fatalf("multi-select result = %+v, %v", result, err)
	}
	if !slices.Equal(store.filters.Codes, []string{"JS_ERROR", "ASSET_LOAD_FAILED"}) || !slices.Equal(store.filters.Fingerprints, []string{"gap1-js", "legacy"}) {
		t.Fatalf("repository filters = %+v", store.filters)
	}
	get("/exceptions/details", "event_name=runtime_error&error_code=JS_ERROR&error_code=ASSET_LOAD_FAILED&stage=gameplay&error_fingerprint=legacy", http.StatusBadRequest)
}
