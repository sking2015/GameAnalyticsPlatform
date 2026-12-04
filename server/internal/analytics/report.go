package analytics

import (
	"cmp"
	"context"
	"math"
	"slices"
	"strconv"
	"time"

	"gameanalytics/internal/model"
)

var ActivityNames = []string{"game_ready", "home_enter", "tutorial_start", "tutorial_complete", "level_start",
	"level_complete", "level_fail", "ad_opportunity", "session_heartbeat"}

var PropertyNames = []string{"device_model", "os", "network_type", "online_mode", "launch_source",
	"stage", "stage_trace_id", "duration_ms", "result", "error_code", "level", "attempt_id", "scene", "checkpoint", "progress",
	"placement", "opportunity_id", "ad_trace_id", "preload_id", "reward_expected",
	"revisit_trace_id", "reward_scene", "reward_amount", "campaign", "eligible"}

type sessionID struct {
	User
	ID string
}

type Query struct {
	From, To, Now     time.Time
	Zone              *time.Location
	Version, Platform string
	StartupWindow     time.Duration
}

type Rate struct {
	N     int      `json:"n"`
	D     int      `json:"d"`
	Value *float64 `json:"value"`
}

func ratio(n, d int) Rate {
	return Rate{n, d, average(float64(n), d)}
}

func average(n float64, d int) *float64 {
	if d == 0 {
		return nil
	}
	value := n / float64(d)
	return &value
}

type Table struct {
	ID      string   `json:"id"`
	Title   string   `json:"title"`
	Columns []string `json:"columns"`
	Rows    [][]any  `json:"rows"`
	Trace   bool     `json:"trace,omitempty"`
}

func table(id, title string, columns ...string) Table {
	return Table{ID: id, Title: title, Columns: columns, Rows: [][]any{}}
}

func (t *Table) row(cells ...any) { t.Rows = append(t.Rows, cells) }

type Section struct {
	ID     string  `json:"id"`
	Title  string  `json:"title"`
	Tables []Table `json:"tables"`
}

type Report struct {
	From     time.Time `json:"from"`
	To       time.Time `json:"to"`
	TimeZone string    `json:"time_zone"`
	Sections []Section `json:"sections"`
}

type EventSummary struct {
	Events   int       `bson:"events"`
	Sessions int       `bson:"sessions"`
	Last     time.Time `bson:"last"`
}

type data struct {
	Query
	events      []model.Event
	users       map[User][]model.Event
	sessions    map[sessionID][]model.Event
	firstBoot   map[User]model.Event
	firstActive map[User]model.Event
	days        map[User][]DailyActivity
	summary     *EventSummary
	activeCount *int
}

func prepare(q Query, events []model.Event, firsts []UserHistory, days []DailyActivity) data {
	d := data{
		Query: q, events: events, users: map[User][]model.Event{}, sessions: map[sessionID][]model.Event{},
		firstBoot: map[User]model.Event{}, firstActive: map[User]model.Event{}, days: map[User][]DailyActivity{},
	}
	slices.SortFunc(events, compare)
	for _, event := range events {
		key := userOf(event)
		session := sessionOf(event)
		d.users[key] = append(d.users[key], event)
		d.sessions[session] = append(d.sessions[session], event)
	}
	for _, h := range firsts {
		if h.Boot != nil {
			d.firstBoot[h.User] = h.Boot.event(h.User, "app_boot")
		}
		if h.Active != nil {
			d.firstActive[h.User] = h.Active.event(h.User, "")
		}
	}
	for _, row := range days {
		d.days[row.User] = append(d.days[row.User], row)
	}
	return d
}

func Build(ctx context.Context, q Query, events []model.Event, firsts []UserHistory, days []DailyActivity) (Report, error) {
	d := prepare(q, events, firsts, days)
	report := Report{From: q.From, To: q.To, TimeZone: q.Zone.String()}
	for _, section := range []func() Section{d.overview, d.startup, d.funnel, d.levels, d.anomalies, d.ads, d.retention, d.revisit} {
		if err := ctx.Err(); err != nil {
			return Report{}, err
		}
		report.Sections = append(report.Sections, section())
	}
	return report, ctx.Err()
}

func userOf(e model.Event) User         { return Identity(e) }
func sessionOf(e model.Event) sessionID { return sessionID{userOf(e), e.SessionID} }

func compare(a, b model.Event) int {
	if n := a.Timestamp.Compare(b.Timestamp); n != 0 {
		return n
	}
	if n := cmp.Compare(a.Sequence, b.Sequence); n != 0 {
		return n
	}
	return cmp.Compare(a.EventID, b.EventID)
}

func active(e model.Event) bool { return slices.Contains(ActivityNames, e.EventName) }

