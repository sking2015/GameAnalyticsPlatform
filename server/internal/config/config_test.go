package config

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func cleanEnv(t *testing.T) {
	t.Helper()
	for _, key := range []string{
		"ADDR", "MONGO_URI", "DB", "ENV", "DASHBOARD_DIR", "ADMIN_USER", "ADMIN_PASSWORD", "INGEST_TOKEN",
		"LOCAL_ADMIN", "GAMES", "MAX_BATCH", "MAX_BODY_BYTES", "MAX_PROPERTIES_BYTES", "CONCURRENCY",
		"TTL_DAYS", "TIMEOUT_SECONDS", "QUERY_MAX_DAYS", "TIME_ZONE",
	} {
		t.Setenv("ANALYTICS_"+key, "")
	}
}

func writeConfig(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0600); err != nil {
		t.Fatal(err)
	}
}

func TestDefaultConfigAndPrecedence(t *testing.T) {
	cleanEnv(t)
	dir := t.TempDir()
	t.Chdir(dir)
	writeConfig(t, "config.yaml", `server:
  addr: "127.0.0.1:9090"
  concurrency: 23
mongodb:
  ttl_days: 5
games:
  allowlist: [first, second]
dashboard:
  dir: public/dist
  local_admin: true
ingest:
  max_batch: 31
`)
	cfg, err := Load("")
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Addr != "127.0.0.1:9090" || cfg.Concurrent != 23 || cfg.TTLSeconds != 5*86400 ||
		cfg.BatchMax != 31 || cfg.DashboardDir != filepath.Join(dir, "public", "dist") || !cfg.Games["second"] ||
		cfg.Games["demo-game"] {
		t.Fatal("YAML fields did not override defaults")
	}
	if cfg.MongoURI != "mongodb://127.0.0.1:27017" || cfg.Database != "game_analytics_test" ||
		cfg.Environment != "test" || cfg.Timeout != 3*time.Second || cfg.MaxRange != 7*24*time.Hour ||
		cfg.Zone.String() != "Asia/Manila" || cfg.BodyMax != 256<<10 || cfg.PropertiesMax != 16<<10 ||
		cfg.IngestToken != "" || cfg.AdminUser != "" || cfg.AdminPassword != "" {
		t.Fatal("omitted YAML fields did not retain defaults")
	}

	t.Setenv("ANALYTICS_CONCURRENCY", "7")
	t.Setenv("ANALYTICS_MAX_BATCH", "19")
	t.Setenv("ANALYTICS_GAMES", "override, extra")
	t.Setenv("ANALYTICS_DASHBOARD_DIR", "override/dist")
	t.Setenv("ANALYTICS_TIME_ZONE", "UTC")
	cfg, err = Load("")
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Concurrent != 7 || cfg.BatchMax != 19 || !cfg.Games["override"] || !cfg.Games["extra"] ||
		cfg.Games["first"] || cfg.Zone.String() != "UTC" || cfg.DashboardDir != filepath.Join(dir, "override", "dist") ||
		cfg.TTLSeconds != 5*86400 {
		t.Fatal("environment overrides or their path resolution were incorrect")
	}
}

func TestExplicitConfigResolvesDashboardFromItsDirectory(t *testing.T) {
	cleanEnv(t)
	root := t.TempDir()
	t.Chdir(root)
	writeConfig(t, "config.yaml", "unknown_field: true\n")
	path := filepath.Join("configs", "other.yaml")
	writeConfig(t, path, "dashboard:\n  local_admin: true\n  dir: ../site/dist\n")
	cfg, err := Load(path)
	if err != nil || cfg.DashboardDir != filepath.Join(root, "site", "dist") {
		t.Fatalf("explicit configuration and relative dashboard path: %v", err)
	}

	absolute := filepath.Join(root, "custom-dist")
	writeConfig(t, path, "dashboard:\n  local_admin: true\n  dir: '"+filepath.ToSlash(absolute)+"'\n")
	cfg, err = Load(path)
	if err != nil || cfg.DashboardDir != absolute {
		t.Fatalf("absolute dashboard path: %v", err)
	}
	if _, err := Load("missing.yaml"); err == nil || !strings.Contains(err.Error(), "missing.yaml") {
		t.Fatalf("expected explicit missing-file error, got %v", err)
	}
}

