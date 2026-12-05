package analytics

import (
	"cmp"
	"slices"
	"strings"
	"time"

	"gameanalytics/internal/model"
	"go.mongodb.org/mongo-driver/v2/bson"
)

const LegacyFingerprint = "legacy"

func isException(e model.Event) bool {
	switch e.EventName {
	case "runtime_error", "network_error", "startup_error", "ad_show_fail", "ad_preload_fail":
		return true
	case "login_result", "startup_stage_end", "shortcut_result", "sidebar_reward_claim":
		return outcome(e) == "failure"
	}
	return false
}

type ExceptionKey struct {
	Game        string `json:"game_id"`
	Version     string `json:"game_version"`
	Platform    string `json:"platform"`
	Kind        string `json:"event_name"`
	Code        string `json:"error_code"`
	Stage       string `json:"stage"`
	Fingerprint string `json:"error_fingerprint"`
}

type ExceptionQuery struct {
	ExceptionKey
	Filters    ExceptionFilters
	Sort       string
	Page, Size int
}

type ExceptionFilters struct {
	Kinds, Codes, Stages, Fingerprints []string
}

type ExceptionGroup struct {
	ExceptionKey
	Message string    `json:"sanitized_message,omitempty"`
	Name    string    `json:"error_name,omitempty"`
	Bundle  string    `json:"bundle_name,omitempty"`
	Path    string    `json:"asset_path,omitempty"`
	Events  int       `json:"event_count"`
	Users   int       `json:"affected_users"`
	First   time.Time `json:"first_seen"`
	Last    time.Time `json:"last_seen"`
}

type ExceptionPage struct {
	Items   []ExceptionGroup `json:"items"`
	Events  int              `json:"event_count"`
	Users   int              `json:"affected_users"`
	Total   int              `json:"total_groups"`
	Page    int              `json:"page"`
	Size    int              `json:"page_size"`
	HasMore bool             `json:"has_more"`
}

type ExceptionDimension struct {
	Value  string `json:"value"`
	Events int    `json:"event_count"`
	Users  int    `json:"affected_users"`
}

type ExceptionDistribution struct {
	Items     []ExceptionDimension `json:"items"`
	Truncated bool                 `json:"truncated"`
}

type ExceptionDetails struct {
	Group   ExceptionGroup        `json:"group"`
	Devices ExceptionDistribution `json:"devices"`
	Scenes  ExceptionDistribution `json:"scenes"`
	Samples []model.Event         `json:"samples"`
	Page    int                   `json:"page"`
	Size    int                   `json:"page_size"`
	HasMore bool                  `json:"has_more"`
}

type countedException struct {
	group ExceptionGroup
	users map[User]bool
}

func exceptionKey(e model.Event) ExceptionKey {
	fingerprint := str(e, "error_fingerprint")
	if e.EventName != "runtime_error" || !model.ValidFingerprint(fingerprint) {
		fingerprint = LegacyFingerprint
	}
	return ExceptionKey{e.GameID, e.GameVersion, e.Platform, e.EventName, dim(e, "error_code"), dim(e, "stage"), fingerprint}
}

func (k ExceptionKey) matches(e ExceptionKey) bool {
	return (k.Game == "" || k.Game == e.Game) && (k.Version == "" || k.Version == e.Version) &&
		(k.Platform == "" || k.Platform == e.Platform) && (k.Kind == "" || k.Kind == e.Kind) &&
		(k.Code == "" || k.Code == e.Code) && (k.Stage == "" || k.Stage == e.Stage) &&
		(k.Fingerprint == "" || k.Fingerprint == e.Fingerprint)
}

func (f ExceptionFilters) matches(k ExceptionKey) bool {
	includes := func(values []string, value string) bool {
		return len(values) == 0 || slices.Contains(values, value)
	}
	return includes(f.Kinds, k.Kind) && includes(f.Codes, k.Code) &&
		includes(f.Stages, k.Stage) && includes(f.Fingerprints, k.Fingerprint)
}

func ExceptionOptions(events []model.Event, filters ExceptionFilters, field, search string, limit int) []string {
	seen := map[string]bool{}
	options := []string{}
	search = strings.ToLower(search)
	for _, e := range events {
		if !isException(e) {
			continue
		}
		k := exceptionKey(e)
		if !filters.matches(k) {
			continue
		}
		var value string
		switch field {
		case "event_name":
			value = k.Kind
		case "error_code":
			value = k.Code
		case "stage":
			value = k.Stage
		case "error_fingerprint":
			value = k.Fingerprint
		}
		if value != "" && !seen[value] && strings.Contains(strings.ToLower(value), search) {
			seen[value] = true
			options = append(options, value)
		}
	}
	slices.Sort(options)
	return options[:min(limit, len(options))]
}

func exceptionNewest(a, b model.Event) int {
	if n := compare(b, a); n != 0 {
		return n
	}
	return cmp.Compare(b.ID.Hex(), a.ID.Hex())
}

