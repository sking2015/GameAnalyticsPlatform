package httpapi

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"path/filepath"
	"slices"
	"strconv"
	"time"

	"gameanalytics/internal/analytics"
	"gameanalytics/internal/config"
	"gameanalytics/internal/model"
	"gameanalytics/internal/repository"
	"github.com/gin-gonic/gin"
	"go.mongodb.org/mongo-driver/v2/bson"
)

type Store interface {
	Ping(context.Context) error
	Insert(context.Context, []model.Event) (repository.Receipt, error)
	Summary(context.Context, repository.Filter) (repository.Summary, error)
	EventCount(context.Context, repository.Filter, int64) (int64, error)
	List(context.Context, repository.Filter, int, int, bool) ([]model.Event, bool, error)
	FilterValues(context.Context, repository.Filter, string, string) ([]string, error)
	AnalyticsEvents(context.Context, repository.Filter) ([]model.Event, error)
	ExceptionEvents(context.Context, repository.Filter, analytics.ExceptionFilters) ([]model.Event, error)
	ExceptionSamples(context.Context, repository.Filter, []bson.ObjectID) ([]model.Event, error)
	AnalyticsSummary(context.Context, repository.Filter) (analytics.EventSummary, error)
	AnalyticsActiveCount(context.Context, repository.Filter) (int, error)
	AnalyticsFirsts(context.Context, []analytics.User) ([]analytics.UserHistory, error)
	AnalyticsDaily(context.Context, repository.Filter) ([]analytics.DailyActivity, error)
}

type api struct {
	cfg            config.Config
	store          Store
	log            *slog.Logger
	initialized    func() bool
	slots          chan struct{}
	analyticsSlots chan struct{}
}

func Router(ctx context.Context, cfg config.Config, store Store, initialized func() bool, log *slog.Logger) http.Handler {
	a := api{cfg, store, log, initialized, make(chan struct{}, cfg.Concurrent), make(chan struct{}, min(cfg.Concurrent, 2))}
	auth := newAdminAuth(ctx, cfg)
	r := gin.New()
	r.UseRawPath = true
	r.Use(gin.Recovery(), auth.requireHTTPS)
	r.GET("/health/live", func(c *gin.Context) { c.JSON(http.StatusOK, gin.H{"status": "live"}) })
	r.GET("/health/ready", a.ready)
	r.POST("/api/v1/events/batch", a.limit, a.ingest)
	r.POST("/api/v1/admin/auth/login", sameOrigin, auth.login)
	admin := r.Group("/api/v1/admin", auth.requireSession, sameOrigin, a.limit)
	admin.GET("/auth/status", func(c *gin.Context) { c.JSON(http.StatusOK, gin.H{"username": cfg.AdminUser}) })
	admin.POST("/auth/logout", auth.logout)
	admin.GET("/config", func(c *gin.Context) {
		games := make([]string, 0, len(cfg.Games))
		for game := range cfg.Games {
			games = append(games, game)
		}
		slices.Sort(games)
		c.JSON(http.StatusOK, gin.H{"games": games, "time_zone": cfg.Zone.String(), "environment": cfg.Environment})
	})
	admin.GET("/summary", a.summary)
	admin.GET("/analytics", a.analyticsReport)
	admin.GET("/analytics/exceptions", a.exceptions)
	admin.GET("/analytics/exceptions/details", a.exceptionDetails)
	admin.GET("/analytics/exceptions/filter-values", a.exceptionFilterValues)
	admin.GET("/filter-values", a.filterValues)
	admin.GET("/events", a.list)
	admin.GET("/sessions/:id/events", a.list)
	page := func(c *gin.Context) {
		c.Header("Cache-Control", "no-store")
		c.File(filepath.Join(cfg.DashboardDir, "index.html"))
	}
	r.GET("/", page)
	r.GET("/login", page)
	r.Static("/assets", filepath.Join(cfg.DashboardDir, "assets"))
	return r
}

func fail(c *gin.Context, status int, message string) {
	c.AbortWithStatusJSON(status, gin.H{"error": message})
}

func same(a, b string) int {
	x, y := sha256.Sum256([]byte(a)), sha256.Sum256([]byte(b))
	return subtle.ConstantTimeCompare(x[:], y[:])
}

func (a api) limit(c *gin.Context) {
	select {
	case a.slots <- struct{}{}:
		defer func() { <-a.slots }()
	default:
		c.Header("Retry-After", "1")
		fail(c, http.StatusTooManyRequests, "server busy, retry later")
		return
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), a.cfg.Timeout)
	defer cancel()
	c.Request = c.Request.WithContext(ctx)
	c.Next()
}

func (a api) ready(c *gin.Context) {
	ctx, cancel := context.WithTimeout(c.Request.Context(), time.Second)
	defer cancel()
	if !a.initialized() || a.store.Ping(ctx) != nil {
		fail(c, http.StatusServiceUnavailable, "database not ready")
		return
	}
	c.JSON(http.StatusOK, gin.H{"status": "ready"})
}

