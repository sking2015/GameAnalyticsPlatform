package repository

import (
	"context"
	"errors"
	"slices"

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
		props[name] = projectedProperty(name, "$strLenCP", 128)
	}
	projection["properties"] = props
	return projection
}

func projectedProperty(name, length string, max int) bson.M {
	ref := "$properties." + name
	typ := bson.M{"$type": ref}
	return bson.M{"$switch": bson.M{
		"branches": bson.A{
			bson.M{"case": bson.M{"$eq": bson.A{typ, "string"}},
				"then": bson.M{"$cond": bson.A{bson.M{"$lte": bson.A{bson.M{length: ref}, max}}, ref, "$$REMOVE"}}},
			bson.M{"case": bson.M{"$in": bson.A{typ, bson.A{"int", "long", "bool"}}}, "then": ref},
		}, "default": "$$REMOVE",
	}}
}

// AnalyticsEvents reads only the selected games, bounded context dates, and
// whitelisted scalar properties needed for cross-event joins.
func (s *Store) AnalyticsEvents(ctx context.Context, f Filter) ([]model.Event, error) {
	match := f.match()
	match[pendingField] = false
	if slices.Contains(f.Names, "level_event") {
		// Only battle starts contribute to the level checkpoint tables.
		match["$or"] = bson.A{
			bson.M{"event_name": bson.M{"$ne": "level_event"}},
			bson.M{"properties.checkpoint": "battle_start"},
		}
	}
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

func (s *Store) AnalyticsSummary(ctx context.Context, f Filter) (analytics.EventSummary, error) {
	match := f.match()
	match[pendingField] = false
	cursor, err := s.events.Aggregate(ctx, bson.A{
		bson.M{"$match": match},
		bson.M{"$group": bson.M{
			"_id":    bson.M{"game": "$game_id", "platform": "$platform", "user": "$anonymous_id", "session": "$session_id"},
			"events": bson.M{"$sum": 1}, "last": bson.M{"$max": "$received_at"},
		}},
		bson.M{"$group": bson.M{
			"_id": nil, "events": bson.M{"$sum": "$events"}, "sessions": bson.M{"$sum": 1}, "last": bson.M{"$max": "$last"},
		}},
	})
	if err != nil {
		return analytics.EventSummary{}, err
	}
	var rows []analytics.EventSummary
	if err := cursor.All(ctx, &rows); err != nil || len(rows) == 0 {
		return analytics.EventSummary{}, err
	}
	return rows[0], nil
}

func (s *Store) AnalyticsActiveCount(ctx context.Context, f Filter) (int, error) {
	f.Names = analytics.ActivityNames
	match := f.match()
	match[pendingField] = false
	cursor, err := s.events.Aggregate(ctx, bson.A{
		bson.M{"$match": match},
		bson.M{"$group": bson.M{"_id": bson.M{"game": "$game_id", "platform": "$platform", "user": "$anonymous_id"}}},
		bson.M{"$count": "count"},
	})
	if err != nil {
		return 0, err
	}
	var rows []struct{ Count int }
	if err := cursor.All(ctx, &rows); err != nil || len(rows) == 0 {
		return 0, err
	}
	return rows[0].Count, nil
}
