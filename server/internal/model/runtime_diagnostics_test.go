package model

import (
	"testing"

	"go.mongodb.org/mongo-driver/v2/bson"
)

func TestCleanRuntimeDiagnosticsFingerprint(t *testing.T) {
	const stack = "user-script/985:2:679"
	for _, tc := range []struct {
		name, fingerprint string
		keep              bool
	}{
		{"SDK hash mistaken for phone number", "gap1-82565308278719fc", true},
		{"compatible custom fingerprint", "gap1-asset", true},
		{"phone number in custom fingerprint", "report-13800138000", false},
		{"phone number with SDK prefix", "gap1-13800138000", false},
		{"non-hexadecimal suffix", "gap1-82565308278719fz", false},
		{"reserved fallback", "legacy", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			props := bson.M{"error_fingerprint": tc.fingerprint, "stack_trace": stack}
			CleanRuntimeDiagnostics(props)
			got, present := props["error_fingerprint"]
			if present != tc.keep || present && got != tc.fingerprint {
				t.Errorf("error_fingerprint = %v, present = %t, want retained = %t", got, present, tc.keep)
			}
			if got := props["stack_trace"]; got != stack {
				t.Errorf("stack_trace = %q, want %q", got, stack)
			}
		})
	}
}