func TestInvalidYAMLAndValues(t *testing.T) {
	cleanEnv(t)
	t.Chdir(t.TempDir())
	for _, test := range []struct{ name, yaml, want string }{
		{"unknown key", "server: {concurency: 10}", "concurency"},
		{"duplicate key", "server: {concurrency: 1, concurrency: 2}", "already defined"},
		{"syntax", "mongodb: [", "decode configuration"},
		{"fractional limit", "ingest: {max_batch: 2.5}", "expected an integer"},
		{"second document", "server: {}\n---\nserver: {}", "single YAML document"},
		{"invalid port", "server: {addr: '127.0.0.1:65536'}", "server.addr"},
		{"bad URI scheme", "mongodb: {uri: 'http://localhost'}", "mongodb.uri"},
		{"invalid db", "mongodb: {database: invalid/database_test}", "mongodb.database"},
		{"invalid zone", "analytics: {time_zone: Fake/Zone}", "analytics.time_zone"},
		{"invalid limit", "ingest: {max_batch: 0}", "ingest.max_batch"},
		{"empty games", "games: {allowlist: []}", "games.allowlist"},
		{"production bypass", "server: {environment: production}\nmongodb: {database: fixture_production}", "dashboard.local_admin"},
		{"public listener bypass", "server: {addr: '0.0.0.0:8080'}", "dashboard.local_admin"},
	} {
		t.Run(test.name, func(t *testing.T) {
			writeConfig(t, "config.yaml", "dashboard: {local_admin: true}\n"+test.yaml+"\n")
			if _, err := Load(""); err == nil || !strings.Contains(err.Error(), test.want) {
				t.Fatalf("expected %q error, got %v", test.want, err)
			}
		})
	}
	t.Setenv("ANALYTICS_MAX_BATCH", "invalid")
	writeConfig(t, "config.yaml", "dashboard: {local_admin: true}\n")
	if _, err := Load(""); err == nil || !strings.Contains(err.Error(), "ANALYTICS_MAX_BATCH") {
		t.Fatalf("expected environment validation error, got %v", err)
	}
}

func TestLegacyEnvOnlyAndProductionIsolation(t *testing.T) {
	cleanEnv(t)
	dir := t.TempDir()
	t.Chdir(dir)
	if _, err := Load(""); err == nil || !strings.Contains(err.Error(), "dashboard.admin_user") {
		t.Fatalf("expected default admin authentication, got %v", err)
	}
	t.Setenv("ANALYTICS_LOCAL_ADMIN", "true")
	cfg, err := Load("")
	if err != nil || !cfg.Games["demo-game"] || cfg.DashboardDir != filepath.Join(dir, "..", "dashboard", "dist") {
		t.Fatalf("valid env-only local configuration: %v", err)
	}

	t.Setenv("ANALYTICS_ENV", "production")
	t.Setenv("ANALYTICS_DB", "fixture_production")
	t.Setenv("ANALYTICS_GAMES", "game-one")
	t.Setenv("ANALYTICS_ADMIN_USER", "admin")
	t.Setenv("ANALYTICS_ADMIN_PASSWORD", "fixture-password")
	t.Setenv("ANALYTICS_INGEST_TOKEN", "fixture-token")
	if _, err := Load(""); err == nil || !strings.Contains(err.Error(), "dashboard.local_admin") {
		t.Fatalf("production must reject an environment override enabling local_admin, got %v", err)
	}
	t.Setenv("ANALYTICS_LOCAL_ADMIN", "false")
	t.Setenv("ANALYTICS_GAMES", "game-one,demo-game")
	if _, err := Load(""); err == nil || !strings.Contains(err.Error(), "demo-game is test-only") {
		t.Fatalf("production must reject demo-game, got %v", err)
	}
	t.Setenv("ANALYTICS_GAMES", "game-one")
	cfg, err = Load("")
	if err != nil || cfg.LocalAdmin || !cfg.Games["game-one"] || cfg.Environment != "production" ||
		cfg.AdminUser != "admin" || cfg.AdminPassword != "fixture-password" || cfg.IngestToken != "fixture-token" {
		t.Fatalf("valid env-only production configuration: %v", err)
	}
}
