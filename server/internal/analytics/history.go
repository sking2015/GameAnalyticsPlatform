package analytics

import (
	"cmp"
	"time"

	"gameanalytics/internal/model"
	"go.mongodb.org/mongo-driver/v2/bson"
)

type User struct {
	Game     string `bson:"game_id"`
	Platform string `bson:"platform"`
	ID       string `bson:"anonymous_id"`
}

// The first three fields are in sort order for MongoDB's document $min.
type Snapshot struct {
	Timestamp time.Time `bson:"timestamp"`
	Sequence  int64     `bson:"sequence"`
	EventID   string    `bson:"event_id"`
	Session   string    `bson:"session_id"`
	Version   string    `bson:"game_version"`
	Mode      string    `bson:"online_mode"`
	Entry     string    `bson:"launch_source"`
}

func SnapshotOf(e model.Event) Snapshot {
	return Snapshot{e.Timestamp, e.Sequence, e.EventID, e.SessionID, e.GameVersion,
		historyText(e, "online_mode"), historyText(e, "launch_source")}
}

func historyText(e model.Event, field string) string {
	value := str(e, field)
	if len(value) > 128 {
		return ""
	}
	return value
}

func (s Snapshot) Before(other Snapshot) bool {
	if n := s.Timestamp.Compare(other.Timestamp); n != 0 {
		return n < 0
	}
	if n := cmp.Compare(s.Sequence, other.Sequence); n != 0 {
		return n < 0
	}
	return s.EventID < other.EventID
}

func (s Snapshot) event(user User, name string) model.Event {
	return model.Event{
		GameID: user.Game, Platform: user.Platform, AnonymousID: user.ID, EventName: name,
		Timestamp: s.Timestamp, Sequence: s.Sequence, EventID: s.EventID, SessionID: s.Session,
		GameVersion: s.Version, Properties: bson.M{"online_mode": s.Mode, "launch_source": s.Entry},
	}
}

type UserHistory struct {
	User          `bson:",inline"`
	FirstObserved time.Time `bson:"first_observed_at"`
	FirstReady    time.Time `bson:"first_ready_at"`
	Boot          *Snapshot `bson:"first_boot"`
	Active        *Snapshot `bson:"first_active"`
}

// Several sessions on the same day are deduplicated at query time. Keeping the
// session key lets first-session entry and offline facts survive raw expiry.
type DailyActivity struct {
	User           `bson:",inline"`
	Day            string    `bson:"day"`
	Session        string    `bson:"session_id"`
	ActiveVersions []string  `bson:"active_versions"`
	FirstActivity  time.Time `bson:"first_activity_at"`
	HighestLevel   int64     `bson:"highest_level"`
	Entry          *Snapshot `bson:"first_entry"`
	Offline        *Snapshot `bson:"first_offline"`
}

func Identity(e model.Event) User { return User{e.GameID, e.Platform, e.AnonymousID} }
func IsActive(e model.Event) bool { return active(e) }
func CompletedLevel(e model.Event) int64 {
	if e.EventName == "level_complete" {
		return level(e)
	}
	return 0
}

func Candidates(q Query, events []model.Event, days []DailyActivity) []User {
	seen := map[User]bool{}
	for _, e := range events {
		if q.matches(e) && (active(e) || is(e, "app_boot")) {
			seen[Identity(e)] = true
		}
	}
	for _, d := range days {
		if q.activeDay(d) {
			seen[d.User] = true
		}
	}
	users := make([]User, 0, len(seen))
	for user := range seen {
		users = append(users, user)
	}
	return users
}

func (q Query) activeDay(d DailyActivity) bool {
	return d.Day >= q.From.Format(time.DateOnly) && d.Day < q.To.Format(time.DateOnly) &&
		!d.FirstActivity.After(q.Now) && (q.Platform == "" || q.Platform == d.Platform) &&
		matchesVersion(d.ActiveVersions, q.Version)
}

func matchesVersion(versions []string, version string) bool {
	for _, v := range versions {
		if version == "" || version == v {
			return true
		}
	}
	return false
}
