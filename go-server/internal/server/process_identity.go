// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"crypto/rand"
	"encoding/hex"
	"log"
	"sync"
	"time"
)

// PROCESS IDENTITY ON /health
//
// FINISH.md P2-2523. A standalone server gave its client no way to tell a
// RESTART from an ordinary token expiry, and the one signal that would was
// unadvertised.
//
// Measured on two real processes: after a restart the old access token gets
// `authentication:invalid` with "Access token is invalid or expired", and the
// refresh gets `authentication:refresh_expired`. Both are byte-identical to an
// ordinary aged-out session -- in which case refresh WOULD have worked -- so
// the client's correct action, a full re-login, was reachable only by trying
// refresh, failing, and guessing.
//
// /health is the obvious place to say it and did not: a live payload carried
// version, ollama_status, chat_backend, sandbox and rolling_alias, and no
// process identity of any kind. /.well-known/jwks.json DOES mint a new `kid`
// on every start and is unauthenticated, so the fact a client needs already
// existed -- but nothing NAMED it as a signal, and a client is not entitled to
// infer server lifecycle from a key-rotation detail of the signing subsystem.
//
// macOS is the deployment that has only this path: the release ships no
// desktop app there at all.

// ProcessIdentity names the server PROCESS a response came from.
type ProcessIdentity struct {
	// BootID is a fresh random value minted once per process. Two responses
	// carrying different boot ids came from different processes, full stop --
	// which is exactly the fact a client needs in order to choose re-login
	// over refresh.
	//
	// EMPTY when the system entropy source failed. That is a visible gap; a
	// clock-derived substitute would be a fabricated identifier that looks
	// random and is not, which is the trap LoggingMiddleware's request id
	// already refuses under P0-260. StartedAt below still distinguishes the
	// restart on its own, so an empty BootID degrades rather than blinds.
	BootID string `json:"boot_id"`

	// StartedAt is when this process came up, RFC 3339. A second, independent
	// way to see a restart, and the one that survives an entropy failure.
	StartedAt string `json:"started_at"`

	// UptimeSeconds is how long this process has been up. Derived, not stored:
	// a client reading a clock it does not share can still compare this.
	UptimeSeconds int64 `json:"uptime_seconds"`
}

var (
	processIdentityOnce sync.Once
	processBootID       string
	processStartedAt    time.Time
)

// ProcessBootID returns this process's boot id, minting it on first use.
//
// Package-level and once-per-PROCESS rather than once per Server: the question
// it answers is "is this the same process I was talking to", and two Servers
// constructed in one process are the same process. A per-Server id would make
// an in-process test disagree with the thing it is testing.
func ProcessBootID() string {
	processIdentityOnce.Do(mintProcessIdentity)
	return processBootID
}

// ProcessStartedAt returns when this process minted its identity.
func ProcessStartedAt() time.Time {
	processIdentityOnce.Do(mintProcessIdentity)
	return processStartedAt
}

func mintProcessIdentity() {
	processStartedAt = time.Now()
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		// See BootID above: no substitute. The gap is reported once, here,
		// rather than on every /health.
		log.Printf("PROCESS_BOOT_ID_UNAVAILABLE | %v | /health will publish an empty boot_id; "+
			"clients must fall back to started_at to detect a restart", err)
		return
	}
	processBootID = hex.EncodeToString(b)
}

// processIdentity builds the block /health publishes.
func processIdentity() ProcessIdentity {
	started := ProcessStartedAt()
	return ProcessIdentity{
		BootID:        ProcessBootID(),
		StartedAt:     started.UTC().Format(time.RFC3339),
		UptimeSeconds: int64(time.Since(started).Seconds()),
	}
}
