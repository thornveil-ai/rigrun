// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package chat

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

// P0-36. Two template stores wrote ~/.rigrun/templates with incompatible
// schemas in a default install.
//
// These fixtures are the literal bytes of the four templates that were sitting
// in the developer's real ~/.rigrun/templates when the item was written --
// copied out, not paraphrased -- because the failure is a parse that SUCCEEDS.
// A hand-written "some other shape" fixture would not prove anything: what has
// to be shown is that the exact JSON storage.TemplateStore produces, which is
// the only shape any template on that disk is in, does not come back out of
// this store as a nameless contentless entry, and does not get overwritten.
const conversationTemplateOnDisk = `{
  "id": "tmpl_cee6008938641196",
  "title": "JSON Parser Function Template",
  "description": "Created from conversation \"JSON Parser Function\"",
  "system_prompt": "You are a helpful assistant. This template was created from the conversation \"JSON Parser Function\".",
  "tags": [
    "from-conversation"
  ],
  "user_id": "anonymous",
  "created_at": "2026-02-22T17:31:13.8658516-08:00",
  "updated_at": "2026-02-22T17:31:13.8658516-08:00"
}`

// promptTemplateOnDisk is the other shape: what THIS store writes. A file like
// this one in the shared directory is the mirror-image half of the same bug --
// storage.TemplateStore lists it with an empty title and a missing system
// prompt, and its Update rewrites it into the other schema.
const promptTemplateOnDisk = `{
  "id": "tmpl_legacyprompt01",
  "name": "Legacy Prompt",
  "description": "written by the /api/v1/templates stack before P0-36",
  "content": "You are a helpful assistant. {{instructions}}",
  "variables": [
    {"name": "instructions", "description": "", "default": "be brief", "required": false}
  ],
  "category": "general",
  "is_builtin": false,
  "created_at": "2026-02-22T17:31:13.8658516-08:00",
  "updated_at": "2026-02-22T17:31:13.8658516-08:00"
}`

// isolatedHome redirects the home directory for one test and returns it, so the
// default-path constructors -- the ones cmd/serve actually calls -- can be
// driven without going anywhere near the developer's real ~/.rigrun.
func isolatedHome(t *testing.T) string {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	return home
}

func writeFixture(t *testing.T, path, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
		t.Fatalf("seeding %s: %v", filepath.Dir(path), err)
	}
	if err := os.WriteFile(path, []byte(body), 0644); err != nil {
		t.Fatalf("seeding %s: %v", path, err)
	}
}

// TestDefaultPromptTemplateStoreDoesNotServeConversationTemplates is the
// regression for the read half of P0-36.
//
// Before the fix, NewFileTemplateStore() resolved ~/.rigrun/templates, List()
// read the conversation template above, json.Unmarshal returned no error
// because every field name simply failed to match, and the result was an entry
// with the right ID and an empty Name and an empty Content sitting in the
// GET /api/v1/templates response next to the built-ins.
func TestDefaultPromptTemplateStoreDoesNotServeConversationTemplates(t *testing.T) {
	home := isolatedHome(t)
	shared := filepath.Join(home, ".rigrun", "templates")
	writeFixture(t, filepath.Join(shared, "tmpl_cee6008938641196.json"), conversationTemplateOnDisk)

	store, err := NewFileTemplateStore()
	if err != nil {
		t.Fatalf("NewFileTemplateStore: %v", err)
	}

	got, err := store.List()
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	for _, tmpl := range got {
		if tmpl.ID == "tmpl_cee6008938641196" {
			t.Fatalf("a conversation template surfaced through the prompt-template store as name=%q content=%q; the two stores are still reading the same directory", tmpl.Name, tmpl.Content)
		}
		if tmpl.Name == "" || tmpl.Content == "" {
			t.Errorf("List returned a zero-valued template %q (name=%q content=%q): that is a foreign schema parsing without error", tmpl.ID, tmpl.Name, tmpl.Content)
		}
	}
}

