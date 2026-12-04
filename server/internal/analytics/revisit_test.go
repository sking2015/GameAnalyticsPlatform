package analytics

import (
	"context"
	"reflect"
	"testing"
	"time"

	"gameanalytics/internal/model"
)

func TestRevisitRewardAttempts(t *testing.T) {
	zone := time.FixedZone("UTC+8", 8*60*60)
	start := time.Date(2026, 11, 19, 0, 0, 0, 0, zone)
	q := Query{From: start, To: start.AddDate(0, 0, 1), Now: start.AddDate(0, 0, 2), Zone: zone, Version: "2", Platform: "tiktok"}
	const education = "REVISIT_EDUCATION"
	const desktop = "ADD_TO_DESKTOP"
	var events []model.Event
	add := func(name, game, user, scene, trace string, props map[string]any) {
		if props == nil {
			props = map[string]any{}
		}
		props["revisit_trace_id"], props["reward_scene"] = trace, scene
		events = append(events, model.Event{EventName: name, GameID: game, AnonymousID: user, Platform: "tiktok", GameVersion: "2",
			Timestamp: start.Add(time.Duration(len(events)) * time.Second), Properties: props})
	}
	add(revisitQuery, "game", "a", education, "1", map[string]any{"result": "success", "eligible": false})
	add(revisitQuery, "game", "a", education, "1", map[string]any{"result": "failure"})
	add(revisitEligible, "game", "a", education, "1", nil)
	add(revisitEligible, "game", "a", education, "1", nil)
	add(revisitDuplicate, "game", "a", education, "1", map[string]any{"reward_amount": 20})
	add(revisitGranted, "game", "a", education, "1", map[string]any{"reward_amount": int32(20)})
	add(revisitReportInvoked, "game", "a", education, "1", nil)
	add(revisitReportFailed, "game", "a", education, "1", map[string]any{"stage": "report", "error_code": "SDK_ERROR"})
	add(revisitEligible, "game", "a", education, "2", nil)
	add(revisitDuplicate, "game", "a", education, "2", map[string]any{"reward_amount": 20})
	add(revisitDuplicate, "game", "a", education, "3", nil)
	add(revisitEligible, "game", "b", education, "1", nil)
	add(revisitGrantFailed, "game", "b", education, "1", nil)
	add(revisitEligible, "other-game", "a", education, "1", nil)
	add(revisitEligible, "game", "a", education, "", nil)
	add(revisitGranted, "game", "a", education, "", map[string]any{"reward_amount": -20})
	add(revisitGranted, "game", "a", desktop, "1", map[string]any{"reward_amount": int64(20)})
	add(revisitEligible, "game", "a", desktop, "1", nil)
	events[len(events)-1].GameVersion = "1"
	add(revisitEligible, "game", "a", desktop, "1", nil)
	events[len(events)-1].Timestamp = q.To
	add(revisitEligible, "game", "a", desktop, "1", nil)
	events[len(events)-1].Platform = "web"

	plan, ok := PlanSection("revisit")
	if !ok || len(plan.EventNames) != 8 || !plan.MatchVersion || plan.Daily || plan.Firsts || plan.PreviousDay || plan.FollowupDays != 0 {
		t.Fatalf("unexpected revisit query plan: %+v", plan)
	}
	page, err := plan.Build(context.Background(), q, events, nil, nil, EventSummary{}, 0)
	if err != nil {
		t.Fatal(err)
	}
	full, err := Build(context.Background(), q, events, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	var ids []string
	for _, section := range full.Sections {
		ids = append(ids, section.ID)
	}
	if want := []string{"overview", "startup", "funnel", "levels", "exceptions", "ads", "retention", "revisit"}; !reflect.DeepEqual(ids, want) {
		t.Fatalf("full sections: got %v, want %v", ids, want)
	}
	if !reflect.DeepEqual(full.Sections[7:], page.Sections) {
		t.Fatal("full and standalone revisit sections differ")
	}
	want := [][]any{
		{desktop, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0, int64(20), 0, 0, 0, 0, ratio(0, 0)},
		{education, 2, 1, 6, 3, 2, 1, 3, 1, 1, 1, int64(20), 4, 1, 2, 1, ratio(1, 3)},
	}
	if rows := page.Sections[0].Tables[2].Rows; !reflect.DeepEqual(rows, want) {
		t.Fatalf("reward rows: got %v, want %v", rows, want)
	}
	diagnosis := [][]any{{"report", "SDK_ERROR", education, "2", 1, 1}, {"unknown", "unknown", education, "2", 2, 2}}
	if rows := page.Sections[0].Tables[3].Rows; !reflect.DeepEqual(rows, diagnosis) {
		t.Fatalf("diagnosis rows: got %v, want %v", rows, diagnosis)
	}
}

func TestRevisitEntries(t *testing.T) {
	zone := time.FixedZone("UTC+8", 8*60*60)
	start := time.Date(2026, 11, 19, 0, 0, 0, 0, zone)
	q := Query{From: start, To: start.AddDate(0, 0, 2), Now: start.AddDate(0, 0, 2), Zone: zone}
	e := model.Event{EventName: revisitEntry, GameID: "game", Platform: "tiktok", AnonymousID: "a", Timestamp: start.UTC(),
		Properties: map[string]any{"launch_source": "sidebar", "scene": "raw"}}
	secondDay := e
	secondDay.Timestamp = e.Timestamp.AddDate(0, 0, 1)
	unknown := e
	unknown.Properties = map[string]any{"launch_source": "new-source", "scene": int64(123)}
	legacy := e
	legacy.EventName = "sidebar_click"
	resume := e
	resume.EventName = "session_show"
	plan, _ := PlanSection("revisit")
	page, err := plan.Build(context.Background(), q, []model.Event{e, secondDay, unknown, legacy, resume}, nil, nil, EventSummary{}, 0)
	if err != nil {
		t.Fatal(err)
	}
	channels := [][]any{{"sidebar", "raw", 2, 1}, {"unknown", "123", 1, 1}}
	if rows := page.Sections[0].Tables[0].Rows; !reflect.DeepEqual(rows, channels) {
		t.Fatalf("channel rows: got %v, want %v", rows, channels)
	}
	daily := [][]any{{"2026-11-19", "sidebar", "raw", 1, 1}, {"2026-11-19", "unknown", "123", 1, 1}, {"2026-11-20", "sidebar", "raw", 1, 1}}
	if rows := page.Sections[0].Tables[1].Rows; !reflect.DeepEqual(rows, daily) {
		t.Fatalf("daily rows: got %v, want %v", rows, daily)
	}
	empty, err := plan.Build(context.Background(), q, nil, nil, nil, EventSummary{}, 0)
	if err != nil {
		t.Fatal(err)
	}
	for _, table := range empty.Sections[0].Tables {
		if table.Rows == nil || len(table.Rows) != 0 {
			t.Fatalf("expected empty row array for %s, got %#v", table.ID, table.Rows)
		}
	}
}
