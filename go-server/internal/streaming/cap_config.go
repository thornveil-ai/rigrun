// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package streaming

import (
	"fmt"
	"os"
	"sort"
	"strconv"
	"strings"
	"time"
)

// CONCURRENT STREAM CAP CONFIGURATION
//
// P1-8. The registry was constructed with WithMaxPerUser available and no
// caller, so every deployment ran on the compiled-in DefaultMaxConcurrentStreams
// and an operator had no way to see the number, let alone change it, without
// reading source. A limit nobody can find is a limit nobody can operate.
//
// This mirrors RIGRUN_SESSION_TIMEOUT in internal/server/session_timeout.go:
// one environment variable, validated, refused rather than clamped when it is
// out of range, and reported at startup with its source so the log says which
// number is in force and where it came from.

const (
	// MaxPerUserEnv overrides the per-user concurrent stream cap.
	// Documented in config.example.toml under [streaming].
	MaxPerUserEnv = "RIGRUN_MAX_CONCURRENT_STREAMS"

	// MinConfiguredMaxPerUser is 1: a cap of zero would refuse every stream,
	// which is indistinguishable from the server being broken.
	MinConfiguredMaxPerUser = 1

	// MaxConfiguredMaxPerUser bounds the value so a typo (a pasted port
	// number, say) cannot silently disable the control it configures.
	MaxConfiguredMaxPerUser = 1000
)

// ResolveMaxPerUser reports the configured per-user concurrent stream cap and
// where it came from.
//
// An unparseable or out-of-range value is an error, never a fall back to the
// default: a resource control quietly replaced with a different number is the
// failure mode this whole ledger is about.
func ResolveMaxPerUser() (int, string, error) {
	raw := strings.TrimSpace(os.Getenv(MaxPerUserEnv))
	if raw == "" {
		return DefaultMaxConcurrentStreams, "default", nil
	}

	n, err := strconv.Atoi(raw)
	if err != nil {
		return 0, "", fmt.Errorf("%s=%q is not a whole number of streams", MaxPerUserEnv, raw)
	}
	if n < MinConfiguredMaxPerUser || n > MaxConfiguredMaxPerUser {
		return 0, "", fmt.Errorf("%s=%d is outside the supported range %d-%d",
			MaxPerUserEnv, n, MinConfiguredMaxPerUser, MaxConfiguredMaxPerUser)
	}
	return n, MaxPerUserEnv, nil
}

// MaxPerUser reports the cap this registry enforces, so an operator can read
// back the number in force instead of inferring it from a refusal.
func (r *StreamRegistry) MaxPerUser() int {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.maxPerUser
}

// IdleTimeoutSeconds and MaxDurationSeconds report the reaping thresholds the
// cleanup goroutine applies, for the same reason.
func (r *StreamRegistry) IdleTimeoutSeconds() int {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return int(r.idleTimeout.Seconds())
}

// MaxDurationSeconds reports the maximum lifetime of a single stream.
func (r *StreamRegistry) MaxDurationSeconds() int {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return int(r.maxDuration.Seconds())
}

// StreamInfo is a point-in-time copy of one tracked stream, safe to hand to a
// caller outside this package. The live *StreamEntry is not: its fields are
// mutated under its own mutex by the streaming goroutine.
type StreamInfo struct {
	ID         string
	UserID     string
	State      string
	CreatedAt  time.Time
	LastActive time.Time
}

// SnapshotForUser returns the active streams belonging to userID.
func (r *StreamRegistry) SnapshotForUser(userID string) []StreamInfo {
	r.mu.RLock()
	defer r.mu.RUnlock()

	var out []StreamInfo
	for _, entry := range r.streams {
		if entry.UserID != userID {
			continue
		}
		entry.mu.Lock()
		if entry.isActive() {
			out = append(out, StreamInfo{
				ID:         entry.ID,
				UserID:     entry.UserID,
				State:      string(entry.State),
				CreatedAt:  entry.CreatedAt,
				LastActive: entry.LastActive,
			})
		}
		entry.mu.Unlock()
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt.Before(out[j].CreatedAt) })
	return out
}