// TestPromptTemplateStoreLeavesConversationTemplatesOnDiskUntouched is the
// write half, and the one that matters most: the read bug is a cosmetic
// nuisance, but Create/Update landing in the shared directory is data loss.
//
// The assertion is byte-for-byte against the fixture rather than "the file
// still exists", because the way this destroys a template is by rewriting it
// in the other schema under the same ID, which leaves a file of the same name
// in place and the user's title and system prompt gone.
func TestPromptTemplateStoreLeavesConversationTemplatesOnDiskUntouched(t *testing.T) {
	home := isolatedHome(t)
	shared := filepath.Join(home, ".rigrun", "templates")
	victim := filepath.Join(shared, "tmpl_cee6008938641196.json")
	writeFixture(t, victim, conversationTemplateOnDisk)

	store, err := NewFileTemplateStore()
	if err != nil {
		t.Fatalf("NewFileTemplateStore: %v", err)
	}

	// Create with the colliding ID: this is exactly what an /api/v1/templates
	// POST or PUT carrying an existing conversation template's ID would do.
	clobber := &Template{ID: "tmpl_cee6008938641196", Name: "Clobber", Content: "overwritten"}
	if err := store.Create(clobber); err != nil {
		t.Fatalf("Create: %v", err)
	}

	after, err := os.ReadFile(victim)
	if err != nil {
		t.Fatalf("the conversation template is gone from %s: %v", shared, err)
	}
	if string(after) != conversationTemplateOnDisk {
		t.Fatalf("the conversation template at %s was rewritten by the prompt-template store.\n--- want ---\n%s\n--- got ---\n%s", victim, conversationTemplateOnDisk, string(after))
	}

	// And the prompt template it just created has to be somewhere it will be
	// found again -- a fix that merely refuses to write is not a fix.
	if _, err := store.Get("tmpl_cee6008938641196"); err != nil {
		t.Fatalf("Get on the template just created: %v", err)
	}
}

// TestLegacyPromptTemplatesMoveOutOfTheSharedDirectory covers what happens to
// files written by the store that lost the directory. They are not abandoned
// in place and they are not deleted: they move, once, and are served from the
// new location afterwards.
func TestLegacyPromptTemplatesMoveOutOfTheSharedDirectory(t *testing.T) {
	home := isolatedHome(t)
	shared := filepath.Join(home, ".rigrun", "templates")
	src := filepath.Join(shared, "tmpl_legacyprompt01.json")
	writeFixture(t, src, promptTemplateOnDisk)
	// A conversation template alongside it, to prove the migration is
	// discriminating rather than "move everything".
	keep := filepath.Join(shared, "tmpl_cee6008938641196.json")
	writeFixture(t, keep, conversationTemplateOnDisk)

	store, err := NewFileTemplateStore()
	if err != nil {
		t.Fatalf("NewFileTemplateStore: %v", err)
	}

	if _, err := os.Stat(src); !os.IsNotExist(err) {
		t.Errorf("the prompt template is still in the shared directory at %s (stat err=%v); it would be invisible to the store that serves it", src, err)
	}
	if _, err := os.Stat(keep); err != nil {
		t.Errorf("the migration took a conversation template with it: %s: %v", keep, err)
	}

	got, err := store.Get("tmpl_legacyprompt01")
	if err != nil {
		t.Fatalf("the migrated prompt template is not served: %v", err)
	}
	if got.Name != "Legacy Prompt" || got.Content != "You are a helpful assistant. {{instructions}}" {
		t.Errorf("the migrated template lost fields: name=%q content=%q", got.Name, got.Content)
	}
}

// TestMigrateLegacyPromptTemplatesLeavesUnrecognisedFilesAlone states the
// conservative rule directly. Anything that is not unambiguously a prompt
// template stays where it is, including files that will not parse at all --
// relocating a user's data on a guess is worse than the bug.
func TestMigrateLegacyPromptTemplatesLeavesUnrecognisedFilesAlone(t *testing.T) {
	t.Parallel()

	legacy := filepath.Join(t.TempDir(), "templates")
	dest := filepath.Join(t.TempDir(), "prompt-templates")
	if err := os.MkdirAll(dest, 0700); err != nil {
		t.Fatalf("dest: %v", err)
	}

	stays := map[string]string{
		"conversation.json": conversationTemplateOnDisk,
		"garbage.json":      `{not json at all`,
		"empty.json":        `{}`,
		// Both shapes at once: ambiguous, so it does not move.
		"hybrid.json": `{"id":"h","content":"c","system_prompt":"s","title":"t"}`,
	}
	for name, body := range stays {
		writeFixture(t, filepath.Join(legacy, name), body)
	}

	moved, conflicts, err := MigrateLegacyPromptTemplates(legacy, dest)
	if err != nil {
		t.Fatalf("MigrateLegacyPromptTemplates: %v", err)
	}
	if moved != 0 {
		t.Errorf("moved %d files that were not prompt templates, want 0", moved)
	}
	if len(conflicts) != 0 {
		t.Errorf("conflicts = %v, want none", conflicts)
	}
	for name := range stays {
		if _, err := os.Stat(filepath.Join(legacy, name)); err != nil {
			t.Errorf("%s was moved or removed: %v", name, err)
		}
	}
}

