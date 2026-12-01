package repository

import (
	"context"
	"errors"

	"gameanalytics/internal/analytics"
	"gameanalytics/internal/model"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo/options"
)

const analyticsEventLimit = 50000

var ErrAnalyticsLimit = errors.New("analytics scanned more than 50000 events; narrow the date range or game")
var ErrDailyLimit = errors.New("analytics scanned more than 50000 daily session records; narrow the date range or game")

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
	match := f.match()
	match[pendingField] = false
	count, err := s.events.CountDocuments(ctx, match, options.Count().SetLimit(analyticsEventLimit+1))
	if err != nil {
		return nil, err
	}
	if count > analyticsEventLimit {
		return nil, ErrAnalyticsLimit
	}
	cursor, err := s.events.Aggregate(ctx, bson.A{
		bson.M{"$match": match},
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
