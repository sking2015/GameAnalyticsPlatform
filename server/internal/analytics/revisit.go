package analytics

import (
	"cmp"
	"slices"
	"strconv"
	"time"

	"gameanalytics/internal/model"
)

const (
	revisitEntry         = "revisit_entry"
	revisitQuery         = "revisit_reward_query"
	revisitEligible      = "revisit_reward_eligible"
	revisitGranted       = "revisit_reward_granted"
	revisitDuplicate     = "revisit_reward_duplicate"
	revisitGrantFailed   = "revisit_reward_grant_failed"
	revisitReportInvoked = "revisit_reward_report_invoked"
	revisitReportFailed  = "revisit_reward_report_failed"
)

var revisitEventNames = []string{revisitEntry, revisitQuery, revisitEligible, revisitGranted,
	revisitDuplicate, revisitGrantFailed, revisitReportInvoked, revisitReportFailed}

type revisitCount struct {
	events int
	users  map[User]bool
}

func (c *revisitCount) add(user User) {
	if c.users == nil {
		c.users = map[User]bool{}
	}
	c.users[user] = true
	c.events++
}

type revisitAttempt struct {
	user  User
	scene string
	trace string
}

type revisitAttemptState struct {
	eligible, granted, duplicate bool
}

type revisitReward struct {
	queries, queryFailures, duplicates, grantFailures, reportCalls, reportFailures int
	eligible, granted                                                              revisitCount
	amount                                                                         int64
	eligibleAttempts, confirmedAttempts, alreadyGranted, eligibleAlreadyGranted    int
}

func revisitRewardScene(e model.Event) string {
	switch scene := str(e, "reward_scene"); scene {
	case "REVISIT_EDUCATION", "ADD_TO_DESKTOP":
		return scene
	default:
		return "unknown"
	}
}

func revisitSource(e model.Event) string {
	switch source := str(e, "launch_source"); source {
	case "sidebar", "shortcut", "scan_qrcode", "direct":
		return source
	default:
		return "unknown"
	}
}

func revisitRawScene(e model.Event) string {
	if scene := str(e, "scene"); scene != "" {
		return scene
	}
	if scene, ok := number(e, "scene"); ok {
		return strconv.FormatInt(scene, 10)
	}
	return "unknown"
}

func orderRevisitRows(t *Table, columns int) {
	slices.SortFunc(t.Rows, func(a, b []any) int {
		for i := 0; i < columns; i++ {
			if order := cmp.Compare(a[i].(string), b[i].(string)); order != 0 {
				return order
			}
		}
		return 0
	})
}