func (a api) dbFailure(c *gin.Context, operation string, err error) {
	a.log.Warn("database operation failed", "operation", operation, "error", err)
	c.Header("Retry-After", "1")
	fail(c, http.StatusServiceUnavailable, "database operation unavailable, retry later")
}

func (a api) ingest(c *gin.Context) {
	if a.cfg.IngestToken != "" && same(c.GetHeader("Authorization"), "Bearer "+a.cfg.IngestToken) != 1 {
		fail(c, http.StatusUnauthorized, "invalid ingest credentials")
		return
	}
	if c.Request.ContentLength > int64(a.cfg.BodyMax) {
		fail(c, http.StatusRequestEntityTooLarge, "request body exceeds byte limit")
		return
	}
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, int64(a.cfg.BodyMax))
	decoder := json.NewDecoder(c.Request.Body)
	decoder.DisallowUnknownFields()
	var batch model.Batch
	err := decoder.Decode(&batch)
	if err == nil {
		err = decoder.Decode(new(json.RawMessage))
		if err == io.EOF {
			err = nil
		} else if err == nil {
			err = errors.New("multiple JSON values")
		}
	}
	if err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			fail(c, http.StatusRequestEntityTooLarge, "request body exceeds byte limit")
		} else {
			fail(c, http.StatusBadRequest, "invalid JSON batch")
		}
		return
	}
	if batch.Environment != a.cfg.Environment || !a.cfg.Games[batch.GameID] {
		fail(c, http.StatusBadRequest, "game_id or environment is not allowed")
		return
	}
	if len(batch.Events) == 0 || len(batch.Events) > a.cfg.BatchMax {
		fail(c, http.StatusBadRequest, fmt.Sprintf("batch must contain 1 to %d events", a.cfg.BatchMax))
		return
	}
	events := make([]model.Event, len(batch.Events))
	now := time.Now()
	for i, input := range batch.Events {
		events[i], err = input.Event(batch.GameID, batch.Environment, now, a.cfg.PropertiesMax)
		if err != nil {
			fail(c, http.StatusBadRequest, fmt.Sprintf("events[%d]: %s", i, err))
			return
		}
	}
	if !a.initialized() {
		fail(c, http.StatusServiceUnavailable, "database not initialized")
		return
	}
	receipt, err := a.store.Insert(c.Request.Context(), events)
	if err != nil {
		a.dbFailure(c, "insert", err)
		return
	}
	c.JSON(http.StatusOK, receipt)
}

func (a api) gameFilter(c *gin.Context) (repository.Filter, error) {
	var f repository.Filter
	if environment := c.Query("environment"); environment != "" {
		if environment != a.cfg.Environment {
			return f, errors.New("environment does not match this deployment")
		}
		f.Environment = environment
	}
	games := c.QueryArray("game_id")
	switch c.Query("all_games") {
	case "true":
		if (len(games) > 0 && !slices.Equal(games, []string{""})) || c.Param("id") != "" {
			return f, errors.New("all_games cannot be combined with game_id or used for a session timeline")
		}
		for game := range a.cfg.Games {
			f.Games = append(f.Games, game)
		}
	case "":
		if len(games) == 0 || (c.Param("id") != "" && len(games) != 1) {
			return f, errors.New("provide an allowed game_id, with exactly one game_id for a session timeline")
		}
		for _, game := range games {
			if !a.cfg.Games[game] {
				return f, errors.New("game_id must be an allowed game")
			}
		}
		f.Games = games
	default:
		return f, errors.New("all_games must be true when provided")
	}
	return f, nil
}

func (a api) query(c *gin.Context) (repository.Filter, error) {
	f, err := a.gameFilter(c)
	if err != nil {
		return f, err
	}
	f.Names, f.Users = c.QueryArray("event_name"), c.QueryArray("anonymous_id")
	f.Sessions, f.Platforms = c.QueryArray("session_id"), c.QueryArray("platform")
	f.Version = c.Query("game_version")
	if f.Version != "" && !model.ValidText(f.Version, 64) {
		return f, errors.New("invalid game_version filter")
	}
	if id := c.Param("id"); id != "" {
		f.Sessions = []string{id}
	}
	for _, field := range []struct {
		values *[]string
		name   string
		max    int
	}{
		{&f.Names, "event_name", 64}, {&f.Users, "anonymous_id", 128},
		{&f.Sessions, "session_id", 128}, {&f.Platforms, "platform", 32},
	} {
		if slices.Equal(*field.values, []string{""}) {
			*field.values = nil
		}
		for _, value := range *field.values {
			if !model.ValidText(value, field.max) {
				return f, fmt.Errorf("invalid %s filter", field.name)
			}
		}
	}
	now := time.Now().In(a.cfg.Zone)
	f.From = time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, a.cfg.Zone)
	f.To = f.From.AddDate(0, 0, 1)
	defaultFrom, defaultTo := f.From, f.To
	from, to := c.Query("from"), c.Query("to")
	localFrom, localTo := c.Query("from_local"), c.Query("to_local")
	if localFrom != "" || localTo != "" {
		if from != "" || to != "" {
			return f, errors.New("use either local times or RFC3339 times")
		}
		var fromErr, toErr error
		f.From, fromErr = parseLocalTime(localFrom, a.cfg.Zone)
		f.To, toErr = parseLocalTime(localTo, a.cfg.Zone)
		if fromErr != nil || toErr != nil {
			return f, fmt.Errorf("provide valid start and end times in %s", a.cfg.Zone)
		}
	} else if from != "" || to != "" {
		var fromErr, toErr error
		f.From, fromErr = time.Parse(time.RFC3339, from)
		f.To, toErr = time.Parse(time.RFC3339, to)
		if fromErr != nil || toErr != nil {
			return f, errors.New("provide both from and to in RFC3339")
		}
	}
	// BSON dates have millisecond precision. Round each exclusive/inclusive boundary up
	// to select the same set of representable timestamps as the original range.
	isCurrentLocalDay := f.From.Equal(defaultFrom) && f.To.Equal(defaultTo)
	if !f.From.Before(f.To) || (f.To.Sub(f.From) > a.cfg.MaxRange && !isCurrentLocalDay) {
		return f, fmt.Errorf("time range must be positive and at most %d days", int(a.cfg.MaxRange.Hours()/24))
	}
	f.From, f.To = ceilMillis(f.From), ceilMillis(f.To)
	return f, nil
}