func in(t, from, to time.Time) bool { return !t.Before(from) && t.Before(to) }

func (q Query) matches(e model.Event) bool {
	return in(e.Timestamp, q.From, q.To) && !e.Timestamp.After(q.Now) && (q.Version == "" || q.Version == e.GameVersion) &&
		(q.Platform == "" || q.Platform == e.Platform)
}

func (q Query) day(t time.Time) time.Time {
	t = t.In(q.Zone)
	return time.Date(t.Year(), t.Month(), t.Day(), 0, 0, 0, 0, q.Zone)
}

func str(e model.Event, field string) string {
	value, _ := e.Properties[field].(string)
	return value
}

func dim(e model.Event, field string) string {
	if value := str(e, field); value != "" {
		return value
	}
	return "unknown"
}

func number(e model.Event, field string) (int64, bool) {
	switch v := e.Properties[field].(type) {
	case int32:
		return int64(v), v >= 0
	case int64:
		return v, v >= 0
	case int:
		return int64(v), v >= 0
	}
	return 0, false
}

func level(e model.Event) int64 {
	value, _ := number(e, "level")
	return value
}

func is(e model.Event, names ...string) bool { return slices.Contains(names, e.EventName) }

func outcome(e model.Event) string {
	switch str(e, "result") {
	case "success", "ok":
		return "success"
	case "failure", "fail", "error":
		return "failure"
	default:
		return "unknown"
	}
}

func duration(begin, end model.Event) int64 {
	if ms, ok := number(end, "duration_ms"); ok {
		return ms
	}
	return end.Timestamp.Sub(begin.Timestamp).Milliseconds()
}

func durations(values []int64) []any {
	if len(values) == 0 {
		return []any{0, nil, nil, nil, nil}
	}
	slices.Sort(values)
	var total float64
	for _, value := range values {
		total += float64(value)
	}
	p := func(q float64) int64 { return values[int(math.Ceil(q*float64(len(values))))-1] }
	return []any{len(values), average(total, len(values)), p(.5), p(.9), p(.95)}
}

func sortedKeys[V any](m map[string]V) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	return keys
}

func next(events []model.Event, from int, pred func(model.Event) bool) int {
	for i := from; i < len(events); i++ {
		if pred(events[i]) {
			return i
		}
	}
	return -1
}

func (d data) overview() Section {
	t := table("overview", "范围内去重汇总", "指标", "数量")
	activeUsers := map[User]bool{}
	newUsers := 0
	summary := d.summary
	if summary == nil {
		legacy := d.summarizeEvents()
		summary = &legacy
	}
	for user, days := range d.days {
		for _, day := range days {
			if d.activeDay(day) {
				activeUsers[user] = true
				break
			}
		}
	}
	for _, e := range d.firstActive {
		if d.matches(e) {
			newUsers++
		}
	}
	t.row("新增用户数", newUsers)
	t.row("活跃用户数", len(activeUsers))
	t.row("会话数量", summary.Sessions)
	t.row("事件数量", summary.Events)
	if !summary.Last.IsZero() {
		t.row("最近数据接收时间", summary.Last.In(d.Zone).Format(time.RFC3339))
	}
	return Section{"overview", "数据总览", []Table{t}}
}

func (d data) summarizeEvents() EventSummary {
	var summary EventSummary
	sessions := map[sessionID]bool{}
	for _, e := range d.events {
		if !d.matches(e) {
			continue
		}
		summary.Events++
		if e.ReceivedAt.After(summary.Last) {
			summary.Last = e.ReceivedAt
		}
		sessions[sessionOf(e)] = true
	}
	summary.Sessions = len(sessions)
	return summary
}

func (d data) mode(e model.Event) string {
	if mode := str(e, "online_mode"); mode == "online" || mode == "offline" {
		return mode
	}
	first := SnapshotOf(e)
	for _, day := range d.days[userOf(e)] {
		if day.Session == e.SessionID && day.Offline != nil && !first.Before(*day.Offline) {
			return "offline"
		}
	}
	return "unknown"
}

func (d data) entry(e model.Event) string {
	if value := str(e, "launch_source"); value != "" {
		return value
	}
	first := SnapshotOf(e)
	var entry *Snapshot
	for _, day := range d.days[userOf(e)] {
		if day.Session == e.SessionID && day.Entry != nil && !first.Before(*day.Entry) && (entry == nil || day.Entry.Before(*entry)) {
			entry = day.Entry
		}
	}
	if entry != nil {
		return entry.Entry
	}
	return "unknown"
}

func progressLabel(level int64) string {
	if level == 0 {
		return "未观察到通关"
	}
	return strconv.FormatInt(level, 10)
}
