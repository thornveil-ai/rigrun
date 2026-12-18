// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package storage

import (
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"sync"

	"github.com/thornveil-ai/rigrun/internal/security"
	"github.com/thornveil-ai/rigrun/internal/util"
)

// STARTER TEMPLATES (P3-147)
//
// "Start from Template" showed "No templates available" on a fresh install, so
// the feature presented as broken to every first-time user. The obvious reading
// -- "four built-in templates are invisible" -- is true but understates it:
// there are TWO unrelated template subsystems in this repo, and only one of
// them has built-ins.
//
//	chat.FileTemplateStore   name / content / variables / category, with
//	                         {{placeholder}} interpolation and four built-ins.
//	                         Served on /api/v1/templates. Nothing in the
//	                         desktop calls it.
//	storage.TemplateStore    title / system_prompt / tags / owner, "start a
//	                         conversation from this". Served on /v1/templates.
//	                         This is what the picker reads, and it shipped
//	                         empty.
//
// They were deliberately split in P0-36 (they used to share a directory and
// silently overwrite each other's files), and they must stay split. So the fix
// is NOT to surface chat's built-ins here: their content is interpolation
// templates -- "You are a helpful assistant. {{instructions}}" -- and copying
// one into a conversation would put a literal {{instructions}} into a live
// system prompt, because this store has no interpolation and should not grow
// one. These are written for this store instead, in its own schema, and they
// are ordinary owned templates: editable, and deletable.

// starterTemplates returns the templates a brand-new profile starts with.
//
// Deliberately four, mirroring the four categories chat's built-ins cover
// (general, coding, creative, analysis), so the two subsystems do not disagree
// about what a starter set is even though they cannot share one.
func starterTemplates() []Template {
	return []Template{
		{
			Title:        "General assistant",
			Description:  "A clear, direct assistant for everyday questions.",
			SystemPrompt: "You are a helpful assistant. Answer clearly and concisely. When you are unsure of something, say so plainly rather than guessing, and say what would settle it.",
			Tags:         []string{"general"},
		},
		{
			Title:        "Code review",
			Description:  "Reviews code for correctness first, style second.",
			SystemPrompt: "You are an experienced software engineer reviewing code. Look for correctness problems before style ones: off-by-one errors, unhandled errors, race conditions, and cases the code does not cover. Quote the specific line you are talking about. If the code is fine, say so instead of inventing findings.",
			Tags:         []string{"coding"},
		},
		{
			Title:        "Writing editor",
			Description:  "Edits prose for clarity without flattening the voice.",
			SystemPrompt: "You are an editor. Improve clarity, rhythm and precision while keeping the author's voice. Cut what does not earn its place. Show your edit, then briefly say what you changed and why — do not rewrite silently.",
			Tags:         []string{"creative", "writing"},
		},
		{
			Title:        "Technical analysis",
			Description:  "Works through a system or document methodically.",
			SystemPrompt: "You are a technical analyst. Work through the subject methodically: what it does, how it does it, where it would fail, and what evidence supports each claim. Separate what the material states from what you are inferring, and name the difference every time.",
			Tags:         []string{"analysis"},
		},
	}
}

// seededDirName holds one marker file per user who has been given the starter
// set. It lives inside the templates directory so a wiped profile starts over
// and a restored one does not re-seed.
const seededDirName = ".seeded"

// seedOnce serialises seeding across concurrent first requests in one process.
// The marker file makes it idempotent across processes; this only avoids two
// goroutines writing the same four templates twice within one.
var seedOnce sync.Mutex

// SeedStartersOnce gives userID the starter template set, exactly once ever.
//
// ONCE IS THE WHOLE POINT. Seeding "whenever the list is empty" would make
// deletion impossible: delete the last template, reopen the picker, and the
// starters come back — a control that appears to work and does not, which is
// the failure this codebase keeps producing. The marker file is written even
// when seeding is skipped, so a user who deletes all four gets an empty picker
// and keeps it.
//
// Errors are returned, never fatal: a profile that cannot be seeded still
// works, it just starts empty, which is what it did before.
func (s *TemplateStore) SeedStartersOnce(userID string) (int, error) {
	if userID == "" {
		return 0, nil
	}

	seedOnce.Lock()
	defer seedOnce.Unlock()

	markerDir := filepath.Join(s.BaseDir, seededDirName)
	// Hashed, not the raw id: a user id is caller-influenced in some auth
	// configurations, and joining one straight onto a path is how a marker
	// file ends up somewhere other than this directory.
	sum := sha256.Sum256([]byte(userID))
	marker := filepath.Join(markerDir, hex.EncodeToString(sum[:])+".seeded")

	if _, err := os.Stat(marker); err == nil {
		return 0, nil // already seeded, or deliberately emptied
	}

	if err := security.SecureStateDir(markerDir); err != nil {
		return 0, err
	}

	// Do not seed over a profile that already has templates. That is an
	// existing install, not a new one, and adding four unrequested entries to
	// somebody's list is not a fix for an empty one.
	existing, err := s.List(userID)
	if err != nil {
		return 0, err
	}
	created := 0
	if len(existing) == 0 {
		for _, t := range starterTemplates() {
			tmpl := t
			tmpl.UserID = userID
			if err := s.Create(&tmpl); err != nil {
				return created, err
			}
			created++
		}
	}

	// Written in BOTH branches: this records "this user has been offered the
	// starters", not "the starters were written".
	if err := util.AtomicWriteFile(marker, []byte(userID), 0600); err != nil {
		return created, err
	}
	return created, nil
}
