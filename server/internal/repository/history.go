package repository

import (
	"context"
	"errors"
	"fmt"
	"time"

	"gameanalytics/internal/analytics"
	"gameanalytics/internal/model"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"
)

const (
	usersCollection = "users"
	dailyCollection = "user_daily_activity"
	pendingField    = "history_pending"
)

func identityKey(u analytics.User) bson.D {
	return bson.D{{Key: "game_id", Value: u.Game}, {Key: "platform", Value: u.Platform}, {Key: "anonymous_id", Value: u.ID}}
}

func (s *Store) initializeHistory(ctx context.Context) error {
	users := s.db.Collection(usersCollection)
	const settingsID = "_analytics_settings"
	_, err := users.UpdateOne(ctx, bson.M{"_id": settingsID},
		bson.M{"$setOnInsert": bson.M{"time_zone": s.zone.String()}}, options.UpdateOne().SetUpsert(true))
	if err != nil && !mongo.IsDuplicateKeyError(err) {
		return err
	}
	var settings struct {
		Zone string `bson:"time_zone"`
	}
	if err := users.FindOne(ctx, bson.M{"_id": settingsID}).Decode(&settings); err != nil {
		return err
	}
	if settings.Zone != s.zone.String() {
		return fmt.Errorf("history time zone is %s, configured time zone is %s; use the recorded zone or a separate database", settings.Zone, s.zone)
	}
	if _, err := s.db.Collection(dailyCollection).Indexes().CreateOne(ctx, mongo.IndexModel{
		Keys: fields("game_id", "day", "platform"), Options: options.Index().SetName("game_day_platform"),
	}); err != nil {
		return err
	}
	if err := s.initializeReceiptTTL(ctx); err != nil {
		return err
	}
	return s.ReconcileHistory(ctx)
}

func (s *Store) initializeReceiptTTL(ctx context.Context) error {
	indexes := s.events.Indexes()
	cursor, err := indexes.List(ctx)
	if err != nil {
		return err
	}
	var specs []struct {
		Name   string `bson:"name"`
		Filter bson.M `bson:"partialFilterExpression"`
	}
	if err := cursor.All(ctx, &specs); err != nil {
		return err
	}
	var command mongo.CommandError
	for _, index := range specs {
		if index.Name != "receipt_ttl" || index.Filter[pendingField] == false {
			continue
		}
		if err := indexes.DropOne(ctx, index.Name); err != nil && (!errors.As(err, &command) || command.Code != 27) {
			return err
		}
	}
	_, err = indexes.CreateOne(ctx, mongo.IndexModel{
		Keys: fields("received_at"),
		Options: options.Index().SetName("receipt_ttl").SetExpireAfterSeconds(s.ttl).
			SetPartialFilterExpression(bson.M{pendingField: false}),
	})
	if errors.As(err, &command) && command.Code == 85 {
		err = s.db.RunCommand(ctx, bson.D{{Key: "collMod", Value: "events"}, {
			Key: "index", Value: bson.M{"name": "receipt_ttl", "expireAfterSeconds": s.ttl},
		}}).Err()
	}
	return err
}

// ReconcileHistory also migrates older events which have no pending marker.
// Unprojected rows are exempt from TTL until both compact writes are confirmed.
func (s *Store) ReconcileHistory(ctx context.Context) error {
	const batchSize = 400
	pending := bson.M{pendingField: bson.M{"$in": bson.A{nil, true}}}
	for {
		n, err := s.projectPending(ctx, pending, batchSize)
		if err != nil || n < batchSize {
			return err
		}
	}
}

