package httpapi

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"gameanalytics/internal/config"
	"github.com/gin-gonic/gin"
	"golang.org/x/crypto/bcrypt"
)

const (
	sessionCookie = "analytics_session"
	loginWindow   = 15 * time.Minute
	loginFailures = 5
	loginClients  = 4096
)

type loginAttempt struct {
	until    time.Time
	failures int
	active   bool
}

type adminAuth struct {
	user, hash string
	ttl        time.Duration
	production bool
	slots      chan struct{}
	mu         sync.Mutex
	sessions   map[string]time.Time
	attempts   map[string]loginAttempt
}

func newAdminAuth(ctx context.Context, cfg config.Config) *adminAuth {
	a := &adminAuth{
		user: cfg.AdminUser, hash: cfg.AdminPasswordHash, ttl: cfg.SessionTTL,
		production: cfg.Environment == "production", slots: make(chan struct{}, 4),
		sessions: make(map[string]time.Time), attempts: make(map[string]loginAttempt),
	}
	go a.cleanup(ctx)
	return a
}

func (a *adminAuth) cleanup(ctx context.Context) {
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case now := <-ticker.C:
			a.mu.Lock()
			for id, expires := range a.sessions {
				if !now.Before(expires) {
					delete(a.sessions, id)
				}
			}
			for ip, attempt := range a.attempts {
				if !attempt.active && !now.Before(attempt.until) {
					delete(a.attempts, ip)
				}
			}
			a.mu.Unlock()
		}
	}
}

func peerIP(r *http.Request) net.IP {
	host, _, _ := net.SplitHostPort(r.RemoteAddr)
	return net.ParseIP(host)
}

func isHTTPS(r *http.Request) bool {
	proto := r.Header.Values("X-Forwarded-Proto")
	return r.TLS != nil || (peerIP(r).IsLoopback() && len(proto) == 1 && proto[0] == "https")
}

func (a *adminAuth) requireHTTPS(c *gin.Context) {
	if a.production && !isHTTPS(c.Request) {
		fail(c, http.StatusUpgradeRequired, "HTTPS required")
		return
	}
	c.Next()
}

func sameOrigin(c *gin.Context) {
	switch c.Request.Method {
	case http.MethodGet, http.MethodHead, http.MethodOptions:
		c.Next()
	default:
		scheme := "http"
		if isHTTPS(c.Request) {
			scheme = "https"
		}
		origins := c.Request.Header.Values("Origin")
		if len(origins) != 1 || !strings.EqualFold(origins[0], scheme+"://"+c.Request.Host) {
			fail(c, http.StatusForbidden, "same-origin request required")
			return
		}
		c.Next()
	}
}

func loginClient(r *http.Request) string {
	peer := peerIP(r)
	if peer.IsLoopback() && isHTTPS(r) {
		realIP := r.Header.Values("X-Real-IP")
		if len(realIP) == 1 {
			if address := net.ParseIP(realIP[0]); address != nil {
				return address.String()
			}
		}
	}
	return peer.String()
}

func (a *adminAuth) beginAttempt(ip string, now time.Time) time.Duration {
	a.mu.Lock()
	defer a.mu.Unlock()
	attempt, exists := a.attempts[ip]
	if attempt.active {
		return time.Second
	}
	if !now.Before(attempt.until) {
		if !exists && len(a.attempts) >= loginClients {
			return time.Minute
		}
		attempt = loginAttempt{until: now.Add(loginWindow)}
	}
	if attempt.failures >= loginFailures {
		return attempt.until.Sub(now)
	}
	attempt.active = true
	a.attempts[ip] = attempt
	return 0
}

func (a *adminAuth) finishAttempt(ip string, valid bool, now time.Time) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if valid {
		delete(a.attempts, ip)
		return
	}
	attempt := a.attempts[ip]
	attempt.active = false
	attempt.failures++
	if attempt.failures == loginFailures {
		attempt.until = now.Add(loginWindow)
	}
	a.attempts[ip] = attempt
}

func retryLogin(c *gin.Context, after time.Duration) {
	c.Header("Retry-After", strconv.FormatInt(int64((after+time.Second-1)/time.Second), 10))
	fail(c, http.StatusTooManyRequests, "too many login attempts, retry later")
}

func (a *adminAuth) login(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	media, _, _ := mime.ParseMediaType(c.GetHeader("Content-Type"))
	if media != "application/json" {
		fail(c, http.StatusUnsupportedMediaType, "JSON login credentials required")
		return
	}
	var input struct {
		Username string `json:"username"`
		Password string `json:"password"`
	}
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 2048)
	decoder := json.NewDecoder(c.Request.Body)
	if err := decoder.Decode(&input); err != nil || !errors.Is(decoder.Decode(new(json.RawMessage)), io.EOF) ||
		len(input.Password) == 0 || len(input.Password) > 72 || len(input.Username) == 0 || len(input.Username) > 128 {
		fail(c, http.StatusBadRequest, "invalid login credentials format")
		return
	}
	select {
	case a.slots <- struct{}{}:
		defer func() { <-a.slots }()
	default:
		retryLogin(c, time.Second)
		return
	}
	ip := loginClient(c.Request)
	if after := a.beginAttempt(ip, time.Now()); after > 0 {
		retryLogin(c, after)
		return
	}
	passwordOK := bcrypt.CompareHashAndPassword([]byte(a.hash), []byte(input.Password)) == nil
	valid := same(a.user, input.Username) == 1 && passwordOK
	now := time.Now()
	a.finishAttempt(ip, valid, now)
	if !valid {
		fail(c, http.StatusUnauthorized, "invalid username or password")
		return
	}
	var random [32]byte
	rand.Read(random[:])
	id := base64.RawURLEncoding.EncodeToString(random[:])
	a.mu.Lock()
	delete(a.sessions, sessionID(c.Request))
	a.sessions[id] = now.Add(a.ttl)
	a.mu.Unlock()
	a.setCookie(c, id, int(a.ttl/time.Second))
	c.Status(http.StatusNoContent)
}

func sessionID(r *http.Request) string {
	cookie, err := r.Cookie(sessionCookie)
	if err != nil || len(cookie.Value) != base64.RawURLEncoding.EncodedLen(32) {
		return ""
	}
	return cookie.Value
}

func (a *adminAuth) setCookie(c *gin.Context, value string, maxAge int) {
	cookie := &http.Cookie{
		Name: sessionCookie, Value: value, Path: "/", MaxAge: maxAge,
		HttpOnly: true, Secure: isHTTPS(c.Request), SameSite: http.SameSiteStrictMode,
	}
	if maxAge < 0 {
		cookie.Expires = time.Unix(1, 0).UTC()
	}
	http.SetCookie(c.Writer, cookie)
}

func (a *adminAuth) requireSession(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	id := sessionID(c.Request)
	a.mu.Lock()
	expires := a.sessions[id]
	valid := time.Now().Before(expires)
	if !valid {
		delete(a.sessions, id)
	}
	a.mu.Unlock()
	if !valid {
		fail(c, http.StatusUnauthorized, "admin authentication required")
		return
	}
	c.Next()
}

func (a *adminAuth) logout(c *gin.Context) {
	a.mu.Lock()
	delete(a.sessions, sessionID(c.Request))
	a.mu.Unlock()
	a.setCookie(c, "", -1)
	c.Status(http.StatusNoContent)
}
