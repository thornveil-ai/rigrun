// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// FINISH.md P0-2703 -- `{"status":"ok"}` beside a dead skills library.
//
// With writes to the data directory refused by a clean deny ACE -- the shape a
// full disk, a locked-down profile and a roaming-profile policy all produce --
// the server started, bound, served, and wrote four `Warning:` lines to stdout
// and nowhere else. `GET /health` answered `{"status":"ok", ...,
// "memory_status":"ok", "sandbox":{"status":"ok"}}` with no field naming any
// of it, while /api/v1/skills and /api/v1/connectors both returned
// `{"total":0}` with HTTP 200. The product had lost its entire built-in skills
// catalogue and was presenting that as "this product has no skills".
//
// This asserts the two halves that matter and the one that must NOT change:
// the facts appear in the document, they carry the user-facing consequence
// rather than only the errno, and `status` stays a statement about chat --
// flipping it would put the desktop's "RigRun cannot answer messages yet"
// banner on a machine that answers messages, which is this row's own defect
// pointed the other way.
//
// WHAT THIS CANNOT SEE: whether cmd/serve actually calls the recorder. That is
// five call sites in a main package a unit test cannot enter; the wiring is
// asserted separately by TestP0_2703_TheStartupBranchesRecord below, which
// reads main.go as text and therefore proves a NAME, not a behaviour.
func TestP0_2703_HealthNamesWhatDidNotStart(t *testing.T) {
	ResetStartupDegradationsForTests()
	t.Cleanup(ResetStartupDegradationsForTests)

	if got := StartupDegradations(); got != nil {
		t.Fatalf("a clean start already reports degradation: %+v", got)
	}

	// A clean document must not carry the field at all -- its presence is the
	// signal, and an always-present empty array is a field readers learn to
	// ignore.
	clean, err := json.Marshal(HealthResponse{Status: "ok", Version: "test"})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(clean), "degraded") {
		t.Errorf("a healthy document carries the degraded key: %s", clean)
	}

	RecordStartupDegradation("skills",
		"The built-in skills could not be written, so the skills library is empty.",
		errors.New("open C:\\Users\\x\\.rigrun\\skills.db: Access is denied."))
	RecordStartupDegradation("connectors",
		"The connector library is unavailable, so no connectors are listed or usable.",
		errors.New("Access is denied."))
	// nil is not a failure, so a call site can sit beside its error check
	// unconditionally.
	RecordStartupDegradation("projects", "unused", nil)

	got := StartupDegradations()
	if len(got) != 2 {
		t.Fatalf("recorded 2 failures and a nil, got %d: %+v", len(got), got)
	}
	// Stable order, or the document changes between two reads of one server.
	if got[0].Subsystem != "connectors" || got[1].Subsystem != "skills" {
		t.Errorf("unstable ordering: %+v", got)
	}
	if !strings.Contains(got[1].Effect, "skills library is empty") {
		t.Errorf("the entry does not say what the USER loses: %q", got[1].Effect)
	}
	if !strings.Contains(got[1].Cause, "Access is denied") {
		t.Errorf("the underlying error was dropped: %q", got[1].Cause)
	}

	// A second failure in the same subsystem keeps the FIRST: a constructor
	// that failed is why the seed after it failed too.
	RecordStartupDegradation("skills", "second", errors.New("consequence"))
	if again := StartupDegradations(); again[1].Cause == "consequence" {
		t.Error("a downstream consequence overwrote the cause")
	}

	body, err := json.Marshal(HealthResponse{
		Status:   "ok",
		Version:  "test",
		Degraded: StartupDegradations(),
	})
	if err != nil {
		t.Fatal(err)
	}
	var doc map[string]any
	if err := json.Unmarshal(body, &doc); err != nil {
		t.Fatal(err)
	}
	arr, ok := doc["degraded"].([]any)
	if !ok || len(arr) != 2 {
		t.Fatalf("the health document does not name what failed: %s", body)
	}
	if doc["status"] != "ok" {
		t.Errorf("status changed to %v: a dead skills library does not stop chat, and "+
			"the desktop renders a red banner off this field", doc["status"])
	}
}

// The wiring half. Reads cmd/serve/main.go as text: it proves the recorder is
// NAMED at the branches that know, not that it runs. It cannot see a call
// passing a nil error, or a sixth store added later without one.
func TestP0_2703_TheStartupBranchesRecord(t *testing.T) {
	path := filepath.Join(goServerRoot(t), "cmd", "serve", "main.go")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("INSTRUMENT BROKEN: the reference caller %q is not on disk: %v", path, err)
	}
	src := string(raw)
	for _, subsystem := range []string{
		`RecordStartupDegradation("skills"`,
		`RecordStartupDegradation("connectors"`,
		`RecordStartupDegradation("feedback"`,
		`RecordStartupDegradation("memory_profile"`,
		`RecordStartupDegradation("projects"`,
	} {
		if !strings.Contains(src, subsystem) {
			t.Errorf("cmd/serve/main.go no longer records %s -- that failure is back to "+
				"being a stdout line nothing reads", subsystem)
		}
	}

	// And the handler has to put them in the document. The test above builds a
	// HealthResponse itself, so it cannot see handleHealth dropping the field.
	self, err := os.ReadFile(filepath.Join(goServerRoot(t), "internal", "server", "server.go"))
	if err != nil {
		t.Fatalf("INSTRUMENT BROKEN: %v", err)
	}
	if !strings.Contains(string(self), "Degraded: StartupDegradations(),") {
		t.Error("handleHealth no longer populates Degraded: the registry is written and read " +
			"by nothing, which is the shape this row is about")
	}
}
