package httpapi

import (
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"gameanalytics/internal/analytics"
	"gameanalytics/internal/model"
	"gameanalytics/internal/repository"
	"github.com/gin-gonic/gin"
)

func (a api) exceptionQuery(c *gin.Context, detail bool) (repository.Filter, analytics.ExceptionQuery, error) {
	var q analytics.ExceptionQuery
	f, err := a.gameFilter(c)
	if err != nil {
		return f, q, err
	}
	now := time.Now()
	f.From, f.To, err = a.analyticsDates(c, now)
	if err != nil {
		return f, q, err
	}
	f.Environment = a.cfg.Environment
	q.Version, q.Platform = c.Query("game_version"), c.Query("platform")
	q.Sort = c.DefaultQuery("sort", "events")
	if (q.Version != "" && !model.ValidText(q.Version, 64)) || (q.Platform != "" && !model.ValidText(q.Platform, 32)) ||
		(q.Sort != "events" && q.Sort != "users") {
		return f, q, errors.New("invalid exception filters")
	}
	plan, _ := analytics.PlanSection("exceptions")
	f.Names = plan.EventNames
	for _, field := range []struct {
		name   string
		values *[]string
		valid  func(string) bool
	}{
		{"event_name", &q.Filters.Kinds, func(value string) bool { return slices.Contains(plan.EventNames, value) }},
		{"error_code", &q.Filters.Codes, func(value string) bool { return len(value) <= 512 }},
		{"stage", &q.Filters.Stages, func(value string) bool { return len(value) <= 512 }},
		{"error_fingerprint", &q.Filters.Fingerprints, func(value string) bool {
			return value == analytics.LegacyFingerprint || model.ValidFingerprint(value)
		}},
	} {
		values := c.QueryArray(field.name)
		if len(values) > 50 {
			return f, q, fmt.Errorf("select at most 50 values for %s", field.name)
		}
		for _, value := range values {
			if value == "" {
				continue
			}
			if !field.valid(value) {
				return f, q, fmt.Errorf("invalid exception %s", field.name)
			}
			*field.values = append(*field.values, value)
		}
	}
	if len(q.Filters.Kinds) > 0 {
		f.Names = q.Filters.Kinds
	}
	f.Version = q.Version
	if q.Platform != "" {
		f.Platforms = []string{q.Platform}
	}
	maxSize, defaultSize := 50, "20"
	if detail {
		if c.Query("all_games") != "" || len(f.Games) != 1 || q.Version == "" || q.Platform == "" ||
			len(q.Filters.Kinds) != 1 || len(q.Filters.Codes) != 1 || len(q.Filters.Stages) != 1 || len(q.Filters.Fingerprints) != 1 {
			return f, q, errors.New("provide the complete exception group key")
		}
		q.Game = f.Games[0]
		q.Kind, q.Code, q.Stage, q.Fingerprint = q.Filters.Kinds[0], q.Filters.Codes[0], q.Filters.Stages[0], q.Filters.Fingerprints[0]
		maxSize, defaultSize = 10, "5"
	}
	var pageErr, sizeErr error
	q.Page, pageErr = strconv.Atoi(c.DefaultQuery("page", "1"))
	q.Size, sizeErr = strconv.Atoi(c.DefaultQuery("page_size", defaultSize))
	if pageErr != nil || sizeErr != nil || q.Page < 1 || q.Page > 50000 || q.Size < 1 || q.Size > maxSize {
		return f, q, fmt.Errorf("page must be 1-50000 and page_size 1-%d", maxSize)
	}
	return f, q, nil
}

func (a api) exceptions(c *gin.Context)       { a.queryExceptions(c, false, "", "") }
func (a api) exceptionDetails(c *gin.Context) { a.queryExceptions(c, true, "", "") }

func (a api) exceptionFilterValues(c *gin.Context) {
	field, search := c.Query("field"), strings.TrimSpace(c.Query("search"))
	switch field {
	case "event_name", "error_code", "stage", "error_fingerprint":
	default:
		fail(c, http.StatusBadRequest, "invalid exception filter field")
		return
	}
	if search != "" && !model.ValidText(search, 512) {
		fail(c, http.StatusBadRequest, "invalid exception filter search")
		return
	}
	a.queryExceptions(c, false, field, search)
}

func (a api) queryExceptions(c *gin.Context, detail bool, optionField, search string) {
	f, q, err := a.exceptionQuery(c, detail)
	if err != nil {
		fail(c, http.StatusBadRequest, err.Error())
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
	ctx := c.Request.Context()
	fromLocal, toLocal := f.From.Format("2006-01-02T15:04:05"), f.To.Format("2006-01-02T15:04:05")
	f.To = minTime(f.To, time.Now())
	var events []model.Event
	if f.From.Before(f.To) {
		events, err = a.store.ExceptionEvents(ctx, f, q.Filters)
	}
	if errors.Is(err, repository.ErrAnalyticsLimit) {
		fail(c, http.StatusUnprocessableEntity, "当前范围需要扫描超过 50,000 条事件，请缩短日期或筛选游戏、版本和平台。")
		return
	}
	if a.analyticsFailure(c, "exception events", err) {
		return
	}
	if optionField != "" {
		c.JSON(http.StatusOK, gin.H{"values": analytics.ExceptionOptions(events, q.Filters, optionField, search, 50)})
		return
	}
	if !detail {
		c.JSON(http.StatusOK, analytics.ExceptionGroups(events, q))
		return
	}
	details, ids := analytics.ExceptionDetail(events, q)
	if details.Group.Events == 0 {
		fail(c, http.StatusNotFound, "exception group not found in the selected scope")
		return
	}
	if len(ids) > 0 {
		details.Samples, err = a.store.ExceptionSamples(ctx, f, ids)
		if a.analyticsFailure(c, "exception samples", err) {
			return
		}
	}
	c.JSON(http.StatusOK, struct {
		analytics.ExceptionDetails
		FromLocal string `json:"from_local"`
		ToLocal   string `json:"to_local"`
	}{details, fromLocal, toLocal})
}

func minTime(a, b time.Time) time.Time {
	if a.Before(b) {
		return a
	}
	return b
}