func (d data) revisit() Section {
	type channel struct{ source, scene string }
	type dailyChannel struct {
		day string
		channel
	}
	type failure struct{ stage, code, scene, version string }
	channels := map[channel]*revisitCount{}
	daily := map[dailyChannel]*revisitCount{}
	rewards := map[string]*revisitReward{}
	attempts := map[revisitAttempt]revisitAttemptState{}
	failures := map[failure]*revisitCount{}
	trace := table("revisit_exception_trace", "最近 30 条复访异常", "事件时间", "游戏", "匿名安装 ID", "会话", "事件", "阶段",
		"错误码", "奖励场景", "版本", "业务尝试 ID", "平台")
	trace.Trace = true

	for i := len(d.events) - 1; i >= 0; i-- {
		e := d.events[i]
		if !slices.Contains(revisitEventNames, e.EventName) || !d.matches(e) {
			continue
		}
		user := userOf(e)
		if e.EventName == revisitEntry {
			key := channel{revisitSource(e), revisitRawScene(e)}
			if channels[key] == nil {
				channels[key] = &revisitCount{}
			}
			channels[key].add(user)
			day := dailyChannel{d.day(e.Timestamp).Format(time.DateOnly), key}
			if daily[day] == nil {
				daily[day] = &revisitCount{}
			}
			daily[day].add(user)
			continue
		}

		scene := revisitRewardScene(e)
		if rewards[scene] == nil {
			rewards[scene] = &revisitReward{}
		}
		reward := rewards[scene]
		failed := false
		switch e.EventName {
		case revisitQuery:
			reward.queries++
			failed = outcome(e) == "failure"
			if failed {
				reward.queryFailures++
			}
		case revisitEligible:
			reward.eligible.add(user)
		case revisitGranted:
			reward.granted.add(user)
			if amount, ok := number(e, "reward_amount"); ok {
				reward.amount += amount
			}
		case revisitDuplicate:
			reward.duplicates++
		case revisitGrantFailed:
			reward.grantFailures++
			failed = true
		case revisitReportInvoked:
			reward.reportCalls++
		case revisitReportFailed:
			reward.reportFailures++
			failed = true
		}

		id := str(e, "revisit_trace_id")
		if id != "" && scene != "unknown" && is(e, revisitEligible, revisitGranted, revisitDuplicate) {
			key := revisitAttempt{user, scene, id}
			state := attempts[key]
			state.eligible = state.eligible || e.EventName == revisitEligible
			state.granted = state.granted || e.EventName == revisitGranted
			state.duplicate = state.duplicate || e.EventName == revisitDuplicate
			attempts[key] = state
		}
		if failed {
			key := failure{dim(e, "stage"), dim(e, "error_code"), scene, e.GameVersion}
			if failures[key] == nil {
				failures[key] = &revisitCount{}
			}
			failures[key].add(user)
			if len(trace.Rows) < 30 {
				trace.row(e.Timestamp.In(d.Zone).Format(time.RFC3339), e.GameID, e.AnonymousID, e.SessionID,
					e.EventName, key.stage, key.code, scene, e.GameVersion, id, e.Platform)
			}
		}
	}
	for key, state := range attempts {
		reward := rewards[key.scene]
		alreadyGranted := state.duplicate && !state.granted
		if alreadyGranted {
			reward.alreadyGranted++
		}
		if state.eligible {
			reward.eligibleAttempts++
			switch {
			case state.granted:
				reward.confirmedAttempts++
			case alreadyGranted:
				reward.eligibleAlreadyGranted++
			}
		}
	}

	entries := table("revisit_channels", "复访渠道统计", "进入来源", "原始场景", "进入次数", "独立安装数")
	for key, count := range channels {
		entries.row(key.source, key.scene, count.events, len(count.users))
	}
	orderRevisitRows(&entries, 2)
	trend := table("revisit_daily", "每日复访趋势", "日期", "进入来源", "原始场景", "进入次数", "独立安装数")
	for key, count := range daily {
		trend.row(key.day, key.source, key.scene, count.events, len(count.users))
	}
	orderRevisitRows(&trend, 3)
	business := table("revisit_rewards", "奖励业务统计", "奖励场景", "查询次数", "查询失败次数", "获得资格次数", "获得资格安装数",
		"观测到首次发奖次数", "观测到首次发奖安装数", "已发奖重复请求次数", "发奖失败次数", "上报调用次数", "上报异常次数", "观测到的首次发奖金额",
		"有资格尝试数", "有资格且确认首次发奖尝试数", "已领取尝试数", "有资格但已领取尝试数", "资格到首次发奖确认率")
	for _, scene := range sortedKeys(rewards) {
		r := rewards[scene]
		business.row(scene, r.queries, r.queryFailures, r.eligible.events, len(r.eligible.users), r.granted.events, len(r.granted.users),
			r.duplicates, r.grantFailures, r.reportCalls, r.reportFailures, r.amount, r.eligibleAttempts, r.confirmedAttempts,
			r.alreadyGranted, r.eligibleAlreadyGranted, ratio(r.confirmedAttempts, r.eligibleAttempts-r.eligibleAlreadyGranted))
	}
	diagnosis := table("revisit_exceptions", "复访异常诊断", "阶段", "错误码", "奖励场景", "版本", "异常次数", "受影响安装数")
	for key, count := range failures {
		diagnosis.row(key.stage, key.code, key.scene, key.version, count.events, len(count.users))
	}
	orderRevisitRows(&diagnosis, 4)
	return Section{"revisit", "复访分析", []Table{entries, trend, business, diagnosis, trace}}
}
