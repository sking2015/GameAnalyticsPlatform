package model

import (
	"bytes"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
)

type Batch struct {
	GameID      string       `json:"game_id"`
	Environment string       `json:"environment"`
	Events      []EventInput `json:"events"`
}

type EventInput struct {
	EventID       string          `json:"event_id"`
	SchemaVersion int             `json:"schema_version"`
	EventName     string          `json:"event_name"`
	AnonymousID   string          `json:"anonymous_id"`
	SessionID     string          `json:"session_id"`
	Sequence      *int64          `json:"sequence"`
	Timestamp     time.Time       `json:"timestamp"`
	ElapsedMS     *int64          `json:"elapsed_ms"`
	GameVersion   string          `json:"game_version"`
	Platform      string          `json:"platform"`
	Properties    json.RawMessage `json:"properties"`
}

type Event struct {
	ID            bson.ObjectID `bson:"_id,omitempty" json:"_id"`
	GameID        string        `bson:"game_id" json:"game_id"`
	Environment   string        `bson:"environment" json:"environment"`
	EventID       string        `bson:"event_id" json:"event_id"`
	SchemaVersion int           `bson:"schema_version" json:"schema_version"`
	EventName     string        `bson:"event_name" json:"event_name"`
	AnonymousID   string        `bson:"anonymous_id" json:"anonymous_id"`
	SessionID     string        `bson:"session_id" json:"session_id"`
	Sequence      int64         `bson:"sequence" json:"sequence"`
	Timestamp     time.Time     `bson:"timestamp" json:"timestamp"`
	ElapsedMS     int64         `bson:"elapsed_ms" json:"elapsed_ms"`
	GameVersion   string        `bson:"game_version" json:"game_version"`
	Platform      string        `bson:"platform" json:"platform"`
	Properties    bson.M        `bson:"properties" json:"properties"`
	ReceivedAt    time.Time     `bson:"received_at" json:"received_at"`
}

func ValidText(value string, max int) bool {
	return value != "" && value == strings.TrimSpace(value) && len(value) <= max &&
		!strings.ContainsFunc(value, func(r rune) bool { return r < 32 || r == 127 })
}

func (in EventInput) Event(game, environment string, now time.Time, maxProperties int) (Event, error) {
	for _, field := range []struct {
		name, value string
		max         int
	}{
		{"event_id", in.EventID, 128}, {"event_name", in.EventName, 64},
		{"anonymous_id", in.AnonymousID, 128}, {"session_id", in.SessionID, 128},
		{"game_version", in.GameVersion, 64}, {"platform", in.Platform, 32},
	} {
		if !ValidText(field.value, field.max) {
			return Event{}, fmt.Errorf("invalid %s", field.name)
		}
	}
	if in.SchemaVersion != 1 {
		return Event{}, fmt.Errorf("schema_version must be 1")
	}
	if in.Sequence == nil || *in.Sequence < 0 || in.ElapsedMS == nil || *in.ElapsedMS < 0 {
		return Event{}, fmt.Errorf("sequence and elapsed_ms must be nonnegative integers")
	}
	if in.Timestamp.Before(time.Date(2000, 1, 1, 0, 0, 0, 0, time.UTC)) ||
		in.Timestamp.After(now.Add(5*time.Minute)) {
		return Event{}, fmt.Errorf("timestamp must be between 2000-01-01 UTC and five minutes in the future")
	}
	runtime := in.EventName == "runtime_error"
	if (!runtime && len(in.Properties) > maxProperties) || len(in.Properties) == 0 || in.Properties[0] != '{' {
		return Event{}, fmt.Errorf("properties must be a JSON object within the byte limit")
	}
	decoder := json.NewDecoder(bytes.NewReader(in.Properties))
	decoder.UseNumber()
	var props bson.M
	if err := decoder.Decode(&props); err != nil {
		return Event{}, fmt.Errorf("invalid properties")
	}
	if runtime {
		RemoveRuntimeSecrets(props)
		CleanRuntimeDiagnostics(props)
		if wire, err := json.Marshal(props); err != nil || len(wire) > maxProperties {
			dropRuntimeDiagnostics(props)
			if wire, err := json.Marshal(props); err != nil || len(wire) > maxProperties {
				return Event{}, fmt.Errorf("properties exceed the byte limit")
			}
		}
	}
	if _, err := normalize(props, 0); err != nil {
		return Event{}, err
	}
	encoded, err := bson.Marshal(props)
	if runtime && err == nil && len(encoded) > maxProperties {
		dropRuntimeDiagnostics(props)
		encoded, err = bson.Marshal(props)
	}
	if err != nil || len(encoded) > maxProperties {
		return Event{}, fmt.Errorf("properties BSON exceeds the byte limit or is invalid")
	}
	return Event{
		GameID: game, Environment: environment, EventID: in.EventID, SchemaVersion: in.SchemaVersion,
		EventName: in.EventName, AnonymousID: in.AnonymousID, SessionID: in.SessionID, Sequence: *in.Sequence,
		Timestamp: in.Timestamp.UTC().Truncate(time.Millisecond), ElapsedMS: *in.ElapsedMS,
		GameVersion: in.GameVersion, Platform: in.Platform, Properties: props, ReceivedAt: now.UTC().Truncate(time.Millisecond),
	}, nil
}

func normalize(value any, depth int) (any, error) {
	if depth > 20 {
		return nil, fmt.Errorf("properties nesting exceeds 20")
	}
	switch v := value.(type) {
	case bson.M:
		return v, normalizeMap(v, depth)
	case map[string]any:
		return v, normalizeMap(v, depth)
	case []any:
		for i, item := range v {
			converted, err := normalize(item, depth+1)
			if err != nil {
				return nil, err
			}
			v[i] = converted
		}
	case json.Number:
		if n, err := v.Int64(); err == nil {
			return n, nil
		}
		if !strings.ContainsAny(v.String(), ".eE") {
			return nil, fmt.Errorf("properties integer is outside the signed 64-bit range")
		}
		n, err := strconv.ParseFloat(v.String(), 64)
		if err != nil {
			return nil, fmt.Errorf("properties number is outside the supported range")
		}
		return n, nil
	}
	return value, nil
}

func normalizeMap(values map[string]any, depth int) error {
	for key, item := range values {
		if strings.ContainsRune(key, 0) {
			return fmt.Errorf("properties key contains NUL")
		}
		converted, err := normalize(item, depth+1)
		if err != nil {
			return err
		}
		values[key] = converted
	}
	return nil
}
