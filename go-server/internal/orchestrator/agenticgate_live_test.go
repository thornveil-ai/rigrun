// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import (
	"context"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/discovery"
)

// Live proof that the gate says READY on the machine it was built for, and
// that the round-trip is what makes it say so.
//
// Skipped unless RIGRUN_LIVE_GATE=1, because it needs the rig up and issues
// real completions:
//
//	RIGRUN_LIVE_GATE=1 RIGRUN_LIVE_GATE_HOST=http://100.64.0.1:8087 \
//	go test ./internal/orchestrator/ -run TestLiveAgenticGate -v -timeout 5m
//
// RIGRUN_LIVE_GATE_HOST may be repeated as a comma-separated list; each entry
// is a full base URL, because that is what a configured endpoint is.
//
// Why this exists rather than trusting the scripted tests: every failure the
// design document records was invisible to scripted tests. The proxy on :8090
// advertises three models and answers 502 for all of them; two of the three
// real models return content:"" at a small budget and look dead. Only a
// round-trip against the actual box distinguishes those from working models.
func TestLiveAgenticGate(t *testing.T) {
	if os.Getenv("RIGRUN_LIVE_GATE") != "1" {
		t.Skip("set RIGRUN_LIVE_GATE=1 to probe the real rig")
	}
	raw := strings.TrimSpace(os.Getenv("RIGRUN_LIVE_GATE_HOST"))
	if raw == "" {
		t.Fatal("set RIGRUN_LIVE_GATE_HOST to one or more comma-separated base URLs")
	}
	var configured []string
	for _, h := range strings.Split(raw, ",") {
		if h = strings.TrimSpace(h); h != "" {
			configured = append(configured, h)
		}
	}

	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Minute)
	defer cancel()

	results, skipped := discovery.Sweep(ctx, discovery.SweepOptions{Configured: configured})
	for _, sk := range skipped {
		t.Logf("  not swept: %s — %s", sk.Source, sk.Reason)
	}

	models := ModelsFromProbeResults(results)
	for _, m := range models {
		t.Logf("  %-34s %-20s answered=%v via=%-9s %dms",
			m.Endpoint, m.ID, m.Answered, m.ContentField, m.CompletionMS)
	}

	gate := EvaluateAgenticGate(models, CloudPosture{}, architectConfigured(), time.Now().UTC())
	t.Logf("\n%s", gate.Summary())

	if !gate.Ready {
		t.Fatalf("the reference rig is NOT READY; %d distinct models answered", gate.Distinct)
	}

	// The reason on a refusal is the whole value of the line (§3.2). If nothing
	// was refused this run, there is nothing to check — the proxy being fixed
	// is not this test's business.
	for _, m := range gate.NotOffered {
		if strings.TrimSpace(m.Reason) == "" {
			t.Errorf("%s %s was refused with no reason recorded", m.Endpoint, m.ID)
		}
	}

	used := map[string]bool{}
	for _, r := range gate.Roles {
		if r.Role == "tester" {
			continue
		}
		if used[r.Model] {
			t.Errorf("role %s reuses model %q on a live rig with %d distinct models", r.Role, r.Model, gate.Distinct)
		}
		used[r.Model] = true
	}
}
