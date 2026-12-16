// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package storage

import "testing"

// FINISH.md P3-124, found while tracing P3-217's ownership question through the
// template routes.
//
// Conversations and shares each have an adoption pass -- AdoptLegacyShares
// (P0-113) and ChatStore.AdoptLegacyConversations -- called from cmd/serve the
// first time authentication is switched on, because a row owned by a
// pre-authentication placeholder stops matching a real account. Templates are
// owned the same way and filtered the same way (List skips any row whose UserID
// does not match) and had no such pass.
//
// The result is the symptom AdoptLegacyConversations' own comment names --
// "the update deleted my chats" -- except for templates, and quieter: the
// v1 handlers report a template the caller does not own as NOT FOUND rather
// than forbidden, deliberately, so the user gets a 404 for a file that is still
// sitting on their disk.

// TestAdoptLegacyTemplatesRescuesEveryPlaceholderOwner is the row.
func TestAdoptLegacyTemplatesRescuesEveryPlaceholderOwner(t *testing.T) {
	t.Parallel()
	store := newTestTemplateStore(t)

	// One per placeholder in chat.LegacyUnauthenticatedOwners, because a pass
	// that rescued only "anonymous" would leave the -no-auth owner "dev"
	// stranded -- and "dev" is what the shipped desktop actually writes.
	for _, owner := range []string{"anonymous", "dev", ""} {
		tmpl := &Template{
			Title:        "Loading Plan " + owner,
			SystemPrompt: "You are a loading officer.",
			UserID:       owner,
		}
		if err := store.Create(tmpl); err != nil {
			t.Fatalf("create for owner %q: %v", owner, err)
		}
	}
	// And one that already belongs to somebody else, which must NOT move.
	other := &Template{Title: "Someone Else's", SystemPrompt: "x", UserID: "user_other"}
	if err := store.Create(other); err != nil {
		t.Fatalf("create other: %v", err)
	}

	const realUser = "user_9f3c"

	before, err := store.List(realUser)
	if err != nil {
		t.Fatalf("list before: %v", err)
	}
	if len(before) != 0 {
		t.Fatalf("before adoption the real account could already see %d template(s); the test proves nothing", len(before))
	}

	n, err := store.AdoptLegacyTemplates(realUser)
	if err != nil {
		t.Fatalf("AdoptLegacyTemplates: %v", err)
	}
	if n != 3 {
		t.Errorf("adopted %d, want 3 (one per placeholder owner)", n)
	}

	after, err := store.List(realUser)
	if err != nil {
		t.Fatalf("list after: %v", err)
	}
	if len(after) != 3 {
		t.Errorf("after adoption the account sees %d template(s), want 3.\n"+
			"P3-124: templates written before authentication was enabled carry a placeholder owner. TemplateStore.List "+
			"skips any row whose UserID does not match the caller, and the v1 handlers answer 404 rather than 403 for "+
			"one you do not own -- so without this pass, turning authentication on makes every earlier template "+
			"disappear from its owner's list and become unfetchable by id, with nothing deleted and no error to search "+
			"for.", len(after))
	}
}

// TestAdoptLegacyTemplatesLeavesRealOwnersAlone is the guard. A pass that
// claimed everything would satisfy the test above and hand one person's
// template to another.
func TestAdoptLegacyTemplatesLeavesRealOwnersAlone(t *testing.T) {
	t.Parallel()
	store := newTestTemplateStore(t)

	keep := &Template{Title: "Someone Else's", SystemPrompt: "x", UserID: "user_other"}
	if err := store.Create(keep); err != nil {
		t.Fatalf("create: %v", err)
	}

	if _, err := store.AdoptLegacyTemplates("user_9f3c"); err != nil {
		t.Fatalf("AdoptLegacyTemplates: %v", err)
	}

	got, err := store.Get(keep.ID)
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if got.UserID != "user_other" {
		t.Errorf("a template owned by a REAL account was reassigned to %q.\n"+
			"Only the placeholder owners may be claimed; they can never be a real account, which is the whole reason "+
			"claiming them is safe.", got.UserID)
	}
}

// TestAdoptLegacyTemplatesRefusesAnEmptyUser mirrors AdoptLegacyShares: adopting
// TO a placeholder would move every row onto the value the pass exists to
// escape.
func TestAdoptLegacyTemplatesRefusesAnEmptyUser(t *testing.T) {
	t.Parallel()
	store := newTestTemplateStore(t)

	if _, err := store.AdoptLegacyTemplates("   "); err == nil {
		t.Error("AdoptLegacyTemplates(\"   \") returned no error; adopting to an empty owner rewrites every legacy row to the value the pass exists to escape")
	}
}
