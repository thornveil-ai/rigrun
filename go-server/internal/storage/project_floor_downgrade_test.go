// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package storage

import (
	"strings"
	"testing"
)

// FINISH.md P3-192, found by the audit that row asks for: "Audit for other
// silent defaults that convert absence into a permitted value before a gate
// sees it."
//
// ProjectStore.Update contained the same three lines as
// chat.Service.CreateConversation:
//
//	if project.ClassificationFloor == "" { project.ClassificationFloor = "unclassified" }
//
// On Create that is a default -- there is no prior floor to flatten. On UPDATE
// it is a DOWNGRADE, and a reachable one: PATCH /v1/projects/{id} with
// {"classification_floor":""} passes the handler's `!= nil` pointer check,
// assigns "" onto a project loaded from disk with a floor of `secret`, and used
// to arrive here and be rewritten to `unclassified` -- HTTP 200, with the
// response reporting the new floor as though the caller had asked for it.
//
// A project's floor is what decides which conversations may join it, so this
// was a classification control erasable by sending an empty string.

func TestUpdateRefusesToClearClassificationFloor(t *testing.T) {
	store, err := NewProjectStoreWithDir(t.TempDir())
	if err != nil {
		t.Fatalf("NewProjectStoreWithDir: %v", err)
	}

	p := &Project{Name: "classified work", ClassificationFloor: "secret"}
	if err := store.Create(p); err != nil {
		t.Fatalf("Create: %v", err)
	}

	// The exact shape the PATCH handler produces for
	// {"classification_floor": ""}: a loaded project with the floor blanked.
	loaded, err := store.Get(p.ID)
	if err != nil {
		t.Fatalf("Get: %v", err)
	}
	loaded.ClassificationFloor = ""

	err = store.Update(loaded)
	if err == nil {
		t.Fatalf("Update with an empty classification floor returned nil error; want a refusal.\n"+
			"An empty floor on an UPDATE is a lost value, never a new one -- defaulting it silently downgraded a %q project to %q.",
			"secret", DefaultClassificationFloor)
	}
	if !strings.Contains(err.Error(), "classification floor") {
		t.Errorf("Update error = %q, want it to name the classification floor so the caller can tell what was refused", err.Error())
	}

	// The stored floor is untouched. A refusal that still wrote would be worse
	// than the default it replaced.
	after, err := store.Get(p.ID)
	if err != nil {
		t.Fatalf("Get after refused update: %v", err)
	}
	if after.ClassificationFloor != "secret" {
		t.Errorf("stored ClassificationFloor = %q after a refused update, want %q -- the refusal must not have partially applied", after.ClassificationFloor, "secret")
	}
}

func TestUpdateStillAcceptsARealFloorChange(t *testing.T) {
	// The refusal above must not have turned reclassification into a dead
	// control: an UPWARD or DOWNWARD move to a REAL floor is still a decision a
	// human is allowed to make, and it is only the erasure that is refused.
	store, err := NewProjectStoreWithDir(t.TempDir())
	if err != nil {
		t.Fatalf("NewProjectStoreWithDir: %v", err)
	}
	p := &Project{Name: "work", ClassificationFloor: "secret"}
	if err := store.Create(p); err != nil {
		t.Fatalf("Create: %v", err)
	}
	p.ClassificationFloor = "unclassified"
	if err := store.Update(p); err != nil {
		t.Fatalf("Update to an explicit %q floor returned %v, want nil -- deliberate reclassification is still allowed", "unclassified", err)
	}
	after, err := store.Get(p.ID)
	if err != nil {
		t.Fatalf("Get: %v", err)
	}
	if after.ClassificationFloor != "unclassified" {
		t.Errorf("stored ClassificationFloor = %q, want %q", after.ClassificationFloor, "unclassified")
	}
}

// P3-158 (enum membership), found in the same sweep. validClassificationFloors
// was the SIXTH hand-maintained copy of the classification enum and it was
// missing "fouo" -- while ClassificationLevel, twenty lines below it in the
// same file, already ranked "fouo" alongside "cui". The package knew FOUO's
// sensitivity and refused to let a project be floored at it.
func TestClassificationFloorsCoverEveryRankedLevel(t *testing.T) {
	// Every level this package is willing to RANK must be a level it is willing
	// to STORE as a floor. A rank without a floor is a level the product
	// understands and cannot be configured to protect.
	for _, level := range []string{"unclassified", "fouo", "cui", "confidential", "secret", "top_secret"} {
		if ClassificationLevel(level) < 0 {
			t.Fatalf("test bug: ClassificationLevel(%q) is negative", level)
		}
		if !validClassificationFloors[level] {
			t.Errorf("validClassificationFloors has no entry for %q, but ClassificationLevel ranks it at %d -- a project cannot be floored at a level this package otherwise understands", level, ClassificationLevel(level))
		}
	}
}
