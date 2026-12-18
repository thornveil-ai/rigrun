// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import (
	"context"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/backend"
)

// Live smoke test against the real three-model stack.
//
// Skipped unless RIGRUN_LIVE_STACK=1, because it needs the rig up and takes
// minutes. It exists because the scripted tests above prove the control flow
// and prove nothing at all about whether real models return parseable JSON in
// the shape the prompts ask for — which is the part that actually breaks.
//
//	RIGRUN_LIVE_STACK=1 \
//	RIGRUN_ROLE_CODER_URL=http://100.64.0.1:8087 \
//	RIGRUN_ROLE_CODER_MODEL=qwen3.8-27b \
//	RIGRUN_ROLE_VERIFIER_URL=http://100.64.0.1:8088 \
//	RIGRUN_ROLE_VERIFIER_MODEL=muse-glimmer-30b \
//	RIGRUN_ROLE_BREAKER_URL=http://100.64.0.1:8089 \
//	RIGRUN_ROLE_BREAKER_MODEL=gemma4-26b-a4b \
//	RIGRUN_ARCHITECT_URL=... RIGRUN_ARCHITECT_MODEL=... [RIGRUN_ARCHITECT_KEY=...] \
//	go test ./internal/orchestrator/ -run TestLive -v -timeout 30m
func TestLiveStack(t *testing.T) {
	if os.Getenv("RIGRUN_LIVE_STACK") != "1" {
		t.Skip("set RIGRUN_LIVE_STACK=1 to run against the real stack")
	}

	reg := backend.RoleRegistryFromEnv()
	if !reg.Complete() {
		t.Fatalf("incomplete role registry from env; configured: %+v", reg.List())
	}

	arch := Endpoint{
		BaseURL: os.Getenv("RIGRUN_ARCHITECT_URL"),
		Model:   os.Getenv("RIGRUN_ARCHITECT_MODEL"),
		APIKey:  os.Getenv("RIGRUN_ARCHITECT_KEY"),
		Referer: "https://rigrun.local",
		Title:   "RigRun Orchestrator",
	}

	runner, err := NewRunner(NewClient(12*time.Minute), Config{
		Architect:   arch,
		Roles:       reg,
		MaxAttempts: 2,
	})
	if err != nil {
		t.Fatalf("NewRunner: %v", err)
	}
	runner.OnEvent = func(e Event) {
		t.Logf("[%-10s] task=%-4s attempt=%d %s (%v)", e.Kind, e.TaskID, e.Attempt, e.Message, e.Latency.Round(time.Millisecond))
	}

	goal := os.Getenv("RIGRUN_LIVE_GOAL")
	if goal == "" {
		goal = "Write a Go function ParseDuration(s string) (time.Duration, error) that accepts " +
			"only strings of the form <integer><unit> where unit is one of s, m, h. " +
			"Reject empty input, missing unit, negative values, and unknown units with a descriptive error."
	}

	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Minute)
	defer cancel()

	res, err := runner.Run(ctx, goal, "Go 1.22, standard library only.")
	if err != nil {
		t.Fatalf("Run: %v", err)
	}

	t.Logf("plan: %d tasks in %v", len(res.Plan.Tasks), res.Duration.Round(time.Second))
	for _, tr := range res.Results {
		t.Logf("  %-4s %-12s attempts=%d %s", tr.Task.ID, tr.Status, len(tr.Attempts), tr.Task.Title)
		if tr.Err != "" {
			t.Logf("       error: %s", tr.Err)
		}
		for _, a := range tr.Attempts {
			if a.Verdict != nil {
				for _, c := range a.Verdict.Criteria {
					t.Logf("       [%d] %s met=%v — %s", a.N, c.ID, c.Met, c.Why)
				}
			}
			if a.Attacks != nil {
				for _, atk := range a.Attacks.Attacks {
					t.Logf("       [%d] ATTACK %s: %s → %s", a.N, atk.Severity, atk.Input, atk.Actual)
				}
			}
		}
	}

	// The assertion is deliberately weak: real models are non-deterministic and
	// the point of this test is that the PIPELINE works — every role answered
	// and every response parsed. Whether a given task passes review is a
	// property of the models, not of this code.
	for _, tr := range res.Results {
		if tr.Status == StatusFailed {
			t.Errorf("task %s failed the pipeline (not review): %s", tr.Task.ID, tr.Err)
		}
	}
}

