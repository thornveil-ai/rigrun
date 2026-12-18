// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/sandbox"
)

func closedLoopbackDockerHostForTest(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("reserve loopback port: %v", err)
	}
	addr := ln.Addr().String()
	_ = ln.Close()
	return "tcp://" + addr
}

// ---------------------------------------------------------------------------
// FINISH.md P0-432 — /health PUBLISHED A BOOT-TIME MEASUREMENT AS A STANDING
// FACT, AND HAD NO WAY TO SAY IT DID NOT KNOW.
// ---------------------------------------------------------------------------
//
// Wave 52 put an honest `sandbox` block on /health. The lane that built it
// named its own risk, and this is that risk closed:
//
//	"IsAvailable() is computed once at process start and never refreshed
//	 (manager.go:68). The coherence test cannot catch it because both halves
//	 read the same stale bit, which is exactly why they agree."
//
// Two things follow that the row did not separate, and they need different
// fixes:
//
//  1. THE READING WAS NEVER RETAKEN. Fixed in internal/sandbox: the reading
//     carries when it was taken, is refreshed single-flight off the caller's
//     path once stale, and is not offered at all past its horizon.
//
//  2. `isolated` IS A PREDICTION AND WAS TYPED AS A FACT. It describes an
//     execution that has not happened, so NO refresh rate can make it true —
//     the daemon can stop between the poll and the run. This is the argument
//     against taking the proposed TTL as the whole fix: a fresher wrong answer
//     is a more BELIEVABLE wrong answer, which was the building lane's own
//     objection. So the age travels with the bit, and where there is no
//     current reading the answer is null.
//
// WHAT THE BRIEF SAID THAT IS NO LONGER TRUE: "execution silently falls to the
// host". It falls to the host and it is not silent. Wave 52's own work typed
// `isolation` onto /v1/codegen/execute and every codegen SSE event, and
// processCodegenBlockViaSandbox emits a `codegen.isolation` DOWNGRADE event the
// moment a container fails to start. The per-execution REPORT is correct even
// when the cached bit is wrong. It is the /health PREDICTION that was not.
// ---------------------------------------------------------------------------