func (g *countedException) add(e model.Event) {
	if g.group.Events == 0 {
		g.group.Last = e.Timestamp
		if g.group.Fingerprint != LegacyFingerprint {
			model.CleanRuntimeDiagnostics(e.Properties)
			g.group.Message = str(e, "sanitized_message")
			g.group.Name = str(e, "error_name")
			g.group.Bundle = str(e, "bundle_name")
			g.group.Path = str(e, "asset_path")
		}
	}
	g.group.First = e.Timestamp
	g.group.Events++
	g.users[userOf(e)] = true
}

func ExceptionGroups(events []model.Event, q ExceptionQuery) ExceptionPage {
	slices.SortFunc(events, exceptionNewest)
	groups := map[ExceptionKey]*countedException{}
	users := map[User]bool{}
	p := ExceptionPage{Items: []ExceptionGroup{}, Page: q.Page, Size: q.Size}
	for _, event := range events {
		k := exceptionKey(event)
		if !isException(event) || !q.ExceptionKey.matches(k) || !q.Filters.matches(k) {
			continue
		}
		group := groups[k]
		if group == nil {
			group = &countedException{group: ExceptionGroup{ExceptionKey: k}, users: map[User]bool{}}
			groups[k] = group
		}
		group.add(event)
		p.Events++
		users[userOf(event)] = true
	}
	ranked := make([]ExceptionGroup, 0, len(groups))
	for _, g := range groups {
		g.group.Users = len(g.users)
		ranked = append(ranked, g.group)
	}
	slices.SortFunc(ranked, func(a, b ExceptionGroup) int {
		if q.Sort == "users" && a.Users != b.Users {
			return cmp.Compare(b.Users, a.Users)
		}
		if a.Events != b.Events {
			return cmp.Compare(b.Events, a.Events)
		}
		if n := b.Last.Compare(a.Last); n != 0 {
			return n
		}
		return slices.Compare(
			[]string{a.Game, a.Version, a.Platform, a.Kind, a.Code, a.Stage, a.Fingerprint},
			[]string{b.Game, b.Version, b.Platform, b.Kind, b.Code, b.Stage, b.Fingerprint},
		)
	})
	p.Total, p.Users = len(ranked), len(users)
	start, end := exceptionPageBounds(len(ranked), q)
	p.Items = append(p.Items, ranked[start:end]...)
	p.HasMore = end < len(ranked)
	return p
}

func exceptionPageBounds(total int, q ExceptionQuery) (int, int) {
	start := min(total, (q.Page-1)*q.Size)
	return start, min(total, start+q.Size)
}

// ExceptionDetail selects a bounded page of stored event IDs using the same keys and
// exception criteria as the groups. The repository fetches the full properties only for these IDs.
func ExceptionDetail(events []model.Event, q ExceptionQuery) (ExceptionDetails, []bson.ObjectID) {
	var matching []model.Event
	for _, e := range events {
		if isException(e) && exceptionKey(e) == q.ExceptionKey {
			matching = append(matching, e)
		}
	}
	result := ExceptionDetails{Page: q.Page, Size: q.Size, Samples: []model.Event{}}
	if len(matching) == 0 {
		return result, nil
	}
	slices.SortFunc(matching, exceptionNewest)
	group := countedException{group: ExceptionGroup{ExceptionKey: q.ExceptionKey}, users: map[User]bool{}}
	for _, e := range matching {
		group.add(e)
	}
	group.group.Users = len(group.users)
	result.Group = group.group
	result.Devices = exceptionDistribution(matching, "device_model")
	result.Scenes = exceptionDistribution(matching, "scene")
	start, end := exceptionPageBounds(len(matching), q)
	ids := make([]bson.ObjectID, 0, end-start)
	for _, e := range matching[start:end] {
		ids = append(ids, e.ID)
	}
	result.HasMore = end < len(matching)
	return result, ids
}

func exceptionDistribution(events []model.Event, field string) ExceptionDistribution {
	counts := map[string]*exceptionCount{}
	for _, e := range events {
		value := dim(e, field)
		if field == "scene" && e.EventName == "runtime_error" && e.Properties["scene"] != nil {
			props := bson.M{"scene": value}
			model.CleanRuntimeDiagnostics(props)
			value, _ = props["scene"].(string)
			if value == "" {
				value = "unknown"
			}
		}
		item := counts[value]
		if item == nil {
			item = &exceptionCount{users: map[User]bool{}}
			counts[value] = item
		}
		item.events++
		item.users[userOf(e)] = true
	}
	ranked := make([]ExceptionDimension, 0, len(counts))
	for key, count := range counts {
		ranked = append(ranked, ExceptionDimension{key, count.events, len(count.users)})
	}
	slices.SortFunc(ranked, func(a, b ExceptionDimension) int {
		if a.Events != b.Events {
			return cmp.Compare(b.Events, a.Events)
		}
		return cmp.Compare(a.Value, b.Value)
	})
	return ExceptionDistribution{Items: ranked[:min(len(ranked), 10)], Truncated: len(ranked) > 10}
}
