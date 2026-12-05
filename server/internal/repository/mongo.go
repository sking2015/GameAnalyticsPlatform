package repository

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"

	"gameanalytics/internal/config"
	"gameanalytics/internal/model"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"
	"go.mongodb.org/mongo-driver/v2/mongo/readpref"
	"go.mongodb.org/mongo-driver/v2/mongo/writeconcern"
)

type Store struct {
	client *mongo.Client
	db     *mongo.Database
	events *mongo.Collection
	ttl    int32
	env    string
	zone   *time.Location
}

func Open(c config.Config) (*Store, error) {
	client, err := mongo.Connect(options.Client().ApplyURI(c.MongoURI).
		SetMaxPoolSize(uint64(c.Concurrent + 2)).SetWriteConcern(writeconcern.Majority()))
	if err != nil {
		return nil, err
	}
	db := client.Database(c.Database)
	return &Store{client, db, db.Collection("events"), c.TTLSeconds, c.Environment, c.Zone}, nil
}

func (s *Store) Close(ctx context.Context) error { return s.client.Disconnect(ctx) }
func (s *Store) Ping(ctx context.Context) error  { return s.client.Ping(ctx, readpref.Primary()) }

func fields(names ...string) bson.D {
	keys := make(bson.D, 0, len(names))
	for _, name := range names {
		direction := 1
		if strings.HasPrefix(name, "-") {
			direction = -1
			name = name[1:]
		}
		keys = append(keys, bson.E{Key: name, Value: direction})
	}
	return keys
}

func (s *Store) Initialize(ctx context.Context) error {
	types := map[string]any{
		"game_id": "string", "environment": "string", "event_id": "string", "schema_version": "int",
		"event_name": "string", "anonymous_id": "string", "session_id": "string",
		"sequence": bson.A{"int", "long"}, "elapsed_ms": bson.A{"int", "long"},
		"timestamp": "date", "received_at": "date", "game_version": "string", "platform": "string",
		"properties": "object",
	}
	properties := bson.M{}
	required := bson.A{}
	for key, kind := range types {
		required = append(required, key)
		properties[key] = bson.M{"bsonType": kind}
	}
	properties["environment"] = bson.M{"enum": bson.A{s.env}}
	properties["schema_version"] = bson.M{"bsonType": "int", "enum": bson.A{1}}
	for _, key := range []string{"sequence", "elapsed_ms"} {
		properties[key] = bson.M{"bsonType": types[key], "minimum": 0}
	}
	validator := bson.M{"$jsonSchema": bson.M{"bsonType": "object", "required": required, "properties": properties}}
	err := s.db.CreateCollection(ctx, "events", options.CreateCollection().SetValidator(validator))
	var command mongo.CommandError
	if errors.As(err, &command) && command.Code == 48 {
		err = s.db.RunCommand(ctx, bson.D{
			{Key: "collMod", Value: "events"}, {Key: "validator", Value: validator},
			{Key: "validationLevel", Value: "strict"}, {Key: "validationAction", Value: "error"},
		}).Err()
	}
	if err != nil {
		return fmt.Errorf("events validator: %w", err)
	}
	_, err = s.events.Indexes().CreateMany(ctx, []mongo.IndexModel{
		{Keys: fields("game_id", "event_id"), Options: options.Index().SetName("event_unique").SetUnique(true)},
		{Keys: fields("game_id", "-timestamp", "-_id"), Options: options.Index().SetName("game_time")},
		{Keys: fields("game_id", "session_id", "sequence"), Options: options.Index().SetName("game_session")},
		{Keys: fields("game_id", "event_name", "-timestamp"), Options: options.Index().SetName("game_event_time")},
		{Keys: fields(pendingField), Options: options.Index().SetName("history_projection")},
	})
	if err != nil {
		return fmt.Errorf("events indexes: %w", err)
	}
	return s.initializeHistory(ctx)
}

type Receipt struct {
	Accepted   int `json:"accepted"`
	Duplicates int `json:"duplicates"`
}

func (s *Store) Insert(ctx context.Context, events []model.Event) (Receipt, error) {
	writes := make([]mongo.WriteModel, len(events))
	games := map[string][]string{}
	for i, event := range events {
		writes[i] = mongo.NewInsertOneModel().SetDocument(struct {
			model.Event `bson:",inline"`
			Pending     bool `bson:"history_pending"`
		}{event, true})
		games[event.GameID] = append(games[event.GameID], event.EventID)
	}
	result, err := s.events.BulkWrite(ctx, writes, options.BulkWrite().SetOrdered(false))
	duplicates := 0
	if err != nil {
		var bulk mongo.BulkWriteException
		if !errors.As(err, &bulk) || bulk.WriteConcernError != nil || len(bulk.WriteErrors) == 0 {
			return Receipt{}, err
		}
		for _, write := range bulk.WriteErrors {
			if write.Code != 11000 || !strings.Contains(write.Message, "index: event_unique ") {
				return Receipt{}, err
			}
			duplicates++
		}
	}
	if result == nil || !result.Acknowledged || int(result.InsertedCount)+duplicates != len(events) {
		return Receipt{}, errors.New("database did not confirm all writes")
	}
	scope := make(bson.A, 0, len(games))
	for game, ids := range games {
		scope = append(scope, bson.M{"game_id": game, "event_id": bson.M{"$in": ids}})
	}
	// Read the stored copy so retries cannot change history using a modified payload.
	if _, err := s.projectPending(ctx, bson.M{"$or": scope, pendingField: bson.M{"$in": bson.A{nil, true}}}, int64(len(events))); err != nil {
		return Receipt{}, fmt.Errorf("project user history: %w", err)
	}
	return Receipt{Accepted: int(result.InsertedCount), Duplicates: duplicates}, nil
}

