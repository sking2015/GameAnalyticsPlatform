package analytics

import "gameanalytics/internal/model"

type opportunity struct {
	start   model.Event
	clicked bool
}

type ad struct {
	request, show, terminal      model.Event
	placement                    string
	hit, expected, invalidReward bool
	rewards                      int
}

type preload struct{ start, end model.Event }

type adStats struct {
	opportunities, clicks, requests, shown, complete, hits, preloads, loaded int
	rewardMissing, rewardDuplicate, rewardUnexpected                         int
}

func (d data) ads() Section {
	overall := &adStats{}
	placements := map[string]*adStats{}
	get := func(place string) []*adStats {
		if placements[place] == nil {
			placements[place] = &adStats{}
		}
		return []*adStats{overall, placements[place]}
	}
	eligible, reached := map[User]bool{}, map[User]bool{}
	var hitWait, missWait []int64
	for _, events := range d.sessions {
		opps := map[string]*opportunity{}
		ads := map[string]*ad{}
		loads := map[string]*preload{}
		for _, e := range events {
			if d.activeCount == nil && d.matches(e) && active(e) {
				eligible[userOf(e)] = true
			}
			switch e.EventName {
			case "ad_opportunity":
				if id := str(e, "opportunity_id"); id != "" && opps[id] == nil {
					opps[id] = &opportunity{start: e}
				}
			case "ad_button_click":
				if o := opps[str(e, "opportunity_id")]; o != nil {
					o.clicked = true
				}
			case "ad_preload_start":
				if id := str(e, "preload_id"); id != "" && loads[id] == nil {
					loads[id] = &preload{start: e}
				}
			case "ad_preload_success", "ad_preload_fail":
				if p := loads[str(e, "preload_id")]; p != nil && p.end.EventName == "" {
					p.end = e
				}
			case "ad_show_request":
				id := str(e, "ad_trace_id")
				if id == "" || ads[id] != nil {
					continue
				}
				place := dim(e, "placement")
				if o := opps[str(e, "opportunity_id")]; o != nil {
					place = dim(o.start, "placement")
				}
				p := loads[str(e, "preload_id")]
				expected, _ := e.Properties["reward_expected"].(bool)
				ads[id] = &ad{request: e, placement: place, hit: p != nil && is(p.end, "ad_preload_success"), expected: expected}
			case "ad_show_success", "ad_show_fail":
				if a := ads[str(e, "ad_trace_id")]; a != nil && a.show.EventName == "" {
					a.show = e
				}
			case "ad_complete", "ad_skip":
				if a := ads[str(e, "ad_trace_id")]; a != nil && is(a.show, "ad_show_success") && a.terminal.EventName == "" {
					a.terminal = e
				}
			case "ad_reward_granted":
				if a := ads[str(e, "ad_trace_id")]; a != nil {
					a.rewards++
					if !is(a.terminal, "ad_complete") {
						a.invalidReward = true
					}
				} else if d.matches(e) {
					for _, s := range get(dim(e, "placement")) {
						s.rewardUnexpected++
					}
				}
			}
		}
		for _, o := range opps {
			if !d.matches(o.start) {
				continue
			}
			reached[userOf(o.start)] = true
			for _, s := range get(dim(o.start, "placement")) {
				s.opportunities++
				if o.clicked {
					s.clicks++
				}
			}
		}
		for _, p := range loads {
			if !d.matches(p.start) {
				continue
			}
			for _, s := range get(dim(p.start, "placement")) {
				s.preloads++
				if is(p.end, "ad_preload_success") {
					s.loaded++
				}
			}
		}
		for _, a := range ads {
			if !d.matches(a.request) {
				continue
			}
			if is(a.show, "ad_show_success") {
				if a.hit {
					hitWait = append(hitWait, duration(a.request, a.show))
				} else {
					missWait = append(missWait, duration(a.request, a.show))
				}
			}
			for _, s := range get(a.placement) {
				s.requests++
				if is(a.show, "ad_show_success") {
					s.shown++
					if a.hit {
						s.hits++
					}
				}
				if is(a.terminal, "ad_complete") {
					s.complete++
					if a.expected && a.rewards == 0 && !d.Now.Before(a.terminal.Timestamp.Add(d.StartupWindow)) {
						s.rewardMissing++
					}
				}
				if a.rewards > 1 {
					s.rewardDuplicate++
				}
				if a.invalidReward {
					s.rewardUnexpected++
				}
			}
		}
	}
	firstLevels := map[string]int{}
	newUsers, firstReached := 0, 0
	var firstWait []int64
	for _, e := range d.firstActive {
		if !d.matches(e) {
			continue
		}
		newUsers++
		events := d.sessions[sessionOf(e)]
		ready := next(events, 0, func(e model.Event) bool { return is(e, "game_ready") })
		if ready < 0 {
			continue
		}
		i := next(events, ready+1, func(e model.Event) bool { return is(e, "ad_opportunity") && str(e, "opportunity_id") != "" })
		if i < 0 {
			continue
		}
		firstReached++
		adLevel := "unknown"
		if value := level(events[i]); value > 0 {
			adLevel = progressLabel(value)
		}
		firstLevels[adLevel]++
		firstWait = append(firstWait, events[i].Timestamp.Sub(events[ready].Timestamp).Milliseconds())
	}
	s := overall
	eligibleCount := len(eligible)
	if d.activeCount != nil {
		eligibleCount = *d.activeCount
	}
	main := table("ads_totals", "广告汇总（展示为 SDK 调用结果）", "指标", "值")
	main.row("广告触达率", ratio(len(reached), eligibleCount))
	main.row("新用户首次广告触达率", ratio(firstReached, newUsers))
	main.row("广告机会点击率", ratio(s.clicks, s.opportunities))
	main.row("SDK 展示调用成功率", ratio(s.shown, s.requests))
	main.row("完整观看率", ratio(s.complete, s.shown))
	main.row("人均 SDK 展示调用成功次数", average(float64(s.shown), eligibleCount))
	main.row("预加载成功率", ratio(s.loaded, s.preloads))
	main.row("预加载命中率", ratio(s.hits, s.shown))
	t := table("ad_placements", "广告场景转化", "场景", "广告机会", "机会点击率", "展示请求", "SDK 展示调用成功率", "完整观看率", "预加载成功率", "预加载命中率")
	rewards := table("ad_rewards", "广告奖励异常", "场景", "预计发奖但缺失", "重复发奖", "无完整观看关联的发奖")
	rewards.row("全部", s.rewardMissing, s.rewardDuplicate, s.rewardUnexpected)
	for _, p := range sortedKeys(placements) {
		s := placements[p]
		t.row(p, s.opportunities, ratio(s.clicks, s.opportunities), s.requests, ratio(s.shown, s.requests),
			ratio(s.complete, s.shown), ratio(s.loaded, s.preloads), ratio(s.hits, s.shown))
		rewards.row(p, s.rewardMissing, s.rewardDuplicate, s.rewardUnexpected)
	}
	waits := table("ad_waits", "广告耗时", "样本类型", "样本数", "平均毫秒", "P50 毫秒", "P90 毫秒", "P95 毫秒")
	waits.row(append([]any{"距进入游戏的首次触达"}, durations(firstWait)...)...)
	waits.row(append([]any{"SDK 展示等待（全部）"}, durations(append(append([]int64{}, hitWait...), missWait...))...)...)
	waits.row(append([]any{"SDK 展示等待（预加载命中）"}, durations(hitWait)...)...)
	waits.row(append([]any{"SDK 展示等待（未关联到成功预加载）"}, durations(missWait)...)...)
	first := table("first_ad_levels", "首次广告机会关卡", "关卡", "用户数")
	for _, l := range sortedKeys(firstLevels) {
		first.row(l, firstLevels[l])
	}
	return Section{"ads", "广告分析", []Table{main, first, waits, t, rewards}}
}