func (s *Store) projectPending(ctx context.Context, filter bson.M, limit int64) (int, error) {
	projection := bson.M{"game_id": 1, "platform": 1, "event_id": 1, "event_name": 1, "anonymous_id": 1, "session_id": 1,
		"timestamp": 1, "sequence": 1, "game_version": 1, "properties.online_mode": 1, "properties.launch_source": 1, "properties.level": 1}
	cursor, err := s.events.Find(ctx, filter, options.Find().SetProjection(projection).SetLimit(limit))
	if err != nil {
		return 0, err
	}
	var events []model.Event
	if err := cursor.All(ctx, &events); err != nil {
		return 0, err
	}
	if len(events) == 0 {
		return 0, nil
	}
	if err := s.recordHistory(ctx, events); err != nil {
		return 0, err
	}
	ids := make([]bson.ObjectID, 0, len(events))
	for _, event := range events {
		ids = append(ids, event.ID)
	}
	_, err = s.events.UpdateMany(ctx, bson.M{"_id": bson.M{"$in": ids}}, bson.M{"$set": bson.M{pendingField: false}})
	return len(events), err
}

type dayKey struct {
	user         analytics.User
	day, session string
}

func firstSnapshot(value *analytics.Snapshot, candidate analytics.Snapshot) *analytics.Snapshot {
	if value == nil || candidate.Before(*value) {
		return &candidate
	}
	return value
}

func (s *Store) recordHistory(ctx context.Context, events []model.Event) error {
	users := map[analytics.User]*analytics.UserHistory{}
	days := map[dayKey]*analytics.DailyActivity{}
	for _, event := range events {
		user := analytics.Identity(event)
		h := users[user]
		if h == nil {
			h = &analytics.UserHistory{User: user, FirstObserved: event.Timestamp}
			users[user] = h
		}
		if event.Timestamp.Before(h.FirstObserved) {
			h.FirstObserved = event.Timestamp
		}
		if event.EventName == "game_ready" && (h.FirstReady.IsZero() || event.Timestamp.Before(h.FirstReady)) {
			h.FirstReady = event.Timestamp
		}
		snapshot := analytics.SnapshotOf(event)
		if event.EventName == "app_boot" {
			h.Boot = firstSnapshot(h.Boot, snapshot)
		}
		active := analytics.IsActive(event)
		if active {
			h.Active = firstSnapshot(h.Active, snapshot)
		}
		offline := event.EventName == "offline_mode_enter"
		if !active && !offline && snapshot.Entry == "" {
			continue
		}
		key := dayKey{user, event.Timestamp.In(s.zone).Format(time.DateOnly), event.SessionID}
		d := days[key]
		if d == nil {
			d = &analytics.DailyActivity{User: user, Day: key.day, Session: key.session}
			days[key] = d
		}
		if active {
			d.ActiveVersions = append(d.ActiveVersions, event.GameVersion)
			if d.FirstActivity.IsZero() || event.Timestamp.Before(d.FirstActivity) {
				d.FirstActivity = event.Timestamp
			}
		}
		if offline {
			d.Offline = firstSnapshot(d.Offline, snapshot)
		}
		if snapshot.Entry != "" {
			d.Entry = firstSnapshot(d.Entry, snapshot)
		}
		d.HighestLevel = max(d.HighestLevel, analytics.CompletedLevel(event))
	}
	userWrites := make([]mongo.WriteModel, 0, len(users))
	for user, h := range users {
		mins := bson.M{"first_observed_at": h.FirstObserved}
		if !h.FirstReady.IsZero() {
			mins["first_ready_at"] = h.FirstReady
		}
		if h.Boot != nil {
			mins["first_boot"] = h.Boot
		}
		if h.Active != nil {
			mins["first_active"] = h.Active
		}
		userWrites = append(userWrites, mongo.NewUpdateOneModel().SetUpsert(true).
			SetFilter(bson.M{"_id": identityKey(user)}).SetUpdate(bson.M{"$min": mins}))
	}
	if err := historyBulkWrite(ctx, s.db.Collection(usersCollection), userWrites); err != nil {
		return err
	}
	dayWrites := make([]mongo.WriteModel, 0, len(days))
	for key, d := range days {
		id := append(identityKey(key.user), bson.E{Key: "day", Value: key.day}, bson.E{Key: "session_id", Value: key.session})
		mins := bson.M{}
		if d.Entry != nil {
			mins["first_entry"] = d.Entry
		}
		if d.Offline != nil {
			mins["first_offline"] = d.Offline
		}
		if !d.FirstActivity.IsZero() {
			mins["first_activity_at"] = d.FirstActivity
		}
		update := bson.M{"$setOnInsert": bson.M{"game_id": d.Game, "platform": d.Platform, "day": d.Day},
			"$max": bson.M{"highest_level": d.HighestLevel}}
		if len(mins) > 0 {
			update["$min"] = mins
		}
		if len(d.ActiveVersions) > 0 {
			update["$addToSet"] = bson.M{"active_versions": bson.M{"$each": d.ActiveVersions}}
		}
		dayWrites = append(dayWrites, mongo.NewUpdateOneModel().SetUpsert(true).
			SetFilter(bson.M{"_id": id}).SetUpdate(update))
	}
	return historyBulkWrite(ctx, s.db.Collection(dailyCollection), dayWrites)
}

