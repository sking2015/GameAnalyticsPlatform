package analytics

import (
	"cmp"
	"slices"
	"sort"
	"time"

	"gameanalytics/internal/model"
)

type levelAttempt struct {
	start, end     model.Event
	checkpoints    map[levelCheckpoint]bool
	lastCheckpoint levelCheckpoint
}

type levelCheckpoint struct {
	game            string
	level, progress int64
	name            string
}

type checkpointStats struct {
	users    map[User]bool
	attempts int
}

func orderedCheckpoints[T any](stats map[levelCheckpoint]T) []levelCheckpoint {
	keys := make([]levelCheckpoint, 0, len(stats))
	for key := range stats {
		keys = append(keys, key)
	}
	slices.SortFunc(keys, func(a, b levelCheckpoint) int {
		return cmp.Or(cmp.Compare(a.game, b.game), cmp.Compare(a.level, b.level), cmp.Compare(a.progress, b.progress),
			cmp.Compare(checkpointOrder(a.name), checkpointOrder(b.name)), cmp.Compare(a.name, b.name))
	})
	return keys
}

func checkpointOrder(name string) int {
	if name == "wave_start" {
		return 0
	}
	return 1
}

type playerLevel struct {
	tries, failed, completed int
	last                     model.Event
}

type levelStats struct {
	users, tries, failed, retries, completed, inactive, observed, pending int
	completedAttempts                                                     int
	timings                                                               []int64
}

func (d data) levels() Section {
	levels := map[int64]*levelStats{}
	players := map[User]map[int64]*playerLevel{}
	reached := map[levelCheckpoint]*checkpointStats{}
	unresolved := map[levelCheckpoint]int{}
	for key, events := range d.sessions {
		attempts := map[string]*levelAttempt{}
		for _, e := range events {
			id, l := str(e, "attempt_id"), level(e)
			if id == "" || l < 1 {
				continue
			}
			switch e.EventName {
			case "level_start":
				if attempts[id] == nil {
					attempts[id] = &levelAttempt{start: e}
				}
			case "level_progress", "level_event":
				a := attempts[id]
				name := str(e, "checkpoint")
				if a == nil || a.end.EventName != "" || level(a.start) != l || name == "" {
					continue
				}
				progress, valid := number(e, "progress")
				node := levelCheckpoint{e.GameID, l, 0, name}
				switch {
				case is(e, "level_progress") && valid && progress > 0:
					node.progress = progress
					a.lastCheckpoint = node
				case is(e, "level_event") && name == "battle_start":
				default:
					continue
				}
				if a.checkpoints == nil {
					a.checkpoints = map[levelCheckpoint]bool{}
				}
				a.checkpoints[node] = true
			case "level_complete", "level_fail":
				a := attempts[id]
				if a != nil && a.end.EventName == "" && level(a.start) == l {
					a.end = e
				}
			}
		}
		for _, a := range attempts {
			if !d.matches(a.start) {
				continue
			}
			l := level(a.start)
			if levels[l] == nil {
				levels[l] = &levelStats{}
			}
			if players[key.User] == nil {
				players[key.User] = map[int64]*playerLevel{}
			}
			if players[key.User][l] == nil {
				players[key.User][l] = &playerLevel{}
			}
			p := players[key.User][l]
			p.tries++
			for node := range a.checkpoints {
				stats := reached[node]
				if stats == nil {
					stats = &checkpointStats{users: map[User]bool{}}
					reached[node] = stats
				}
				stats.attempts++
				stats.users[key.User] = true
			}
			if a.end.EventName == "" {
				node := a.lastCheckpoint
				if node.name == "" {
					node = levelCheckpoint{a.start.GameID, l, 0, ""}
				}
				unresolved[node]++
			}
			last := a.start
			if a.end.EventName != "" {
				last = a.end
				if is(a.end, "level_fail") {
					p.failed++
				}
				if is(a.end, "level_complete") {
					p.completed++
					levels[l].timings = append(levels[l].timings, duration(a.start, a.end))
				}
			}
			if compare(last, p.last) > 0 {
				p.last = last
			}
		}
	}
	const observation = 30 * time.Minute
	for key, playerLevels := range players {
		activity := make([]model.Event, 0)
		for _, e := range d.users[key] {
			if active(e) {
				activity = append(activity, e)
			}
		}
		for l, p := range playerLevels {
			s := levels[l]
			s.users++
			s.tries += p.tries
			s.failed += p.failed
			s.retries += p.tries - 1
			s.completedAttempts += p.completed
			if p.completed > 0 {
				s.completed++
			}
			i := sort.Search(len(activity), func(i int) bool { return compare(activity[i], p.last) > 0 })
			deadline := p.last.Timestamp.Add(observation)
			if i < len(activity) && !activity[i].Timestamp.After(deadline) {
				s.observed++
			} else if d.Now.Before(deadline) {
				s.pending++
			} else {
				s.observed++
				s.inactive++
			}
		}
	}
	keys := make([]int64, 0, len(levels))
	for l := range levels {
		keys = append(keys, l)
	}
	slices.Sort(keys)
	t := table("levels", "按关卡汇总", "关卡", "进入用户", "进入次数", "对局失败率", "重试率", "通关用户", "最终通关率",
		"未观察到继续游戏", "待观察", "通关耗时样本", "平均毫秒", "P50 毫秒", "P90 毫秒", "P95 毫秒", "通关次数", "对局失败次数", "未观察到结算次数")
	for _, l := range keys {
		s := levels[l]
		row := append([]any{l, s.users, s.tries, ratio(s.failed, s.tries), ratio(s.retries, s.tries), s.completed,
			ratio(s.completed, s.users), ratio(s.inactive, s.observed), s.pending}, durations(s.timings)...)
		t.row(append(row, s.completedAttempts, s.failed, s.tries-s.completedAttempts-s.failed)...)
	}
	progress := table("level_progress", "关内节点到达", "游戏", "关卡", "进度", "节点", "到达用户", "到达尝试")
	for _, node := range orderedCheckpoints(reached) {
		stats := reached[node]
		var stage any
		if node.progress > 0 {
			stage = node.progress
		}
		progress.row(node.game, node.level, stage, node.name, len(stats.users), stats.attempts)
	}
	last := table("level_unresolved", "未观察到结算的尝试", "游戏", "关卡", "最后记录进度", "节点", "尝试次数")
	for _, node := range orderedCheckpoints(unresolved) {
		if node.name == "" {
			last.row(node.game, node.level, nil, "无进度记录", unresolved[node])
		} else {
			last.row(node.game, node.level, node.progress, node.name, unresolved[node])
		}
	}
	return Section{"levels", "关卡分析", []Table{t, progress, last}}
}

