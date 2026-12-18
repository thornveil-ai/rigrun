// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"crypto/rand"
	"encoding/hex"
)

// ARTIFACT NONCE GENERATION (Phase 9.0 hardening, 2026-06-12)
//
// A per-request artifact nonce is injected into the system prompt for each
// chat-completion turn. The artifact parser requires open tags to carry this
// nonce. User-pasted content cannot know the nonce, so echoed-back artifact
// markers fail validation as "dead markers" — separating "parser confused"
// (impossible under the hardened parser) from "model persuaded" (a 5-layer
// proxy policy question, not a parsing bug).
//
// See:
//   - artifact_parser.go for the validation logic
//   - artifact_parser_test.go::TestParser_AttackClass_WrongNonce_Rejected for
//     the injection scenario covered

// artifactNonceLen is the byte length of the per-request nonce. 16 bytes →
// 32 hex chars → 128 bits of entropy. Sufficient against any practical
// guessing attack within a single turn's window.
const artifactNonceLen = 16

// generateArtifactNonce returns a fresh per-request nonce. Panics only on
// crypto/rand failure, which is treated as unrecoverable per Go convention.
func generateArtifactNonce() string {
	buf := make([]byte, artifactNonceLen)
	if _, err := rand.Read(buf); err != nil {
		// crypto/rand failures are unrecoverable; we cannot safely continue
		// without a fresh nonce because the artifact parser would otherwise
		// accept tags with any nonce value.
		panic("artifact nonce generation failed: " + err.Error())
	}
	return hex.EncodeToString(buf)
}