// P0-135, against the box the row was measured on.
//
// DiscoverModels is the function auto-setup and Settings' "Detect my models"
// call. It used to treat GET /v1/models as truth with a 1.5s budget; the rig
// has an endpoint at :8090 that advertises `local` and `llama4-maverick`
// (twice), serves NONE of them, and takes about sixteen seconds to say so. The
// old implementation therefore had two ways to be wrong about that one port,
// and its port list already covered 8087-8089, so it would have found the real
// models too — mixed in with three that answer 502.
//
// This asserts the outcome on the real hardware: the three that answer are
// offered, everything :8090 advertises is reported dead rather than offered,
// and the duplicate id does not become two entries.
//
//	RIGRUN_LIVE_GATE=1 RIGRUN_LIVE_GATE_HOST=http://100.64.0.1:8087,... \
//	go test ./internal/orchestrator/ -run TestLiveDiscoverModels -v -count=1 -timeout 10m
func TestLiveDiscoverModels(t *testing.T) {
	if os.Getenv("RIGRUN_LIVE_GATE") != "1" {
		t.Skip("set RIGRUN_LIVE_GATE=1 to run against the real stack")
	}
	hosts := strings.Split(os.Getenv("RIGRUN_LIVE_GATE_HOST"), ",")
	if len(hosts) == 0 || strings.TrimSpace(hosts[0]) == "" {
		t.Skip("set RIGRUN_LIVE_GATE_HOST to a comma-separated list of base URLs")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Minute)
	defer cancel()
	found := DiscoverModels(ctx, hosts)

	for _, d := range found {
		t.Logf("  %-38s offers=%v", d.BaseURL, d.Models)
		for _, dead := range d.AdvertisedButDead {
			t.Logf("  %-38s DEAD %s — %s", d.BaseURL, dead.ID, dead.Reason)
		}
	}

	for _, d := range found {
		if len(d.Models) == 0 {
			continue
		}
		// Nothing an endpoint failed to serve may also appear as an offer. The
		// two lists are answers to different questions and an id in both means
		// the round-trip is not what decided.
		for _, dead := range d.AdvertisedButDead {
			for _, offered := range d.Models {
				if strings.EqualFold(dead.ID, offered) {
					t.Errorf("%s offers %q and also reports it dead", d.BaseURL, offered)
				}
			}
		}
		seen := map[string]bool{}
		for _, m := range d.Models {
			if seen[m] {
				t.Errorf("%s offers %q twice; /v1/models on the reference proxy "+
					"returns a duplicate id and collapsing it silently hides an upstream defect", d.BaseURL, m)
			}
			seen[m] = true
		}
	}

	// The endpoints that answered must be assignable, and the dead one must not
	// contribute a role. Asserted through AssignRoles because that is what
	// auto-setup does with this result.
	roles := AssignRoles(found)
	if len(roles) == 0 {
		t.Fatalf("no roles assigned from %d discovered endpoints; the rig has three "+
			"models that answer", len(found))
	}
	for _, r := range roles {
		t.Logf("  %-10s %s @ %s", r.Role, r.Model, r.BaseURL)
		for _, d := range found {
			if d.BaseURL != r.BaseURL {
				continue
			}
			for _, dead := range d.AdvertisedButDead {
				if strings.EqualFold(dead.ID, r.Model) {
					t.Errorf("role %s was assigned %q, which %s advertised and could not serve",
						r.Role, r.Model, d.BaseURL)
				}
			}
		}
	}
}
