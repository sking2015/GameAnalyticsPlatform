package repository

import (
	"context"
	"slices"

	"gameanalytics/internal/analytics"
	"gameanalytics/internal/model"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo/options"
)

func (s *Store) ExceptionEvents(ctx context.Context, f Filter, filters analytics.ExceptionFilters) ([]model.Event, error) {
	match := f.match()
	match[pendingField] = false
	for _, item := range []struct {
		name, fallback string
		values         []string
	}{
		{"error_code", "unknown", filters.Codes},
		{"stage", "unknown", filters.Stages},
		{"error_fingerprint", analytics.LegacyFingerprint, filters.Fingerprints},
	} {
		// Fallback groups also include missing or invalid values and are resolved after projection.
		if len(item.values) > 0 && !slices.Contains(item.values, item.fallback) {
			match["properties."+item.name] = bson.M{"$in": item.values}
		}
	}
	props := bson.M{}
	for _, name := range []string{"error_code", "stage", "result", "device_model", "scene"} {
		props[name] = projectedProperty(name, "$strLenCP", 128)
	}
	for name, max := range map[string]int{"error_fingerprint": 128, "sanitized_message": 512,
		"error_name": 128, "bundle_name": 128, "asset_path": 512} {
		props[name] = bson.M{"$cond": bson.A{bson.M{"$eq": bson.A{"$event_name", "runtime_error"}},
			projectedProperty(name, "$strLenBytes", max), "$$REMOVE"}}
	}
	cursor, err := s.events.Aggregate(ctx, bson.A{
		bson.M{"$match": match}, bson.M{"$limit": analyticsEventLimit + 1},
		bson.M{"$project": bson.M{"game_id": 1, "event_id": 1, "event_name": 1, "game_version": 1, "platform": 1,
			"timestamp": 1, "sequence": 1, "anonymous_id": 1, "properties": props}},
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

func (s *Store) ExceptionSamples(ctx context.Context, f Filter, ids []bson.ObjectID) ([]model.Event, error) {
	match := f.match()
	match["_id"] = bson.M{"$in": ids}
	match[pendingField] = false
	cursor, err := s.events.Find(ctx, match, options.Find().SetProjection(bson.M{pendingField: 0}))
	if err != nil {
		return nil, err
	}
	var events []model.Event
	if err := cursor.All(ctx, &events); err != nil {
		return nil, err
	}
	byID := make(map[bson.ObjectID]model.Event, len(events))
	for _, e := range events {
		if e.EventName == "runtime_error" {
			model.RemoveRuntimeSecrets(e.Properties)
		}
		model.CleanRuntimeDiagnostics(e.Properties)
		byID[e.ID] = e
	}
	samples := make([]model.Event, 0, len(events))
	for _, id := range ids {
		if event, ok := byID[id]; ok {
			samples = append(samples, event)
		}
	}
	return samples, nil
}