type exceptionCount struct {
	events int
	users  map[User]bool
}

func (d data) anomalies() Section {
	type exception struct{ kind, code, stage string }
	type device struct{ model, version string }
	types := map[exception]*exceptionCount{}
	devices := map[device]*exceptionCount{}
	trace := table("exception_trace", "最近 30 条异常", "事件时间", "游戏", "匿名用户", "会话", "类型", "错误码", "阶段", "设备", "版本", "平台")
	trace.Trace = true
	for i := len(d.events) - 1; i >= 0; i-- {
		e := d.events[i]
		if !d.matches(e) {
			continue
		}
		kind := e.EventName
		switch kind {
		case "runtime_error", "network_error", "startup_error", "ad_show_fail", "ad_preload_fail":
		case "login_result", "startup_stage_end", "shortcut_result", "sidebar_reward_claim":
			if outcome(e) != "failure" {
				continue
			}
		default:
			continue
		}
		k := exception{kind, dim(e, "error_code"), dim(e, "stage")}
		v := device{dim(e, "device_model"), e.GameVersion}
		if types[k] == nil {
			types[k] = &exceptionCount{users: map[User]bool{}}
		}
		if devices[v] == nil {
			devices[v] = &exceptionCount{users: map[User]bool{}}
		}
		for _, s := range []*exceptionCount{types[k], devices[v]} {
			s.events++
			s.users[userOf(e)] = true
		}
		if len(trace.Rows) < 30 {
			trace.row(e.Timestamp.In(d.Zone).Format(time.RFC3339), e.GameID, e.AnonymousID, e.SessionID,
				k.kind, k.code, k.stage, v.model, v.version, e.Platform)
		}
	}
	a := table("exception_types", "异常类型", "类型", "错误码", "阶段", "事件数", "受影响用户")
	for k, s := range types {
		a.row(k.kind, k.code, k.stage, s.events, len(s.users))
	}
	b := table("exception_devices", "异常设备及版本", "设备", "版本", "事件数", "受影响用户")
	for k, s := range devices {
		b.row(k.model, k.version, s.events, len(s.users))
	}
	order := func(columns int) func(a, b []any) int {
		return func(a, b []any) int {
			for i := 0; i < columns; i++ {
				as, bs := a[i].(string), b[i].(string)
				if as < bs {
					return -1
				}
				if as > bs {
					return 1
				}
			}
			return 0
		}
	}
	slices.SortFunc(a.Rows, order(3))
	slices.SortFunc(b.Rows, order(2))
	return Section{"exceptions", "异常分析", []Table{a, b, trace}}
}