func TestP0432TheFourPostures(t *testing.T) {
	cases := []struct {
		name string

		wired      bool
		available  bool
		measuredAt time.Time

		wantStatus   string
		wantIsolated *bool // nil means the JSON must carry null
		wantAge      bool
		why          string
	}{
		{
			name:         "no container backend wired: not_configured, isolated FALSE",
			wired:        false,
			wantStatus:   "not_configured",
			wantIsolated: boolPtr(false),
			wantAge:      false,
			why:          "there is no backend to be uncertain about, so this is a claim and not an unknown",
		},
		{
			name:         "wired, reachable, fresh: ok, isolated TRUE, with an age",
			wired:        true,
			available:    true,
			measuredAt:   time.Now(),
			wantStatus:   "ok",
			wantIsolated: boolPtr(true),
			wantAge:      true,
			why:          "the only state in which this server says code is isolated, and it says how old the reading is",
		},
		{
			name:         "wired, unreachable, fresh: unavailable, isolated FALSE, with an age",
			wired:        true,
			available:    false,
			measuredAt:   time.Now(),
			wantStatus:   "unavailable",
			wantIsolated: boolPtr(false),
			wantAge:      true,
			why:          "observed on this box: the Docker CLI is installed and the daemon is not running",
		},
		{
			name:         "THE ROW, stale TRUE: unknown, isolated NULL, with an age",
			wired:        true,
			available:    true,
			measuredAt:   time.Now().Add(-2 * sandbox.AvailabilityUnknownAfter),
			wantStatus:   "unknown",
			wantIsolated: nil,
			wantAge:      true,
			why: "started with Docker up, daemon stopped long ago. Republishing true would be " +
				"publishing a fact about a time that has passed; publishing false would be inventing " +
				"a refusal. The age is still published, because the age is what shows why.",
		},
		{
			name:         "stale FALSE is also unknown, not a standing refusal",
			wired:        true,
			available:    false,
			measuredAt:   time.Now().Add(-2 * sandbox.AvailabilityUnknownAfter),
			wantStatus:   "unknown",
			wantIsolated: nil,
			wantAge:      true,
			why: "the half nobody had filed: started WITHOUT Docker, user then started it. An " +
				"expired false is no more current than an expired true, and treating it as a " +
				"standing 'no' is what made 'install Docker' silently mean 'then restart RigRun'.",
		},
		{
			name:         "wired but never pinged: unknown, isolated NULL, NO age",
			wired:        true,
			measuredAt:   time.Time{},
			wantStatus:   "unknown",
			wantIsolated: nil,
			wantAge:      false,
			why:          "there is no reading, so there is nothing for an age to be the age of",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := sandboxIsolationPosture(tc.wired, tc.available, tc.measuredAt)

			if got.Status != tc.wantStatus {
				t.Fatalf("status = %q, want %q\nwhy: %s", got.Status, tc.wantStatus, tc.why)
			}

			switch {
			case tc.wantIsolated == nil && got.Isolated != nil:
				t.Errorf("isolated = %v, want null. An unknown isolation state is UNKNOWN — not "+
					"true, not false.\nwhy: %s", *got.Isolated, tc.why)
			case tc.wantIsolated != nil && got.Isolated == nil:
				t.Errorf("isolated = null, want %v\nwhy: %s", *tc.wantIsolated, tc.why)
			case tc.wantIsolated != nil && *got.Isolated != *tc.wantIsolated:
				t.Errorf("isolated = %v, want %v\nwhy: %s", *got.Isolated, *tc.wantIsolated, tc.why)
			}

			if tc.wantAge && got.MeasuredAgeSeconds == nil {
				t.Errorf("measured_age_seconds is null, but there IS a reading to age. A bit without "+
					"an age cannot be told apart from a fact.\nwhy: %s", tc.why)
			}
			if !tc.wantAge && got.MeasuredAgeSeconds != nil {
				t.Errorf("measured_age_seconds = %d with nothing behind it to be the age of",
					*got.MeasuredAgeSeconds)
			}

			// Every non-ok posture explains itself in the product's own words,
			// and never with a third party's stderr or a terminal instruction
			// (P0-194).
			if got.Status != "ok" && strings.TrimSpace(got.Reason) == "" {
				t.Errorf("status %q carries no reason", got.Status)
			}
			for _, homework := range []string{"docker run", "docker info", "http://", "https://", "terminal", `\\.\pipe`} {
				if strings.Contains(strings.ToLower(got.Reason), strings.ToLower(homework)) {
					t.Errorf("the reason hands the user homework or a third party's error text (%q): %s",
						homework, got.Reason)
				}
			}
		})
	}
}

// TestP0432IsolatedSerialisesAsNullNotAsAbsent.
//
// The rule is already written down one file over, in codegen_handler.go's
// P0-352 comment: a fact conveyed by the ABSENCE of a key cannot be told apart
// from a backend that does not know the key exists. So `isolated` is a pointer
// WITHOUT omitempty, and an unknown is an explicit null on the wire.
func TestP0432IsolatedSerialisesAsNullNotAsAbsent(t *testing.T) {
	h := sandboxIsolationPosture(true, true, time.Now().Add(-2*sandbox.AvailabilityUnknownAfter))
	raw, err := json.Marshal(h)
	if err != nil {
		t.Fatalf("COULD NOT CHECK: SandboxHealth will not marshal: %v", err)
	}
	var m map[string]json.RawMessage
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatalf("COULD NOT CHECK: %v", err)
	}
	v, present := m["isolated"]
	if !present {
		t.Fatalf("the `isolated` key is ABSENT. A client cannot tell that from a backend too old to "+
			"know the key exists; an explicit null says 'this server tracks isolation and has no "+
			"current reading'.\nbody: %s", raw)
	}
	if string(v) != "null" {
		t.Fatalf("isolated = %s, want null for an expired reading\nbody: %s", v, raw)
	}
	if _, present := m["measured_age_seconds"]; !present {
		t.Fatalf("measured_age_seconds is absent; it is what makes the null legible\nbody: %s", raw)
	}
}