func historyBulkWrite(ctx context.Context, target *mongo.Collection, writes []mongo.WriteModel) error {
	if len(writes) == 0 {
		return nil
	}
	_, err := target.BulkWrite(ctx, writes, options.BulkWrite().SetOrdered(false))
	if mongo.IsDuplicateKeyError(err) {
		// A concurrent upsert may have created a row after this write matched.
		// All operators are idempotent, so rerun the same updates.
		_, err = target.BulkWrite(ctx, writes, options.BulkWrite().SetOrdered(false))
	}
	return err
}

func (s *Store) AnalyticsFirsts(ctx context.Context, users []analytics.User) ([]analytics.UserHistory, error) {
	if len(users) == 0 {
		return nil, nil
	}
	ids := make([]bson.D, 0, len(users))
	for _, user := range users {
		ids = append(ids, identityKey(user))
	}
	projection := bson.M{"_id": 0, "game_id": "$_id.game_id", "platform": "$_id.platform", "anonymous_id": "$_id.anonymous_id",
		"first_boot": 1, "first_active": 1}
	cursor, err := s.db.Collection(usersCollection).Aggregate(ctx, bson.A{
		bson.M{"$match": bson.M{"_id": bson.M{"$in": ids}}},
		bson.M{"$project": projection},
	})
	if err != nil {
		return nil, err
	}
	var firsts []analytics.UserHistory
	if err := cursor.All(ctx, &firsts); err != nil {
		return nil, err
	}
	return firsts, nil
}

func (s *Store) AnalyticsDaily(ctx context.Context, f Filter) ([]analytics.DailyActivity, error) {
	filters := f.match()
	match := bson.M{"game_id": filters["game_id"], "day": bson.M{
		"$gte": f.From.In(s.zone).Format(time.DateOnly), "$lt": f.To.In(s.zone).Format(time.DateOnly),
	}}
	if platform, ok := filters["platform"]; ok {
		match["platform"] = platform
	}
	cursor, err := s.db.Collection(dailyCollection).Aggregate(ctx, bson.A{
		bson.M{"$match": match},
		bson.M{"$limit": analyticsEventLimit + 1},
		bson.M{"$project": bson.M{"_id": 0, "game_id": 1, "platform": 1, "anonymous_id": "$_id.anonymous_id",
			"session_id": "$_id.session_id", "day": 1, "active_versions": 1, "first_activity_at": 1, "highest_level": 1, "first_entry": 1, "first_offline": 1}},
	})
	if err != nil {
		return nil, err
	}
	var result []analytics.DailyActivity
	if err := cursor.All(ctx, &result); err != nil {
		return nil, err
	}
	if len(result) > analyticsEventLimit {
		return nil, ErrDailyLimit
	}
	return result, nil
}
