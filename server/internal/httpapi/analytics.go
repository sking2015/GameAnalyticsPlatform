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
	section := c.Query("section")
	plan, known := analytics.PlanSection(section)
	if section != "" && !known {
		fail(c, http.StatusBadRequest, "invalid analytics section")
		return
	}
	if !a.initialized() {
		fail(c, http.StatusServiceUnavailable, "database not initialized")
		return
	}
	if !a.takeAnalyticsSlot(c) {
		return
	}
	defer func() { <-a.analyticsSlots }()
	if q.Platform != "" {
		scope.Platforms = []string{q.Platform}
	}
	eventsScope, dailyScope := scope, scope
	eventsScope.From, eventsScope.To = start, end
	dailyScope.From, dailyScope.To = start, end
	if !known || plan.PreviousDay {
		eventsScope.From = start.AddDate(0, 0, -1)
	}
	if !known {
		eventsScope.To = end.AddDate(0, 0, 7)
		dailyScope = eventsScope
	} else {
		eventsScope.Names = plan.EventNames
		eventsScope.To = end.AddDate(0, 0, plan.FollowupDays)
		if plan.StartupTail {
			eventsScope.To = end.Add(q.StartupWindow)
		}
		if plan.MatchVersion {
			eventsScope.Version = q.Version
		}
		if section == "retention" {
			// Entry and offline context may precede the first active event in a cross-midnight session.
			dailyScope.From = start.AddDate(0, 0, -1)
			dailyScope.To = end.AddDate(0, 0, 7)
		}
	}
	if now.Before(eventsScope.To) {
		eventsScope.To = now
	}
	ctx := c.Request.Context()
	var events []model.Event
	if (!known || len(plan.EventNames) > 0) && eventsScope.From.Before(eventsScope.To) {
		events, err = a.store.AnalyticsEvents(ctx, eventsScope)
		if a.analyticsFailure(c, "analytics events", err) {
			return
		}
	}
	var days []analytics.DailyActivity
	if !known || plan.Daily {
		days, err = a.store.AnalyticsDaily(ctx, dailyScope)
		if a.analyticsFailure(c, "analytics daily activity", err) {
			return
		}
	}
	var firsts []analytics.UserHistory
	if !known || plan.Firsts {
		firsts, err = a.store.AnalyticsFirsts(ctx, analytics.Candidates(q, events, days))
		if a.analyticsFailure(c, "analytics history", err) {
			return
		}
	}
	var report analytics.Report
	if known {
		var summary analytics.EventSummary
		var activeCount int
		reportScope := scope
		reportScope.From, reportScope.To, reportScope.Version = start, end, q.Version
		if now.Before(reportScope.To) {
			reportScope.To = now
		}
		if reportScope.From.Before(reportScope.To) {
			if plan.Summary {
				summary, err = a.store.AnalyticsSummary(ctx, reportScope)
				if a.analyticsFailure(c, "analytics summary", err) {
					return
				}
			}
			if plan.ActiveCount {
				activeCount, err = a.store.AnalyticsActiveCount(ctx, reportScope)
				if a.analyticsFailure(c, "analytics active users", err) {
					return
				}
			}
		}
		report, err = plan.Build(ctx, q, events, firsts, days, summary, activeCount)
	} else {
		report, err = analytics.Build(ctx, q, events, firsts, days)
	}
	if a.analyticsFailure(c, "analytics report", err) {
		return
	}
	c.JSON(http.StatusOK, report)
}

func (a api) takeAnalyticsSlot(c *gin.Context) bool {
	select {
	case a.analyticsSlots <- struct{}{}:
		return true
	default:
		c.Header("Retry-After", "1")
		fail(c, http.StatusTooManyRequests, "analytics busy, retry later")
		return false
	}
}

func (a api) analyticsFailure(c *gin.Context, operation string, err error) bool {
	if err == nil {
		return false
	}
	if c.Query("section") != "" {
		switch {
		case errors.Is(err, repository.ErrAnalyticsLimit):
			fail(c, http.StatusUnprocessableEntity, "当前分析页所需的事件超过 50,000 条，请缩短日期范围。")
			return true
		case errors.Is(err, repository.ErrDailyLimit):
			fail(c, http.StatusUnprocessableEntity, "当前分析页所需的每日会话记录超过 50,000 条，请缩短日期范围。")
			return true
		}
	}
	if errors.Is(err, repository.ErrAnalyticsLimit) || errors.Is(err, repository.ErrDailyLimit) {
		fail(c, http.StatusUnprocessableEntity, err.Error())
	} else {
		a.dbFailure(c, operation, err)
	}
	return true
}