// TestMigrateLegacyPromptTemplatesDoesNotOverwriteOnIDCollision: if the
// destination already holds that ID, the newer file wins and the legacy one is
// reported rather than silently destroyed.
func TestMigrateLegacyPromptTemplatesDoesNotOverwriteOnIDCollision(t *testing.T) {
	t.Parallel()

	legacy := filepath.Join(t.TempDir(), "templates")
	dest := filepath.Join(t.TempDir(), "prompt-templates")
	writeFixture(t, filepath.Join(legacy, "tmpl_legacyprompt01.json"), promptTemplateOnDisk)
	existing := `{"id":"tmpl_legacyprompt01","name":"Newer","content":"keep me"}`
	writeFixture(t, filepath.Join(dest, "tmpl_legacyprompt01.json"), existing)

	moved, conflicts, err := MigrateLegacyPromptTemplates(legacy, dest)
	if err != nil {
		t.Fatalf("MigrateLegacyPromptTemplates: %v", err)
	}
	if moved != 0 {
		t.Errorf("moved = %d, want 0 on an ID collision", moved)
	}
	if len(conflicts) != 1 || conflicts[0] != "tmpl_legacyprompt01" {
		t.Errorf("conflicts = %v, want [tmpl_legacyprompt01]", conflicts)
	}

	after, err := os.ReadFile(filepath.Join(dest, "tmpl_legacyprompt01.json"))
	if err != nil {
		t.Fatalf("reading the destination: %v", err)
	}
	if string(after) != existing {
		t.Errorf("the destination file was overwritten by the legacy one:\n%s", string(after))
	}
	if _, err := os.Stat(filepath.Join(legacy, "tmpl_legacyprompt01.json")); err != nil {
		t.Errorf("the legacy file was deleted without being migrated: %v", err)
	}
}

// TestPromptTemplateDirectoryIsOwnerOnly is the permissions half of P0-36.
//
// Seeded at 0755 on purpose, and this is the whole trap: os.MkdirAll's mode
// applies only when it CREATES the directory, so a constructor that passes
// 0700 against a directory that already exists returns nil having changed
// nothing. A test that let the constructor make a fresh directory would pass
// against the broken code.
func TestPromptTemplateDirectoryIsOwnerOnly(t *testing.T) {
	t.Parallel()

	dir := filepath.Join(t.TempDir(), "prompt-templates")
	if err := os.MkdirAll(dir, 0755); err != nil {
		t.Fatalf("seeding: %v", err)
	}
	if err := os.Chmod(dir, 0755); err != nil {
		t.Fatalf("loosening: %v", err)
	}

	if _, err := NewFileTemplateStoreWithDir(dir); err != nil {
		t.Fatalf("NewFileTemplateStoreWithDir against a pre-existing 0755 directory: %v", err)
	}

	assertOwnerOnlyDir(t, dir, "the prompt template directory")
}

// TestDefaultPromptTemplateDirectoryIsOwnerOnly drives the no-argument
// constructor, which is the one cmd/serve calls.
func TestDefaultPromptTemplateDirectoryIsOwnerOnly(t *testing.T) {
	home := isolatedHome(t)
	dir := filepath.Join(home, ".rigrun", "prompt-templates")
	if err := os.MkdirAll(dir, 0755); err != nil {
		t.Fatalf("seeding: %v", err)
	}
	if err := os.Chmod(dir, 0755); err != nil {
		t.Fatalf("loosening: %v", err)
	}

	if _, err := NewFileTemplateStore(); err != nil {
		t.Fatalf("NewFileTemplateStore: %v", err)
	}

	assertOwnerOnlyDir(t, dir, "the default ~/.rigrun/prompt-templates directory")
}

// TestSavedPromptTemplateIsNotWorldReadable covers the file, not the container.
func TestSavedPromptTemplateIsNotWorldReadable(t *testing.T) {
	t.Parallel()

	dir := filepath.Join(t.TempDir(), "prompt-templates")
	store, err := NewFileTemplateStoreWithDir(dir)
	if err != nil {
		t.Fatalf("NewFileTemplateStoreWithDir: %v", err)
	}
	tmpl := &Template{Name: "perm probe", Content: "body"}
	if err := store.Create(tmpl); err != nil {
		t.Fatalf("Create: %v", err)
	}

	assertOwnerOnlyMode(t, filepath.Join(dir, tmpl.ID+".json"))

	// And it round-trips, so the permission change did not break the write.
	var probe Template
	data, err := os.ReadFile(filepath.Join(dir, tmpl.ID+".json"))
	if err != nil {
		t.Fatalf("read back: %v", err)
	}
	if err := json.Unmarshal(data, &probe); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if probe.Content != "body" {
		t.Errorf("content = %q, want %q", probe.Content, "body")
	}
}