func parseLocalTime(value string, zone *time.Location) (time.Time, error) {
	layout := "2006-01-02T15:04"
	if len(value) == len(layout)+3 {
		layout += ":05"
	}
	parsed, err := time.ParseInLocation(layout, value, zone)
	if err == nil && parsed.Format(layout) != value {
		err = errors.New("invalid local time")
	}
	return parsed, err
}

func ceilMillis(t time.Time) time.Time {
	return t.UTC().Add(time.Millisecond - 1).Truncate(time.Millisecond)
}

func (a api) filterValues(c *gin.Context) {
	field, search := c.Query("field"), c.Query("search")
	switch field {
	case "event_name", "anonymous_id", "session_id", "game_version", "platform":
	default:
		fail(c, http.StatusBadRequest, "invalid filter field")
		return
	}
	if search != "" && !model.ValidText(search, 128) {
		fail(c, http.StatusBadRequest, "invalid filter search")
		return
	}
	var f repository.Filter
	var err error
	if c.Query("date_from") != "" || c.Query("date_to") != "" {
		f, err = a.gameFilter(c)
		if err == nil {
			f.From, f.To, err = a.analyticsDates(c, time.Now())
		}
	} else {
		f, err = a.query(c)
	}
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	if !a.initialized() {
		fail(c, http.StatusServiceUnavailable, "database not initialized")
		return
	}
	values, err := a.store.FilterValues(c.Request.Context(), f, field, search)
	if err != nil {
		a.dbFailure(c, "filter values", err)
		return
	}
	c.JSON(http.StatusOK, gin.H{"values": values})
}

func (a api) summary(c *gin.Context) {
	f, err := a.query(c)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	if !a.initialized() {
		fail(c, http.StatusServiceUnavailable, "database not initialized")
		return
	}
	result, err := a.store.Summary(c.Request.Context(), f)
	if err != nil {
		a.dbFailure(c, "summary", err)
		return
	}
	c.JSON(http.StatusOK, gin.H{
		"event_count": result.Events, "anonymous_user_count": result.Users, "session_count": result.Sessions,
		"last_received_at": result.LastReceived, "time_zone": a.cfg.Zone.String(), "from": f.From, "to": f.To,
		"from_local": f.From.In(a.cfg.Zone).Format("2006-01-02T15:04:05"),
		"to_local":   f.To.In(a.cfg.Zone).Format("2006-01-02T15:04:05"),
	})
}

func (a api) list(c *gin.Context) {
	f, err := a.query(c)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	timeline := c.Param("id") != ""
	pageQuery := c.DefaultQuery("page", "1")
	last := pageQuery == "last"
	const maxPage = 10000
	page, pageErr := strconv.Atoi(pageQuery)
	size, sizeErr := strconv.Atoi(c.DefaultQuery("page_size", "50"))
	if (!last && (pageErr != nil || page < 1 || page > maxPage)) || sizeErr != nil || size < 1 || size > 100 {
		fail(c, http.StatusBadRequest, "page must be 1-10000 and page_size 1-100")
		return
	}
	if !a.initialized() {
		fail(c, http.StatusServiceUnavailable, "database not initialized")
		return
	}
	ctx := c.Request.Context()
	if last {
		count, err := a.store.EventCount(ctx, f, int64(maxPage*size))
		if err != nil {
			a.dbFailure(c, "count timeline events", err)
			return
		}
		page = max(1, int((count+int64(size)-1)/int64(size)))
	}
	items, more, err := a.store.List(ctx, f, page, size, timeline)
	if err != nil {
		a.dbFailure(c, "list", err)
		return
	}
	c.JSON(http.StatusOK, gin.H{"items": items, "page": page, "page_size": size, "has_more": more && page < maxPage})
}