// TestP0432HealthCarriesTheReadingEndToEnd drives the real GET /health rather
// than the helper, so the wiring is measured and not assumed.
//
// T9: Point DOCKER_HOST at a deterministic closed loopback port so this test
// exercises the real sandbox.NewManager -> probeDocker -> /health path without
// depending on whether the host machine's Docker Desktop daemon is running,
// stopped, or hung.
func TestP0432HealthCarriesTheReadingEndToEnd(t *testing.T) {
	t.Setenv("DOCKER_HOST", closedLoopbackDockerHostForTest(t))

	srv := NewServer(0)
	srv.sandboxManager = sandbox.NewManager(sandbox.DefaultManagerConfig())
	t.Cleanup(srv.sandboxManager.Cleanup)

	w := doRequest(t, srv, http.MethodGet, "/health", nil)
	if w.Code != http.StatusOK {
		t.Fatalf("COULD NOT CHECK: /health returned %d: %s", w.Code, w.Body.String())
	}

	var body struct {
		Sandbox struct {
			Status             string `json:"status"`
			Isolated           *bool  `json:"isolated"`
			MeasuredAgeSeconds *int64 `json:"measured_age_seconds"`
			HostExecution      string `json:"host_execution"`
			Reason             string `json:"reason"`
		} `json:"sandbox"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatalf("COULD NOT CHECK: /health body does not parse: %v\n%s", err, w.Body.String())
	}

	// A manager that has just pinged always has a reading, whatever it says.
	if body.Sandbox.MeasuredAgeSeconds == nil {
		t.Fatalf("/health published an isolation posture with NO measurement age. This is the whole "+
			"row: a reading republished without its age is indistinguishable from a fact.\nbody: %s",
			w.Body.String())
	}
	if *body.Sandbox.MeasuredAgeSeconds > 60 {
		t.Errorf("the reading is %ds old immediately after NewManager pinged", *body.Sandbox.MeasuredAgeSeconds)
	}
	if body.Sandbox.Status != "ok" && body.Sandbox.Status != "unavailable" {
		t.Errorf("status = %q, want ok or unavailable from a manager that has just pinged",
			body.Sandbox.Status)
	}
	isolated := "null"
	if body.Sandbox.Isolated != nil {
		isolated = fmt.Sprintf("%v", *body.Sandbox.Isolated)
	}
	t.Logf("MEASURED end to end: status=%q isolated=%s age=%ds reason=%q",
		body.Sandbox.Status, isolated, *body.Sandbox.MeasuredAgeSeconds, body.Sandbox.Reason)
}

// TestT9_HealthWhenEngineHangsReportsUnknownWithNoAnswer proves that when a
// container engine accepts a connection and never answers (Docker Desktop pipe
// hang), /health honestly reports status="unknown", isolated=null,
// measured_age_seconds=null, and records the unanswered probe rather than
// crashing or claiming unavailable.
func TestT9_HealthWhenEngineHangsReportsUnknownWithNoAnswer(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen hanging stub: %v", err)
	}
	done := make(chan struct{})
	t.Cleanup(func() {
		close(done)
		_ = ln.Close()
	})
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				<-done
			}(conn)
		}
	}()

	t.Setenv("DOCKER_HOST", "tcp://"+ln.Addr().String())
	if _, lookErr := exec.LookPath("docker"); lookErr != nil {
		// On hosts with no docker CLI installed (e.g. GitHub macOS runners),
		// provide a minimal hanging docker shim so /health exercises the same
		// ProbeBudget deadline -> unknown + NoAnswer path instead of failing
		// immediately with exec.ErrNotFound.
		binDir := t.TempDir()
		if runtime.GOOS == "windows" {
			shim := filepath.Join(binDir, "docker.cmd")
			_ = os.WriteFile(shim, []byte("@echo off\r\nping -n 30 127.0.0.1 >nul\r\n"), 0o755)
		} else {
			shim := filepath.Join(binDir, "docker")
			_ = os.WriteFile(shim, []byte("#!/bin/sh\nexec sleep 30\n"), 0o755)
		}
		t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))
	}

	srv := NewServer(0)
	srv.sandboxManager = sandbox.NewManager(sandbox.DefaultManagerConfig())
	t.Cleanup(srv.sandboxManager.Cleanup)

	w := doRequest(t, srv, http.MethodGet, "/health", nil)
	if w.Code != http.StatusOK {
		t.Fatalf("/health returned %d: %s", w.Code, w.Body.String())
	}

	var body struct {
		Sandbox struct {
			Status             string `json:"status"`
			Isolated           *bool  `json:"isolated"`
			MeasuredAgeSeconds *int64 `json:"measured_age_seconds"`
			ProbeNoAnswers     int    `json:"probe_no_answers"`
		} `json:"sandbox"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatalf("parse /health: %v\n%s", err, w.Body.String())
	}
	if body.Sandbox.Status != "unknown" {
		t.Errorf("status = %q, want unknown for hanging engine\nbody=%s", body.Sandbox.Status, w.Body.String())
	}
	if body.Sandbox.Isolated != nil {
		t.Errorf("isolated = %v, want null for hanging engine", *body.Sandbox.Isolated)
	}
	if body.Sandbox.MeasuredAgeSeconds != nil {
		t.Errorf("measured_age_seconds = %d, want null when no engine answer was ever obtained", *body.Sandbox.MeasuredAgeSeconds)
	}
	if _, n := srv.sandboxManager.NoAnswer(); n < 1 {
		t.Errorf("sandboxManager.NoAnswer() = %d, want >= 1", n)
	}
}

