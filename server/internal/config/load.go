package config

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"gopkg.in/yaml.v3"
)

type settings struct {
	Server struct {
		Addr           string  `yaml:"addr"`
		Environment    string  `yaml:"environment"`
		Concurrency    integer `yaml:"concurrency"`
		TimeoutSeconds integer `yaml:"timeout_seconds"`
	} `yaml:"server"`
	MongoDB struct {
		URI      string  `yaml:"uri"`
		Database string  `yaml:"database"`
		TTLDays  integer `yaml:"ttl_days"`
	} `yaml:"mongodb"`
	Games struct {
		Allowlist []string `yaml:"allowlist"`
	} `yaml:"games"`
	Dashboard struct {
		Dir               string  `yaml:"dir"`
		AdminUser         string  `yaml:"admin_user"`
		AdminPasswordHash string  `yaml:"admin_password_hash"`
		SessionTTLSeconds integer `yaml:"session_ttl_seconds"`
	} `yaml:"dashboard"`
	Analytics struct {
		TimeZone             string  `yaml:"time_zone"`
		QueryMaxDays         integer `yaml:"query_max_days"`
		StartupWindowSeconds integer `yaml:"startup_observation_seconds"`
	} `yaml:"analytics"`
	Ingest struct {
		Token              string  `yaml:"token"`
		MaxBatch           integer `yaml:"max_batch"`
		MaxBodyBytes       integer `yaml:"max_body_bytes"`
		MaxPropertiesBytes integer `yaml:"max_properties_bytes"`
	} `yaml:"ingest"`
}

// yaml.v3 normally coerces fractional scalars to Go integers.
type integer int

func (n *integer) UnmarshalYAML(node *yaml.Node) error {
	if node.ShortTag() != "!!int" {
		return fmt.Errorf("line %d: expected an integer", node.Line)
	}
	var value int
	if err := node.Decode(&value); err != nil {
		return err
	}
	*n = integer(value)
	return nil
}

func defaults() settings {
	var s settings
	s.Server.Addr = "127.0.0.1:8080"
	s.Server.Environment = "test"
	s.Server.Concurrency = 16
	s.Server.TimeoutSeconds = 3
	s.MongoDB.URI = "mongodb://127.0.0.1:27017"
	s.MongoDB.Database = "game_analytics_test"
	s.MongoDB.TTLDays = 30
	s.Games.Allowlist = []string{"demo-game"}
	s.Dashboard.Dir = "../dashboard/dist"
	s.Dashboard.SessionTTLSeconds = 86400
	s.Analytics.TimeZone = "Asia/Manila"
	s.Analytics.QueryMaxDays = 7
	s.Analytics.StartupWindowSeconds = 60
	s.Ingest.MaxBatch = 50
	s.Ingest.MaxBodyBytes = 256 << 10
	s.Ingest.MaxPropertiesBytes = 16 << 10
	return s
}

// Load overlays a YAML file and nonempty legacy environment variables on the defaults.
// An empty path searches for config.yaml in the working directory and allows env-only startup.
func Load(path string) (Config, error) {
	implicit := path == ""
	if implicit {
		path = "config.yaml"
	}
	path, err := filepath.Abs(path)
	if err != nil {
		return Config{}, fmt.Errorf("resolve config path: %w", err)
	}
	s := defaults()
	data, err := os.ReadFile(path)
	if err != nil && !(implicit && errors.Is(err, os.ErrNotExist)) {
		return Config{}, fmt.Errorf("read configuration: %w", err)
	}
	if err == nil {
		if err := s.decode(data); err != nil {
			return Config{}, fmt.Errorf("decode configuration %q: %w", path, err)
		}
	}
	if err := s.applyEnv(); err != nil {
		return Config{}, err
	}
	dashboardBase := filepath.Dir(path)
	if dir := os.Getenv("ANALYTICS_DASHBOARD_DIR"); dir != "" {
		// Legacy relative paths in the environment were interpreted from the working directory.
		s.Dashboard.Dir, err = filepath.Abs(dir)
		if err != nil {
			return Config{}, fmt.Errorf("ANALYTICS_DASHBOARD_DIR: %w", err)
		}
	}
	cfg, err := s.validate(dashboardBase)
	if err != nil {
		return Config{}, fmt.Errorf("configuration %q: %w", path, err)
	}
	return cfg, nil
}

func (s *settings) decode(data []byte) error {
	decoder := yaml.NewDecoder(bytes.NewReader(data))
	decoder.KnownFields(true)
	if err := decoder.Decode(s); err != nil {
		if errors.Is(err, io.EOF) {
			return nil
		}
		return err
	}
	var extra yaml.Node
	if err := decoder.Decode(&extra); !errors.Is(err, io.EOF) {
		if err != nil {
			return err
		}
		return errors.New("expected a single YAML document")
	}
	return nil
}

func (s *settings) applyEnv() error {
	for _, item := range []struct {
		key    string
		target *string
	}{
		{"ANALYTICS_ADDR", &s.Server.Addr},
		{"ANALYTICS_ENV", &s.Server.Environment},
		{"ANALYTICS_MONGO_URI", &s.MongoDB.URI},
		{"ANALYTICS_DB", &s.MongoDB.Database},
		{"ANALYTICS_ADMIN_USER", &s.Dashboard.AdminUser},
		{"ANALYTICS_ADMIN_PASSWORD_HASH", &s.Dashboard.AdminPasswordHash},
		{"ANALYTICS_TIME_ZONE", &s.Analytics.TimeZone},
		{"ANALYTICS_INGEST_TOKEN", &s.Ingest.Token},
	} {
		if value := os.Getenv(item.key); value != "" {
			*item.target = value
		}
	}
	for _, item := range []struct {
		key    string
		target *integer
	}{
		{"ANALYTICS_CONCURRENCY", &s.Server.Concurrency},
		{"ANALYTICS_TIMEOUT_SECONDS", &s.Server.TimeoutSeconds},
		{"ANALYTICS_TTL_DAYS", &s.MongoDB.TTLDays},
		{"ANALYTICS_QUERY_MAX_DAYS", &s.Analytics.QueryMaxDays},
		{"ANALYTICS_STARTUP_OBSERVATION_SECONDS", &s.Analytics.StartupWindowSeconds},
		{"ANALYTICS_MAX_BATCH", &s.Ingest.MaxBatch},
		{"ANALYTICS_MAX_BODY_BYTES", &s.Ingest.MaxBodyBytes},
		{"ANALYTICS_MAX_PROPERTIES_BYTES", &s.Ingest.MaxPropertiesBytes},
		{"ANALYTICS_SESSION_TTL_SECONDS", &s.Dashboard.SessionTTLSeconds},
	} {
		if raw := os.Getenv(item.key); raw != "" {
			value, err := strconv.Atoi(raw)
			if err != nil {
				return fmt.Errorf("%s must be an integer", item.key)
			}
			*item.target = integer(value)
		}
	}
	if raw := os.Getenv("ANALYTICS_GAMES"); raw != "" {
		s.Games.Allowlist = strings.Split(raw, ",")
	}
	return nil
}