type Filter struct {
	Game                                     string
	Games, Names, Users, Sessions, Platforms []string
	From, To                                 time.Time
	Version, Environment                     string
}

func (f Filter) match() bson.M {
	query := bson.M{"game_id": f.Game, "timestamp": bson.M{"$gte": f.From, "$lt": f.To}}
	if f.Version != "" {
		query["game_version"] = f.Version
	}
	if f.Environment != "" {
		query["environment"] = f.Environment
	}
	for key, values := range map[string][]string{
		"game_id": f.Games, "event_name": f.Names, "anonymous_id": f.Users, "session_id": f.Sessions, "platform": f.Platforms,
	} {
		switch len(values) {
		case 0:
		case 1:
			query[key] = values[0]
		default:
			query[key] = bson.M{"$in": values}
		}
	}
	return query
}

type Summary struct {
	Events       int64      `bson:"event_count" json:"event_count"`
	Users        int64      `bson:"anonymous_user_count" json:"anonymous_user_count"`
	Sessions     int64      `bson:"session_count" json:"session_count"`
	LastReceived *time.Time `bson:"last_received_at" json:"last_received_at"`
}

func (s *Store) FilterValues(ctx context.Context, f Filter, field, search string) ([]string, error) {
	f.Names, f.Users, f.Sessions, f.Platforms = nil, nil, nil, nil
	match := f.match()
	if search != "" {
		match[field] = bson.Regex{Pattern: regexp.QuoteMeta(search), Options: "i"}
	}
	cursor, err := s.events.Aggregate(ctx, bson.A{
		bson.M{"$match": match},
		bson.M{"$group": bson.M{"_id": "$" + field}},
		bson.M{"$sort": bson.M{"_id": 1}},
		bson.M{"$limit": 100},
	})
	if err != nil {
		return nil, err
	}
	var rows []struct {
		Value string `bson:"_id"`
	}
	if err := cursor.All(ctx, &rows); err != nil {
		return nil, err
	}
	values := make([]string, 0, len(rows))
	for _, row := range rows {
		values = append(values, row.Value)
	}
	return values, nil
}

func (s *Store) Summary(ctx context.Context, f Filter) (Summary, error) {
	distinct := func(field string) bson.A {
		return bson.A{
			bson.M{"$group": bson.M{"_id": bson.M{"game": "$game_id", "value": "$" + field}}},
			bson.M{"$count": "count"},
		}
	}
	pipeline := bson.A{
		bson.M{"$match": f.match()},
		bson.M{"$facet": bson.M{
			"events":   bson.A{bson.M{"$group": bson.M{"_id": nil, "count": bson.M{"$sum": 1}, "last": bson.M{"$max": "$received_at"}}}},
			"users":    distinct("anonymous_id"),
			"sessions": distinct("session_id"),
		}},
		bson.M{"$project": bson.M{
			"event_count":          bson.M{"$ifNull": bson.A{bson.M{"$first": "$events.count"}, 0}},
			"anonymous_user_count": bson.M{"$ifNull": bson.A{bson.M{"$first": "$users.count"}, 0}},
			"session_count":        bson.M{"$ifNull": bson.A{bson.M{"$first": "$sessions.count"}, 0}},
			"last_received_at":     bson.M{"$first": "$events.last"},
		}},
	}
	cursor, err := s.events.Aggregate(ctx, pipeline)
	if err != nil {
		return Summary{}, err
	}
	var results []Summary
	if err := cursor.All(ctx, &results); err != nil || len(results) == 0 {
		return Summary{}, err
	}
	return results[0], nil
}

func (s *Store) EventCount(ctx context.Context, f Filter, limit int64) (int64, error) {
	return s.events.CountDocuments(ctx, f.match(), options.Count().SetLimit(limit))
}

func (s *Store) List(ctx context.Context, f Filter, page, size int, timeline bool) ([]model.Event, bool, error) {
	sort := fields("-timestamp", "-_id")
	if timeline {
		sort = fields("sequence", "timestamp", "_id")
	}
	cursor, err := s.events.Find(ctx, f.match(), options.Find().SetSort(sort).
		SetSkip(int64((page-1)*size)).SetLimit(int64(size+1)))
	if err != nil {
		return nil, false, err
	}
	items := make([]model.Event, 0, size+1)
	if err := cursor.All(ctx, &items); err != nil {
		return nil, false, err
	}
	if len(items) > size {
		return items[:size], true, nil
	}
	return items, false, nil
}