// TestP0432HealthDoesNotRePingOnThePolledPath.
//
// The trade this lane took, pinned so it cannot be quietly reversed.
//
// CORRECTED TWICE. This comment said "`docker info` costs ~760 ms on this box
// with the daemon down (772/756/762 measured)"; P0-1340 re-measured that
// command at 1.3 s median with a 12.3 s tail and replaced it with `docker
// version`, and P0-1500 measured the replacement at 183 ms median / 409 ms
// p100 over 60 fresh processes against a live engine.
//
// Cheaper, and the trade still holds — more strongly. /health needs NO
// CREDENTIAL (publicPaths), so a synchronous probe would let an anonymous GET
// spawn a process; a cached poll is 0.1 ms, so the ratio is 1,830x not 4x; and
// the desktop polls every 30 s, which caps the freshness a synchronous probe
// could buy regardless. sandboxHealth must read through Availability
// (non-blocking) and never ContainerEngine (which re-probes past the horizon).
//
// The threshold below is still 2 s, which is now 20 x 183 ms = 3.7 s of
// re-probing — so it still fails on the defect it was written for, with less
// headroom than before rather than more.
func TestP0432HealthDoesNotRePingOnThePolledPath(t *testing.T) {
	t.Setenv("DOCKER_HOST", closedLoopbackDockerHostForTest(t))

	srv := NewServer(0)
	srv.sandboxManager = sandbox.NewManager(sandbox.DefaultManagerConfig())
	t.Cleanup(srv.sandboxManager.Cleanup)

	// Warm: NewManager has already pinged, so every call below must be cached.
	start := time.Now()
	for i := 0; i < 20; i++ {
		srv.sandboxHealth()
	}
	elapsed := time.Since(start)

	// 20 polls against one measured probe of 183 ms would be ~3.7 s.
	if elapsed > 2*time.Second {
		t.Fatalf("20 sandboxHealth() calls took %v. One `docker version` costs ~183ms here, so this "+
			"path is re-probing per poll.", elapsed)
	}
	t.Logf("MEASURED: 20 polls in %v — the reading is served from cache, not re-measured.",
		elapsed.Round(time.Millisecond))
}

func boolPtr(b bool) *bool { return &b }
