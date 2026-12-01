package config

import (
	"errors"
	"fmt"
	"net"
	"path/filepath"
	"regexp"
	"strings"
	"time"
	_ "time/tzdata"

	"golang.org/x/crypto/bcrypt"
)

var bcryptHash = regexp.MustCompile(`^\$2[aby]\$[0-9]{2}\$[./A-Za-z0-9]{53}$`)

type Config struct {
	Addr, MongoURI, Database, Environment, DashboardDir string
	AdminUser, AdminPasswordHash, IngestToken           string
	Games                                               map[string]bool
	BatchMax, BodyMax, PropertiesMax, Concurrent        int
	TTLSeconds                                          int32
	Timeout, MaxRange, SessionTTL                       time.Duration
	StartupWindow                                       time.Duration
	Zone                                                *time.Location
}

func (s settings) validate(dashboardBase string) (Config, error) {
	production := s.Server.Environment == "production"
	if !production && s.Server.Environment != "test" {
		return Config{}, errors.New("server.environment must be test or production")
	}
	suffix := "_" + s.Server.Environment
	if len(s.MongoDB.Database) <= len(suffix) || !strings.HasSuffix(s.MongoDB.Database, suffix) {
		return Config{}, fmt.Errorf("mongodb.database must end in %s", suffix)
	}
	if len(s.MongoDB.Database) >= 64 || strings.ContainsAny(s.MongoDB.Database, "/\\. \"$*<>:|?\x00") {
		return Config{}, errors.New("mongodb.database must be a valid MongoDB database name shorter than 64 bytes")
	}
	if !strings.HasPrefix(s.MongoDB.URI, "mongodb://") && !strings.HasPrefix(s.MongoDB.URI, "mongodb+srv://") {
		return Config{}, errors.New("mongodb.uri must start with mongodb:// or mongodb+srv://")
	}
	host, port, err := net.SplitHostPort(s.Server.Addr)
	if err != nil {
		return Config{}, fmt.Errorf("server.addr: %w", err)
	}
	if _, err := net.LookupPort("tcp", port); err != nil || port == "" {
		return Config{}, errors.New("server.addr must include a valid TCP port")
	}
	ip := net.ParseIP(host)
	loopback := ip != nil && ip.IsLoopback()
	if production && !loopback {
		return Config{}, errors.New("production server.addr must use a loopback IP behind the HTTPS reverse proxy")
	}
	if s.Dashboard.AdminUser == "" || len(s.Dashboard.AdminUser) > 128 || strings.TrimSpace(s.Dashboard.AdminUser) != s.Dashboard.AdminUser {
		return Config{}, errors.New("dashboard.admin_user must contain 1 to 128 bytes without surrounding whitespace")
	}
	hash := s.Dashboard.AdminPasswordHash
	cost, err := bcrypt.Cost([]byte(hash))
	if err != nil || !bcryptHash.MatchString(hash) || cost < 10 || cost > 14 {
		return Config{}, errors.New("dashboard.admin_password_hash must be a bcrypt hash with cost 10 to 14; use the bcrypt tool")
	}
	if (production || !loopback) && s.Ingest.Token == "" {
		return Config{}, errors.New("ingest.token is required for production or non-loopback listeners")
	}

	games := make(map[string]bool)
	if len(s.Games.Allowlist) == 0 {
		return Config{}, errors.New("games.allowlist must list at least one game")
	}
	for _, game := range s.Games.Allowlist {
		game = strings.TrimSpace(game)
		if len(game) == 0 || len(game) > 64 {
			return Config{}, errors.New("games.allowlist entries must be 1 to 64 bytes")
		}
		if production && game == "demo-game" {
			return Config{}, errors.New("games.allowlist: demo-game is test-only; configure production games explicitly")
		}
		games[game] = true
	}

	for _, limit := range []struct {
		key             string
		value, min, max integer
	}{
		{"ingest.max_batch", s.Ingest.MaxBatch, 1, 500},
		{"ingest.max_body_bytes", s.Ingest.MaxBodyBytes, 1024, 4 << 20},
		{"ingest.max_properties_bytes", s.Ingest.MaxPropertiesBytes, 256, 64 << 10},
		{"server.concurrency", s.Server.Concurrency, 1, 128},
		{"mongodb.ttl_days", s.MongoDB.TTLDays, 1, 3650},
		{"server.timeout_seconds", s.Server.TimeoutSeconds, 1, 30},
		{"analytics.query_max_days", s.Analytics.QueryMaxDays, 1, 31},
		{"analytics.startup_observation_seconds", s.Analytics.StartupWindowSeconds, 1, 600},
		{"dashboard.session_ttl_seconds", s.Dashboard.SessionTTLSeconds, 1, 30 * 86400},
	} {
		if limit.value < limit.min || limit.value > limit.max {
			return Config{}, fmt.Errorf("%s must be between %d and %d", limit.key, limit.min, limit.max)
		}
	}
	zone, err := time.LoadLocation(s.Analytics.TimeZone)
	if err != nil || s.Analytics.TimeZone == "" {
		return Config{}, errors.New("analytics.time_zone must be a valid time zone such as Asia/Manila or UTC")
	}

	dir := s.Dashboard.Dir
	if strings.TrimSpace(dir) == "" || strings.ContainsRune(dir, 0) {
		return Config{}, errors.New("dashboard.dir must be a valid non-empty directory path")
	}
	if !filepath.IsAbs(dir) {
		if filepath.VolumeName(dir) != "" {
			return Config{}, errors.New("dashboard.dir must not be a drive-relative path")
		}
		dir = filepath.Join(dashboardBase, dir)
	}
	return Config{
		Addr: s.Server.Addr, MongoURI: s.MongoDB.URI, Database: s.MongoDB.Database,
		Environment: s.Server.Environment, DashboardDir: filepath.Clean(dir),
		AdminUser: s.Dashboard.AdminUser, AdminPasswordHash: hash,
		IngestToken: s.Ingest.Token, Games: games,
		BatchMax: int(s.Ingest.MaxBatch), BodyMax: int(s.Ingest.MaxBodyBytes), PropertiesMax: int(s.Ingest.MaxPropertiesBytes),
		Concurrent: int(s.Server.Concurrency), TTLSeconds: int32(s.MongoDB.TTLDays * 86400),
		Timeout:  time.Duration(s.Server.TimeoutSeconds) * time.Second,
		MaxRange: time.Duration(s.Analytics.QueryMaxDays) * 24 * time.Hour, Zone: zone,
		SessionTTL:    time.Duration(s.Dashboard.SessionTTLSeconds) * time.Second,
		StartupWindow: time.Duration(s.Analytics.StartupWindowSeconds) * time.Second,
	}, nil
}
