package analytics

import (
	"context"
	"slices"

	"gameanalytics/internal/model"
)

var entryEventNames = []string{"shortcut_offer", "shortcut_click", "shortcut_result", "sidebar_offer", "sidebar_click", "sidebar_reward_claim"}

type SectionPlan struct {
	EventNames   []string
	Daily        bool
	Firsts       bool
	Summary      bool
	ActiveCount  bool
	MatchVersion bool
	PreviousDay  bool
	FollowupDays int
	StartupTail  bool
	build        func(data) Section
}

var sectionPlans = map[string]SectionPlan{
	"overview": {Daily: true, Firsts: true, Summary: true, build: data.overview},
	"startup": {
		EventNames:  []string{"app_boot", "game_ready", "startup_error", "offline_mode_enter", "login_result", "startup_stage_start", "startup_stage_end"},
		PreviousDay: true, StartupTail: true, build: data.startup,
	},
	"funnel": {
		EventNames: []string{"app_boot", "game_ready", "home_enter", "tutorial_start", "tutorial_complete", "level_start", "level_complete",
			"ad_opportunity", "ad_button_click", "ad_show_request", "ad_show_success", "ad_complete", "ad_skip"},
		Daily: true, Firsts: true, FollowupDays: 7, build: data.funnel,
	},
	"levels": {
		EventNames:  append(slices.Clone(ActivityNames), "level_progress", "level_event"),
		PreviousDay: true, FollowupDays: 7, build: data.levels,
	},
	"exceptions": {
		EventNames: []string{"runtime_error", "network_error", "startup_error", "ad_show_fail", "ad_preload_fail",
			"login_result", "startup_stage_end", "shortcut_result", "sidebar_reward_claim"},
		MatchVersion: true, build: data.anomalies,
	},
	"ads": {
		EventNames: []string{"game_ready", "ad_opportunity", "ad_button_click", "ad_preload_start", "ad_preload_success", "ad_preload_fail",
			"ad_show_request", "ad_show_success", "ad_show_fail", "ad_complete", "ad_skip", "ad_reward_granted"},
		Daily: true, Firsts: true, ActiveCount: true, PreviousDay: true, FollowupDays: 7, build: data.ads,
	},
	"retention": {
		EventNames: entryEventNames, Daily: true, Firsts: true, MatchVersion: true, build: data.retention,
	},
	"revisit": {
		EventNames: revisitEventNames, MatchVersion: true, build: data.revisit,
	},
}

func PlanSection(id string) (SectionPlan, bool) {
	plan, ok := sectionPlans[id]
	return plan, ok
}

func (p SectionPlan) Build(ctx context.Context, q Query, events []model.Event, firsts []UserHistory, days []DailyActivity, summary EventSummary, activeCount int) (Report, error) {
	if err := ctx.Err(); err != nil {
		return Report{}, err
	}
	d := prepare(q, events, firsts, days)
	if p.Summary {
		d.summary = &summary
	}
	if p.ActiveCount {
		d.activeCount = &activeCount
	}
	section := p.build(d)
	return Report{From: q.From, To: q.To, TimeZone: q.Zone.String(), Sections: []Section{section}}, ctx.Err()
}
