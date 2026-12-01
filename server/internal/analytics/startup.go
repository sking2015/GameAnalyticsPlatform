package analytics

import "gameanalytics/internal/model"

type launchStats struct {
	boots, ready, failed, pending, unresolved, loginResults, loginFailed, offline, subpackage int
	timings                                                                                   []int64
}

type stageStats struct {
	starts, success, failed, pending, unresolved int
	timings                                      []int64
}

func (d data) startup() Section {
	overall := &launchStats{}
	groups := map[string]map[string]*launchStats{}
	stages := map[string]*stageStats{}
	timeColumns := []string{"耗时样本数", "平均毫秒", "P50 毫秒", "P90 毫秒", "P95 毫秒"}
	launchColumns := []string{"可观测启动", "进入游戏", "JS 可观测启动成功率", "明确失败", "进行中", "未观察到完成", "登录失败率", "单机降级率", "分包异常会话"}
	for _, events := range d.sessions {
		bootIndex := next(events, 0, func(e model.Event) bool { return is(e, "app_boot") })
		if bootIndex < 0 || !d.matches(events[bootIndex]) {
			continue
		}
		boot := events[bootIndex]
		end := boot.Timestamp.Add(d.StartupWindow)
		totals := []*launchStats{overall}
		for _, group := range []struct{ name, value string }{
			{"设备", dim(boot, "device_model")}, {"系统", dim(boot, "os")}, {"网络", dim(boot, "network_type")}, {"版本", boot.GameVersion},
		} {
			if groups[group.name] == nil {
				groups[group.name] = map[string]*launchStats{}
			}
			if groups[group.name][group.value] == nil {
				groups[group.name][group.value] = &launchStats{}
			}
			totals = append(totals, groups[group.name][group.value])
		}
		type stageKey struct{ name, id string }
		started := map[stageKey]model.Event{}
		finished := map[stageKey]bool{}
		ready, explicitFailure, subpackage, offline, login := false, false, false, false, ""
		for _, e := range events[bootIndex+1:] {
			if e.Timestamp.After(end) {
				break
			}
			switch e.EventName {
			case "game_ready":
				if !ready {
					ready = true
					for _, stats := range totals {
						stats.timings = append(stats.timings, duration(boot, e))
					}
				}
				offline = offline || str(e, "online_mode") == "offline"
			case "startup_error":
				explicitFailure = true
				subpackage = subpackage || str(e, "stage") == "subpackage_load"
			case "offline_mode_enter":
				offline = true
			case "login_result":
				if login == "" && outcome(e) != "unknown" {
					login = outcome(e)
				}
			case "startup_stage_start", "startup_stage_end":
				name, id := str(e, "stage"), str(e, "stage_trace_id")
				if name == "" || id == "" {
					continue
				}
				key := stageKey{name, id}
				if e.EventName == "startup_stage_start" {
					if _, found := started[key]; !found {
						started[key] = e
					}
				} else {
					if name == "subpackage_load" && outcome(e) == "failure" {
						subpackage = true
					}
					begin, found := started[key]
					result := outcome(e)
					if !found || finished[key] || result == "unknown" {
						continue
					}
					if stages[name] == nil {
						stages[name] = &stageStats{}
					}
					stats := stages[name]
					stats.timings = append(stats.timings, duration(begin, e))
					if result == "success" {
						stats.success++
					} else {
						stats.failed++
					}
					finished[key] = true
				}
			}
		}
		for key := range started {
			if stages[key.name] == nil {
				stages[key.name] = &stageStats{}
			}
			stats := stages[key.name]
			stats.starts++
			if !finished[key] {
				if d.Now.Before(end) {
					stats.pending++
				} else {
					stats.unresolved++
				}
			}
		}
		for _, stats := range totals {
			stats.boots++
			switch {
			case ready:
				stats.ready++
			case explicitFailure:
				stats.failed++
			case d.Now.Before(end):
				stats.pending++
			default:
				stats.unresolved++
			}
			if login != "" {
				stats.loginResults++
			}
			if login == "failure" {
				stats.loginFailed++
			}
			if offline {
				stats.offline++
			}
			if subpackage {
				stats.subpackage++
			}
		}
	}
	row := func(s *launchStats) []any {
		cells := []any{s.boots, s.ready, ratio(s.ready, s.boots), s.failed, s.pending, s.unresolved,
			ratio(s.loginFailed, s.loginResults), ratio(s.offline, s.boots), s.subpackage}
		return append(cells, durations(s.timings)...)
	}
	main := table("launch", "启动汇总（仅客户端可观测）", append(launchColumns, timeColumns...)...)
	main.row(row(overall)...)
	by := table("launch_groups", "启动分组", append(append([]string{"维度", "分组"}, launchColumns...), timeColumns...)...)
	for _, name := range sortedKeys(groups) {
		for _, value := range sortedKeys(groups[name]) {
			by.row(append([]any{name, value}, row(groups[name][value])...)...)
		}
	}
	steps := table("stages", "启动阶段", append([]string{"阶段", "开始次数", "成功", "明确失败", "进行中", "未观察到完成"}, timeColumns...)...)
	for _, name := range sortedKeys(stages) {
		s := stages[name]
		steps.row(append([]any{name, s.starts, s.success, s.failed, s.pending, s.unresolved}, durations(s.timings)...)...)
	}
	return Section{"startup", "启动分析", []Table{main, by, steps}}
}

