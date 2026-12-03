package httpapi

import (
	"errors"
	"fmt"
	"net/http"
	"time"

	"gameanalytics/internal/analytics"
	"gameanalytics/internal/model"
	"gameanalytics/internal/repository"
	"github.com/gin-gonic/gin"
)

func (a api) analyticsDates(c *gin.Context, now time.Time) (time.Time, time.Time, error) {
	const date = "2006-01-02"
	now = now.In(a.cfg.Zone)
	start := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, a.cfg.Zone)
	end := start.AddDate(0, 0, 1)
	from, to := c.Query("date_from"), c.Query("date_to")
	if from != "" || to != "" {
		var fromErr, toErr error
		start, fromErr = time.ParseInLocation(date, from, a.cfg.Zone)
		last, toErr := time.ParseInLocation(date, to, a.cfg.Zone)
		if fromErr != nil || toErr != nil || last.Before(start) {
			return time.Time{}, time.Time{}, errors.New("provide two ordered dates in YYYY-MM-DD")
		}
		end = last.AddDate(0, 0, 1)
	}
	maxDays := int(a.cfg.MaxRange / (24 * time.Hour))
	if end.After(start.AddDate(0, 0, maxDays)) {
		return time.Time{}, time.Time{}, fmt.Errorf("analytics date range must be at most %d calendar days", maxDays)
	}
	return start, end, nil
}

func (a api) analyticsReport(c *gin.Context) {
	scope, err := a.gameFilter(c)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	now := time.Now()
	start, end, err := a.analyticsDates(c, now)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
		return
	}
	q := analytics.Query{From: start, To: end, Now: now, Zone: a.cfg.Zone, Version: c.Query("game_version"),
		Platform: c.Query("platform"), StartupWindow: a.cfg.StartupWindow}
	if (q.Version != "" && !model.ValidText(q.Version, 64)) || (q.Platform != "" && !model.ValidText(q.Platform, 32)) {
		fail(c, http.StatusBadRequest, "invalid version or platform filter")
		return
	}
	if !a.initialized() {
		fail(c, http.StatusServiceUnavailable, "database not initialized")
		return
	}
	select {
	case a.analyticsSlots <- struct{}{}:
		defer func() { <-a.analyticsSlots }()
	default:
		c.Header("Retry-After", "1")
		fail(c, http.StatusTooManyRequests, "analytics busy, retry later")
		return
	}
	scope.From = start.AddDate(0, 0, -1)
	scope.To = end.AddDate(0, 0, 7)
	if q.Platform != "" {
		scope.Platforms = []string{q.Platform}
	}
	dailyScope := scope
	if now.Before(scope.To) {
		scope.To = now
	}
	ctx := c.Request.Context()
	events, err := a.store.AnalyticsEvents(ctx, scope)
	if errors.Is(err, repository.ErrAnalyticsLimit) {
		fail(c, http.StatusUnprocessableEntity, err.Error())
		return
	}
	if err != nil {
		a.dbFailure(c, "analytics events", err)
		return
	}
	days, err := a.store.AnalyticsDaily(ctx, dailyScope)
	if errors.Is(err, repository.ErrDailyLimit) {
		fail(c, http.StatusUnprocessableEntity, err.Error())
		return
	}
	if err != nil {
		a.dbFailure(c, "analytics daily activity", err)
		return
	}
	firsts, err := a.store.AnalyticsFirsts(ctx, analytics.Candidates(q, events, days))
	if err != nil {
		a.dbFailure(c, "analytics history", err)
		return
	}
	report, err := analytics.Build(ctx, q, events, firsts, days)
	if err != nil {
		a.dbFailure(c, "analytics report", err)
		return
	}
	c.JSON(http.StatusOK, report)
}
