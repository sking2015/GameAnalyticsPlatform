package analytics

type retentionCount struct {
	users    int
	returned [3]int
}

func (d data) retention() Section {
	offsets := [3]int{1, 3, 7}
	groups := map[string]map[string]map[string]*retentionCount{}
	add := func(day, dimension, value string) *retentionCount {
		if groups[day] == nil {
			groups[day] = map[string]map[string]*retentionCount{}
		}
		if groups[day][dimension] == nil {
			groups[day][dimension] = map[string]*retentionCount{}
		}
		if groups[day][dimension][value] == nil {
			groups[day][dimension][value] = &retentionCount{}
		}
		return groups[day][dimension][value]
	}
	for day := d.From; day.Before(d.To); day = day.AddDate(0, 0, 1) {
		add(day.Format("2006-01-02"), "全部", "全部")
	}
	for u, e := range d.firstActive {
		if !d.matches(e) {
			continue
		}
		day := d.day(e.Timestamp)
		label := day.Format("2006-01-02")
		var highest int64
		var returned [3]bool
		for _, activity := range d.days[u] {
			if activity.Day == label {
				highest = max(highest, activity.HighestLevel)
			}
			if len(activity.ActiveVersions) == 0 {
				continue
			}
			for i, n := range offsets {
				if activity.Day == day.AddDate(0, 0, n).Format("2006-01-02") {
					returned[i] = true
				}
			}
		}
		for _, s := range []*retentionCount{add(label, "全部", "全部"), add(label, "在线状态", d.mode(e)),
			add(label, "首日最高通关关卡", progressLabel(highest)), add(label, "首次版本", e.GameVersion), add(label, "启动入口", d.entry(e))} {
			s.users++
			for i, back := range returned {
				if back {
					s.returned[i]++
				}
			}
		}
	}
	t := table("retention", "安装级自然日留存", "新增日期", "分组维度", "分组", "新增用户", "D1", "D3", "D7")
	for day := d.From; day.Before(d.To); day = day.AddDate(0, 0, 1) {
		label := day.Format("2006-01-02")
		for _, dim := range []string{"全部", "在线状态", "首日最高通关关卡", "首次版本", "启动入口"} {
			values := groups[label][dim]
			for _, value := range sortedKeys(values) {
				s := values[value]
				row := []any{label, dim, value, s.users}
				for i, n := range offsets {
					if d.Now.Before(day.AddDate(0, 0, n+1)) {
						row = append(row, nil)
					} else {
						row = append(row, ratio(s.returned[i], s.users))
					}
				}
				t.row(row...)
			}
		}
	}
	entry := table("entry_events", "快捷入口和侧边栏互动", "事件", "事件次数", "用户数")
	counts := map[string]int{}
	users := map[string]map[User]bool{}
	entryEvents := []string{"shortcut_offer", "shortcut_click", "shortcut_result", "sidebar_offer", "sidebar_click", "sidebar_reward_claim"}
	for _, e := range d.events {
		if !d.matches(e) || !is(e, entryEvents...) {
			continue
		}
		counts[e.EventName]++
		if users[e.EventName] == nil {
			users[e.EventName] = map[User]bool{}
		}
		users[e.EventName][userOf(e)] = true
	}
	for _, name := range entryEvents {
		entry.row(name, counts[name], len(users[name]))
	}
	return Section{"retention", "用户留存", []Table{t, entry}}
}
