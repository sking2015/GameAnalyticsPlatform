package repository

import (
	"context"
	"errors"

	"gameanalytics/internal/analytics"
	"gameanalytics/internal/model"
	"go.mongodb.org/mongo-driver/v2/bson"
)

const analyticsEventLimit = 50000

var ErrAnalyticsLimit = errors.New("analytics scanned more than 50000 events; narrow the date range or game")

func analyticsProjection() bson.M {
	projection := bson.M{"_id": 1, "game_id": 1, "event_id": 1, "event_name": 1, "anonymous_id": 1, "session_id": 1,
		"timestamp": 1, "received_at": 1, "sequence": 1, "game_version": 1, "platform": 1}
	props := bson.M{}
	for _, name := range analytics.PropertyNames {
		ref := "$properties." + name
		typ := bson.M{"$type": ref}
		props[name] = bson.M{"$switch": bson.M{
			"branches": bson.A{
				bson.M{"case": bson.M{"$eq": bson.A{typ, "string"}},
					"then": bson.M{"$cond": bson.A{bson.M{"$lte": bson.A{bson.M{"$strLenCP": ref}, 128}}, ref, "$$REMOVE"}}},
				bson.M{"case": bson.M{"$in": bson.A{typ, bson.A{"int", "long", "bool"}}}, "then": ref},
			}, "default": "$$REMOVE",
		}}
	}
	projection["properties"] = props
	return projection
}

// AnalyticsEvents reads only the selected games, bounded context dates, and
// whitelisted scalar properties needed for cross-event joins.
func (s *Store) AnalyticsEvents(ctx context.Context, f Filter) ([]model.Event, error) {
	cursor, err := s.events.Aggregate(ctx, bson.A{
		bson.M{"$match": f.match()},
		bson.M{"$limit": analyticsEventLimit + 1},
		bson.M{"$project": analyticsProjection()},
	})
	if err != nil {
		return nil, err
	}
	var events []model.Event
	if err := cursor.All(ctx, &events); err != nil {
		return nil, err
	}
	if len(events) > analyticsEventLimit {
		return nil, ErrAnalyticsLimit
	}
	return events, nil
}

// AnalyticsFirsts finds the earliest retained boot and activity for each
// candidate without narrowing history by game version or platform.
func (s *Store) AnalyticsFirsts(ctx context.Context, candidates map[string][]string) ([]model.Event, error) {
	if len(candidates) == 0 {
		return nil, nil
	}
	scope := make(bson.A, 0, len(candidates))
	for game, ids := range candidates {
		scope = append(scope, bson.M{"game_id": game, "anonymous_id": bson.M{"$in": ids}})
	}
	names := append([]string{"app_boot"}, analytics.ActivityNames...)
	first := bson.M{"$top": bson.M{"sortBy": fields("timestamp", "sequence", "event_id"), "output": "$$ROOT"}}
	cursor, err := s.events.Aggregate(ctx, bson.A{
		bson.M{"$match": bson.M{"$or": scope, "event_name": bson.M{"$in": names}}},
		bson.M{"$project": analyticsProjection()},
		bson.M{"$group": bson.M{"_id": bson.M{"game": "$game_id", "user": "$anonymous_id",
			"boot": bson.M{"$eq": bson.A{"$event_name", "app_boot"}}}, "event": first}},
		bson.M{"$replaceWith": "$event"},
	})
	if err != nil {
		return nil, err
	}
	var events []model.Event
	if err := cursor.All(ctx, &events); err != nil {
		return nil, err
	}
	return events, nil
}
