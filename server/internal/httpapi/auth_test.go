package httpapi

import (
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"gameanalytics/internal/config"
	"golang.org/x/crypto/bcrypt"
)

func TestProductionSessionHTTPSAndOrigin(t *testing.T) {
	hash, err := bcrypt.GenerateFromPassword([]byte("test-password"), bcrypt.MinCost)
	if err != nil {
		t.Fatal(err)
	}
	cfg := config.Config{
		Environment: "production", AdminUser: "ops", AdminPasswordHash: string(hash), SessionTTL: time.Hour,
		Concurrent: 1, Timeout: time.Second,
	}
	handler := Router(t.Context(), cfg, nil, func() bool { return false }, slog.New(slog.NewTextHandler(io.Discard, nil)))
	post := func(path, peer, proto, origin, body string, cookie *http.Cookie) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, "http://admin.example"+path, strings.NewReader(body))
		req.RemoteAddr = peer
		req.Header.Set("X-Forwarded-Proto", proto)
		req.Header.Set("Origin", origin)
		req.Header.Set("Content-Type", "application/json")
		if cookie != nil {
			req.AddCookie(cookie)
		}
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		return rec
	}
	const (
		login   = "/api/v1/admin/auth/login"
		logout  = "/api/v1/admin/auth/logout"
		payload = `{"username":"ops","password":"test-password"}`
		local   = "127.0.0.1:1234"
		origin  = "https://admin.example"
	)
	for _, peer := range []string{local, "192.0.2.8:1234"} {
		proto := "https"
		if peer == local {
			proto = "http"
		}
		if response := post(login, peer, proto, origin, payload, nil); response.Code != http.StatusUpgradeRequired {
			t.Fatalf("expected HTTPS enforcement, got %d", response.Code)
		}
	}
	if response := post(login, local, "https", "https://foreign.example", payload, nil); response.Code != http.StatusForbidden {
		t.Fatalf("cross-origin login status = %d", response.Code)
	}
	response := post(login, local, "https", origin, payload, nil)
	cookies := response.Result().Cookies()
	if response.Code != http.StatusNoContent || len(cookies) != 1 {
		t.Fatalf("HTTPS login status = %d", response.Code)
	}
	c := cookies[0]
	if !c.HttpOnly || !c.Secure || c.SameSite != http.SameSiteStrictMode || c.Domain != "" || c.Path != "/" {
		t.Fatal("production cookie attributes are invalid")
	}
	if response := post(logout, local, "https", "", "", c); response.Code != http.StatusForbidden {
		t.Fatalf("logout without an origin status = %d", response.Code)
	}
	if response := post(logout, local, "https", origin, "", c); response.Code != http.StatusNoContent {
		t.Fatalf("same-origin logout status = %d", response.Code)
	}
}

func TestLoginLockExpires(t *testing.T) {
	a := newAdminAuth(t.Context(), config.Config{})
	start := time.Now()
	for i := 0; i < loginFailures; i++ {
		if after := a.beginAttempt("client", start); after != 0 {
			t.Fatalf("attempt %d locked early", i)
		}
		a.finishAttempt("client", false, start)
	}
	if after := a.beginAttempt("client", start.Add(time.Minute)); after != 14*time.Minute {
		t.Fatalf("unexpected lock duration %s", after)
	}
	if after := a.beginAttempt("client", start.Add(loginWindow)); after != 0 {
		t.Fatalf("lock did not clear after its window: %s", after)
	}
}

func TestProductionRejectsTestIngest(t *testing.T) {
	cfg := config.Config{
		Environment: "production", Games: map[string]bool{"real-game": true}, IngestToken: "fixture-token",
		Concurrent: 1, Timeout: time.Second, BodyMax: 1 << 18,
	}
	// A nil store makes any attempt to write a test batch fail this test.
	handler := Router(t.Context(), cfg, nil, func() bool { return true }, slog.New(slog.NewTextHandler(io.Discard, nil)))
	for _, body := range []string{
		`{"environment":"test","game_id":"real-game","events":[]}`,
		`{"environment":"production","game_id":"demo-game","events":[]}`,
	} {
		req := httptest.NewRequest(http.MethodPost, "https://ingest.example/api/v1/events/batch", strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer fixture-token")
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, req)
		if response.Code != http.StatusBadRequest || !strings.Contains(response.Body.String(), "game_id or environment is not allowed") {
			t.Fatalf("production did not reject a test scope: %d %s", response.Code, response.Body.String())
		}
	}
}
