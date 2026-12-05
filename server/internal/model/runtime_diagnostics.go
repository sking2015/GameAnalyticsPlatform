package model

import (
	"encoding/json"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"

	"go.mongodb.org/mongo-driver/v2/bson"
)

var diagnosticLimits = map[string]int{
	"sanitized_message": 512, "stack_trace": 4096, "error_fingerprint": 128,
	"error_name": 128, "bundle_name": 128, "asset_path": 512, "asset_type": 128,
	"source_file": 512, "scene": 128, "line_number": 0, "column_number": 0, "level": 0, "wave": 0,
}

var sdkFingerprintPattern = regexp.MustCompile(`^gap1-[0-9a-f]{16}$`)

var (
	diagnosticSensitive = regexp.MustCompile(`(?i)\b(authorization|cookies?|((access|refresh|id|auth)[_ -]?)?token|password|passwd|secret|credentials?|nickname|email|phone(number)?|player[_ -]?save|save[_ -]?data|login[_ -]?(code|ticket)|session[_ -]?id|user[_ -]?id|anonymous[_ -]?id|api[_ -]?key)\b\s*["']?\s*[:=]|\b(bearer|basic)\s+\S+|[\w.+-]+@[\w.-]+\.[a-z]{2,}|(\+?\d[ ().-]*){7,}\d|[\w-]{16,}\.[\w-]{16,}\.[\w-]{16,}`)
	diagnosticURL       = regexp.MustCompile(`(?i)[a-z][a-z\d+.-]*://|//[\w@.-]|\S[?&][^\s=]*=|(^|\s)(data|javascript):`)
	diagnosticLocal     = regexp.MustCompile(`(?i)\b[a-z]:\\|/(home|users|private|data)/`)
	diagnosticPath      = regexp.MustCompile(`^[\p{L}\p{N}\p{M}_@.+~-]+(/[\p{L}\p{N}\p{M}_@.+~-]+)*$`)
	diagnosticFrame     = regexp.MustCompile(`^([^:]+):([0-9]{1,9})(?::([0-9]{1,9}))?$`)
	diagnosticLabel     = regexp.MustCompile(`^[\p{L}\p{N}\p{M}_.-]+$`)
	fingerprintPattern  = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,128}$`)
	diagnosticMarkup    = regexp.MustCompile(`(?i)<\s*/?\s*[a-z!][^>]*>`)
	secretPropertyName  = regexp.MustCompile(`[^a-z0-9]+`)
	secretProperty      = regexp.MustCompile(`^(authorization|proxyauthorization|setcookie|cookies?|.*token|password|passwd|secret|logincredentials?|credentials?|nickname|email(address)?|phone(number)?|mobile(number)?|playersave(data)?|savedata|login(code|ticket)|apikey|sessionid|userid|anonymousid|accesskey)$`)
)

// RemoveRuntimeSecrets removes recognized private transport and player fields from
// custom runtime properties, including when they are nested in a host payload.
func RemoveRuntimeSecrets(props bson.M) {
	cleanRuntimeMap(props, 0)
}

func cleanRuntimeValue(value any, depth int) {
	// Normalization enforces the same depth bound after optional fields are cleaned.
	if depth > 20 {
		return
	}
	switch v := value.(type) {
	case bson.M:
		cleanRuntimeMap(v, depth)
	case map[string]any:
		cleanRuntimeMap(v, depth)
	case bson.D:
		// BSON decodes historical nested documents as bson.D inside properties.
		for i := range v {
			if privateProperty(v[i].Key) {
				v[i].Value = nil
			} else {
				cleanRuntimeValue(v[i].Value, depth+1)
			}
		}
	case bson.A:
		for _, item := range v {
			cleanRuntimeValue(item, depth+1)
		}
	case []any:
		for _, item := range v {
			cleanRuntimeValue(item, depth+1)
		}
	}
}

func privateProperty(key string) bool {
	return secretProperty.MatchString(secretPropertyName.ReplaceAllString(strings.ToLower(key), ""))
}

func cleanRuntimeMap(props map[string]any, depth int) {
	for key, item := range props {
		if privateProperty(key) {
			delete(props, key)
		} else {
			cleanRuntimeValue(item, depth+1)
		}
	}
}

func ValidFingerprint(value string) bool {
	// A numeric run in a canonical SDK hash can look like a phone number.
	return sdkFingerprintPattern.MatchString(value) ||
		(value != "legacy" && fingerprintPattern.MatchString(value) && !diagnosticSensitive.MatchString(value))
}

func safeDiagnosticText(text string) bool {
	return !strings.ContainsFunc(text, func(r rune) bool {
		return unicode.IsControl(r) && r != '\t' && r != '\r' && r != '\n' || unicode.Is(unicode.Cf, r)
	}) &&
		!diagnosticSensitive.MatchString(text) && !diagnosticURL.MatchString(text) && !diagnosticLocal.MatchString(text)
}

func safeDiagnosticPath(path string) bool {
	return len(path) <= 512 && diagnosticPath.MatchString(path) &&
		!strings.Contains("/"+path+"/", "/../") && !strings.Contains("/"+path+"/", "/./") && safeDiagnosticText(path)
}

func clipDiagnostic(text string, limit int) string {
	if len(text) > limit {
		cut := limit
		for !utf8.RuneStart(text[cut]) {
			cut--
		}
		text = text[:cut]
	}
	return strings.TrimSpace(text)
}

func cleanStack(text string) string {
	var lines []string
	size := 0
	for _, line := range strings.Split(text, "\n") {
		line = strings.TrimSpace(line)
		frame := diagnosticFrame.FindStringSubmatch(line)
		if len(frame) == 0 || !safeDiagnosticPath(frame[1]) {
			continue
		}
		if size+len(line) > 4096 {
			break
		}
		lines = append(lines, line)
		size += len(line) + 1
		if len(lines) == 12 {
			break
		}
	}
	return strings.Join(lines, "\n")
}

// CleanRuntimeDiagnostics is used before normalization on write and on historical diagnostic reads.
func CleanRuntimeDiagnostics(props bson.M) {
	for key, limit := range diagnosticLimits {
		value, present := props[key]
		if !present {
			continue
		}
		delete(props, key)
		if limit == 0 {
			var n int64 = -1
			switch number := value.(type) {
			case json.Number:
				var err error
				n, err = number.Int64()
				if err != nil {
					continue
				}
			case int64:
				n = number
			case int32:
				n = int64(number)
			}
			if n >= 0 && n <= 9007199254740991 && (key != "level" || n > 0) {
				props[key] = n
			}
			continue
		}
		text, ok := value.(string)
		if !ok || len(text) > 32768 {
			continue
		}
		text = strings.TrimSpace(text)
		switch key {
		case "stack_trace":
			text = cleanStack(text)
		case "error_fingerprint":
			if !ValidFingerprint(text) {
				continue
			}
		case "asset_path", "source_file":
			if !safeDiagnosticPath(text) {
				continue
			}
		case "sanitized_message":
			if !safeDiagnosticText(text) || strings.ContainsAny(text, "{}") || diagnosticMarkup.MatchString(text) {
				continue
			}
			text = clipDiagnostic(strings.Join(strings.Fields(text), " "), limit)
		default:
			if len(text) > limit || !diagnosticLabel.MatchString(text) || !safeDiagnosticText(text) {
				continue
			}
		}
		if text != "" {
			props[key] = text
		}
	}
}

func dropRuntimeDiagnostics(props bson.M) {
	for key := range diagnosticLimits {
		delete(props, key)
	}
}
