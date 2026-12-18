// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"net/http"

	"github.com/thornveil-ai/rigrun/internal/detect"
)

// HARDWARE ENDPOINT
//
// P0-134: the backend already detected the GPU correctly and said so in its own
// log — "detected AMD Radeon RX 9070 XT (16 GB VRAM) — Elite mode ENABLED" —
// while the desktop, which had no way to ask, ran a second, worse detector and
// told the user they had 8 GB. The fix is not a better second detector. It is
// this route, plus the deletion of the other one.
//
// Design doc §2 rule 5: "Ask the component that knows. Detection lives in
// exactly one place, server-side."

// handleSystemHardware returns the machine's detected hardware.
//
// GET /v1/system/hardware  (and /api/v1/system/hardware)
//
// Always 200. Detection failure is a described state in the body, not a status
// code: a client that has to branch on both a 503 and a `vram_known:false`
// will eventually branch on only one of them, and the one it forgets is the
// one that renders a guess as a measurement.
func (s *Server) handleSystemHardware(w http.ResponseWriter, r *http.Request) {
	s.writeJSON(w, http.StatusOK, detect.GetHardwareReport(r.Context()))
}