func (d data) funnel() Section {
	f := table("funnel", "新用户首次启动会话", "步骤", "到达用户", "相对上一步", "相对启动")
	labels := []string{"启动游戏", "成功进入游戏", "进入首页或新手教程", "开始第一关", "完成第一关",
		"到达首次广告触发点", "点击广告", "SDK 广告展示调用成功", "完整观看广告"}
	counts := make([]int, len(labels))
	for key, boot := range d.firstBoot {
		first, activeBefore := d.firstActive[key]
		if !d.matches(boot) || (activeBefore && compare(first, boot) < 0) {
			continue
		}
		counts[0]++
		events := d.sessions[sessionOf(boot)]
		i := next(events, 0, func(e model.Event) bool {
			return compare(e, boot) > 0 && is(e, "game_ready") && !e.Timestamp.After(boot.Timestamp.Add(d.StartupWindow))
		})
		if i < 0 {
			continue
		}
		counts[1]++
		i = next(events, i+1, func(e model.Event) bool { return is(e, "home_enter", "tutorial_start", "tutorial_complete") })
		if i < 0 {
			continue
		}
		counts[2]++
		i = next(events, i+1, func(e model.Event) bool { return is(e, "level_start") && level(e) == 1 })
		if i < 0 {
			continue
		}
		counts[3]++
		startID := str(events[i], "attempt_id")
		// A completion can belong to a later retry of level one.
		if startID == "" {
			continue
		}
		attempts := map[string]bool{startID: true}
		i = next(events, i+1, func(e model.Event) bool {
			id := str(e, "attempt_id")
			if level(e) == 1 && id != "" && is(e, "level_start") {
				attempts[id] = true
			}
			return level(e) == 1 && attempts[id] && is(e, "level_complete")
		})
		if i < 0 {
			continue
		}
		counts[4]++
		i = next(events, i+1, func(e model.Event) bool { return is(e, "ad_opportunity") && str(e, "opportunity_id") != "" })
		if i < 0 {
			continue
		}
		counts[5]++
		id := str(events[i], "opportunity_id")
		i = next(events, i+1, func(e model.Event) bool { return is(e, "ad_button_click") && str(e, "opportunity_id") == id })
		if i < 0 {
			continue
		}
		counts[6]++
		requests := map[string]bool{}
		i = next(events, i+1, func(e model.Event) bool {
			trace := str(e, "ad_trace_id")
			if is(e, "ad_show_request") && str(e, "opportunity_id") == id && trace != "" {
				requests[trace] = true
			}
			return is(e, "ad_show_success") && requests[trace]
		})
		if i < 0 {
			continue
		}
		counts[7]++
		trace := str(events[i], "ad_trace_id")
		i = next(events, i+1, func(e model.Event) bool { return is(e, "ad_complete", "ad_skip") && str(e, "ad_trace_id") == trace })
		if i >= 0 && is(events[i], "ad_complete") {
			counts[8]++
		}
	}
	for i, label := range labels {
		previous := counts[0]
		if i > 0 {
			previous = counts[i-1]
		}
		f.row(label, counts[i], ratio(counts[i], previous), ratio(counts[i], counts[0]))
	}
	return Section{"funnel", "新用户转化漏斗", []Table{f}}
}
