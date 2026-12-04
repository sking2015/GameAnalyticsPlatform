package repository

import (
	"context"
	"io"
	"net"
	"os"
	"os/exec"
	"strconv"
	"testing"
	"time"

	"gameanalytics/internal/analytics"
	"gameanalytics/internal/config"
	"gameanalytics/internal/model"
	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"
)

func TestHistorySurvivesMongoTTL(t *testing.T) {
	binary := os.Getenv("M1_MONGOD")
	if binary == "" {
		t.Skip("set M1_MONGOD to run the isolated MongoDB TTL test")
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := listener.Addr().(*net.TCPAddr).Port
	if err := listener.Close(); err != nil {
		t.Fatal(err)
	}
	mongoProcess := exec.Command(binary, "--dbpath", t.TempDir(), "--bind_ip", "127.0.0.1", "--port", strconv.Itoa(port),
		"--setParameter", "ttlMonitorSleepSecs=1")
	mongoProcess.Stdout, mongoProcess.Stderr = io.Discard, io.Discard
	if err := mongoProcess.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = mongoProcess.Process.Kill(); _ = mongoProcess.Wait() })
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	zone, err := time.LoadLocation("Asia/Manila")
	if err != nil {
		t.Fatal(err)
	}
	s, err := Open(config.Config{MongoURI: "mongodb://127.0.0.1:" + strconv.Itoa(port), Database: "history_ttl_test",
		Environment: "test", TTLSeconds: 86400, Concurrent: 4, Zone: zone})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = s.Close(context.Background()) })
	wait := func(label string, condition func() bool) {
		t.Helper()
		for until := time.Now().Add(10 * time.Second); time.Now().Before(until); {
			if condition() {
				return
			}
			time.Sleep(100 * time.Millisecond)
		}
		t.Fatalf("%s verification timed out", label)
	}
	wait("MongoDB startup", func() bool {
		check, done := context.WithTimeout(ctx, 250*time.Millisecond)
		defer done()
		return s.Ping(check) == nil
	})
	now := time.Now().UTC().Truncate(time.Millisecond)
	local := now.In(zone)
	day := time.Date(local.Year(), local.Month(), local.Day(), 0, 0, 0, 0, zone).AddDate(0, 0, -18)
	start := day.Add(12 * time.Hour).UTC()
	event := func(id, name, platform, session string, when time.Time, seq int64, props bson.M) model.Event {
		return model.Event{GameID: "history-game", Environment: "test", EventID: id, EventName: name, SchemaVersion: 1,
			AnonymousID: "same-install", SessionID: session, Sequence: seq, Timestamp: when, ReceivedAt: now,
			Platform: platform, GameVersion: "1.0.0", Properties: props}
	}
	boot := event("boot", "app_boot", "tiktok", "first", start, 1, bson.M{"launch_source": "shortcut"})
	ready := event("ready", "game_ready", "tiktok", "first", start.Add(time.Second), 3, bson.M{})
	legacy := []any{
		boot, event("offline", "offline_mode_enter", "tiktok", "first", start.Add(500*time.Millisecond), 2, bson.M{}), ready,
		event("level", "level_complete", "tiktok", "first", start.Add(3*time.Second), 4, bson.M{"level": 3}),
		event("web", "game_ready", "web", "first", start, 1, bson.M{"online_mode": "online"}),
	}
	if _, err := s.events.InsertMany(ctx, legacy); err != nil {
		t.Fatal(err)
	}
	if _, err := s.events.Indexes().CreateOne(ctx, mongo.IndexModel{Keys: fields("received_at"),
		Options: options.Index().SetName("receipt_ttl").SetExpireAfterSeconds(s.ttl)}); err != nil {
		t.Fatal(err)
	}
	if err := s.Initialize(ctx); err != nil {
		t.Fatal(err)
	}
	countPending := func() int64 {
		n, err := s.events.CountDocuments(ctx, bson.M{pendingField: bson.M{"$in": bson.A{nil, true}}})
		if err != nil {
			t.Fatal(err)
		}
		return n
	}
	if n := countPending(); n != 0 {
		t.Fatalf("legacy pending = %d", n)
	}

	tiktok := analytics.Identity(ready)
	getUser := func() analytics.UserHistory {
		var h analytics.UserHistory
		if err := s.db.Collection(usersCollection).FindOne(ctx, bson.M{"_id": identityKey(tiktok)}).Decode(&h); err != nil {
			t.Fatal(err)
		}
		return h
	}
	if h := getUser(); !h.FirstObserved.Equal(boot.Timestamp) || !h.FirstReady.Equal(ready.Timestamp) {
		t.Fatalf("wrong migrated milestones: %+v", h)
	}
	allReturns := []model.Event{
		event("d7", "session_heartbeat", "tiktok", "r7", start.AddDate(0, 0, 7), 1, bson.M{}),
		event("d1a", "session_heartbeat", "tiktok", "r1a", start.AddDate(0, 0, 1), 1, bson.M{}),
		event("d1b", "session_heartbeat", "tiktok", "r1b", start.AddDate(0, 0, 1).Add(time.Hour), 1, bson.M{}),
		event("d3", "session_heartbeat", "tiktok", "r3", start.AddDate(0, 0, 3), 1, bson.M{}),
	}
	if receipt, err := s.Insert(ctx, allReturns); err != nil || receipt.Accepted != 4 {
		t.Fatalf("real inserts: %+v %v", receipt, err)
	}
	changedDuplicate := allReturns[0]
	changedDuplicate.Timestamp = start.AddDate(0, 0, -8)
	if receipt, err := s.Insert(ctx, []model.Event{changedDuplicate}); err != nil || receipt.Duplicates != 1 {
		t.Fatalf("duplicate: %+v %v", receipt, err)
	}
	if h := getUser(); !h.FirstObserved.Equal(boot.Timestamp) {
		t.Fatal("duplicate changed canonical history")
	}

	load := func(from time.Time, platform string) analytics.Report {
		q := analytics.Query{From: from, To: from.AddDate(0, 0, 1), Now: now, Zone: zone, Platform: platform, StartupWindow: time.Minute}
		scope := Filter{Game: "history-game", From: from.AddDate(0, 0, -1), To: q.To.AddDate(0, 0, 7)}
		if platform != "" {
			scope.Platforms = []string{platform}
		}
		events, err := s.AnalyticsEvents(ctx, scope)
		if err != nil {
			t.Fatal(err)
		}
		days, err := s.AnalyticsDaily(ctx, scope)
		if err != nil {
			t.Fatal(err)
		}
		users, err := s.AnalyticsFirsts(ctx, analytics.Candidates(q, events, days))
		if err != nil {
			t.Fatal(err)
		}
		r, err := analytics.Build(ctx, q, events, users, days)
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	table := func(r analytics.Report, id string) [][]any {
		for _, section := range r.Sections {
			for _, table := range section.Tables {
				if table.ID == id {
					return table.Rows
				}
			}
		}
		t.Fatalf("missing table %s", id)
		return nil
	}
	checkRetention := func(r analytics.Report, wantUsers int, want []int) {
		row := table(r, "retention")[0]
		if row[3] != wantUsers {
			t.Fatalf("cohort size = %v", row[3])
		}
		for i, n := range want {
			v := row[4+i].(analytics.Rate)
			if v.N != n || v.D != wantUsers {
				t.Fatalf("retention slot %d = %+v", i, v)
			}
		}
	}
	checkRetention(load(day, ""), 2, []int{1, 1, 1})
	expired := now.Add(-48 * time.Hour)
	if _, err := s.events.UpdateMany(ctx, bson.M{"game_id": "history-game"}, bson.M{"$set": bson.M{"received_at": expired}}); err != nil {
		t.Fatal(err)
	}
	wait("TTL deletes raw events", func() bool {
		n, err := s.events.CountDocuments(ctx, bson.M{"game_id": "history-game"})
		return err == nil && n == 0
	})
	after := load(day, "")
	checkRetention(after, 2, []int{1, 1, 1})
	overview := table(after, "overview")
	if overview[0][1] != 2 || overview[1][1] != 2 || overview[3][1] != 0 {
		t.Fatalf("durable overview = %v", overview)
	}
	for _, group := range []struct{ dimension, value string }{{"在线状态", "offline"}, {"首日最高通关关卡", "3"}, {"启动入口", "shortcut"}} {
		found := false
		for _, row := range table(after, "retention") {
			if row[1] == group.dimension && row[2] == group.value && row[3] == 1 {
				found = true
				break
			}
		}
		if !found {
			t.Fatalf("lost history dimension %+v", group)
		}
	}

	// An interrupted raw insert survives the TTL tick while it awaits projection.
	late := event("late", "game_ready", "tiktok", "earliest", start.AddDate(0, 0, -1), 1, bson.M{})
	late.ReceivedAt = expired
	if _, err := s.events.InsertOne(ctx, late); err != nil {
		t.Fatal(err)
	}
	time.Sleep(2200 * time.Millisecond)
	if n := countPending(); n != 1 {
		t.Fatalf("TTL deleted the pending legacy row: count %d", n)
	}
	if err := s.ReconcileHistory(ctx); err != nil {
		t.Fatal(err)
	}
	wait("TTL deletes projected late row", func() bool {
		n, err := s.events.CountDocuments(ctx, bson.M{"event_id": "late"})
		return err == nil && n == 0
	})
	if h := getUser(); !h.FirstObserved.Equal(late.Timestamp) || !h.FirstReady.Equal(late.Timestamp) {
		t.Fatalf("late event did not correct milestones: %+v", h)
	}
	checkRetention(load(day.AddDate(0, 0, -1), "tiktok"), 1, []int{1, 0, 0})
	visit := table(load(day.AddDate(0, 0, 1), "tiktok"), "overview")
	if visit[0][1] != 0 || visit[1][1] != 1 {
		t.Fatalf("old user is wrongly classified: %v", visit)
	}
	checkRetention(load(day, "web"), 1, []int{0, 0, 0})

	s.zone = time.UTC
	if err := s.Initialize(ctx); err == nil {
		t.Fatal("a time-zone change must not silently reinterpret retained daily activity")
	}
}
