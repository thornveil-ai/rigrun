// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package chat

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"strings"
	"testing"
)

// FINISH.md P0-1120 -- "New chat from inside a project creates it at root."
//
// The sibling of P3-46, one verb over. Three desktop call sites spread
// `...(projectId ? { project_id: projectId } : {})` into the body they POST at
// /api/v1/conversations:
//
//	apps/desktop/src/features/sidebar/sidebar-header.tsx:62
//	apps/desktop/src/features/sidebar/template-picker.tsx:132
//	apps/desktop/src/features/sidebar/use-keyboard-navigation.ts:165
//
// handleChatCreateConversation decodes straight into CreateConversationRequest,
// which had no ProjectID. encoding/json discards an unknown key without a
// word, CreateConversation never touched conv.ProjectID, and the caller got
// 201 for an assignment that did not happen.
//
// Written against the JSON WIRE FORM, not by setting the Go field: a test that
// constructed the request in Go would have passed with the field present and
// the decode path broken, and the decode path is where the bytes were lost.

func TestCreateConversationHonoursProjectIDFromWire(t *testing.T) {
	store, err := NewChatStoreWithDir(t.TempDir())
	if err != nil {
		t.Fatalf("NewChatStoreWithDir: %v", err)
	}
	svc := NewService(store)

	// Exactly the body sidebar-header.tsx sends when a project is active.
	var req CreateConversationRequest
	body := `{"title":"a chat","model":"auto","project_id":"proj_alpha"}`
	if err := json.Unmarshal([]byte(body), &req); err != nil {
		t.Fatalf("decoding the client's POST body: %v", err)
	}
	if req.ProjectID != "proj_alpha" {
		t.Fatalf(`%s decoded into a CreateConversationRequest with ProjectID == %q -- the field the client sends has nowhere to land, so the assignment is discarded and the client is told 201`, body, req.ProjectID)
	}

	conv, err := svc.CreateConversation("user_1", req)
	if err != nil {
		t.Fatalf("CreateConversation: %v", err)
	}
	if conv.ProjectID == nil {
		t.Fatal("created with project_id=proj_alpha and conv.ProjectID is nil -- the conversation was created at ROOT, outside the project the user was standing in, and the caller was told it succeeded")
	}
	if *conv.ProjectID != "proj_alpha" {
		t.Errorf("conv.ProjectID = %q, want %q", *conv.ProjectID, "proj_alpha")
	}

	// It must survive the store, not just the constructor.
	reloaded, _, err := svc.GetConversation("user_1", conv.ID)
	if err != nil {
		t.Fatalf("GetConversation: %v", err)
	}
	if reloaded.ProjectID == nil || *reloaded.ProjectID != "proj_alpha" {
		t.Errorf("after reload ProjectID = %v, want %q", reloaded.ProjectID, "proj_alpha")
	}
}

// An absent project_id must stay absent. A *string whose nil means "not in a
// project" is one `&req.ProjectID` away from filing every rootless
// conversation under a project named "".
func TestCreateConversationWithoutProjectIDStaysAtRoot(t *testing.T) {
	store, err := NewChatStoreWithDir(t.TempDir())
	if err != nil {
		t.Fatalf("NewChatStoreWithDir: %v", err)
	}
	svc := NewService(store)

	var req CreateConversationRequest
	if err := json.Unmarshal([]byte(`{"title":"a chat","model":"auto"}`), &req); err != nil {
		t.Fatalf("decode: %v", err)
	}
	conv, err := svc.CreateConversation("user_1", req)
	if err != nil {
		t.Fatalf("CreateConversation: %v", err)
	}
	if conv.ProjectID != nil {
		t.Errorf("ProjectID = %q, want nil -- an empty project_id is not a project", *conv.ProjectID)
	}
}

// TestCreateConversationRequestHasAHomeForEveryWireField is the CREATE half of
// the gate TestUpdateConversationRequestHasAHomeForEveryWireField already runs
// for the update verb, and its absence is why P0-1120 was live: the product
// had a general instrument for "a key the client sends with nowhere to land"
// and pointed it at exactly one of the two verbs on the resource.
//
// It does NOT carry a hand-written list of wire keys. It reads the desktop's
// own declaration of the request body and requires a Go home for each field --
// the P3-361 pattern, a cross-module text match pinned by a test that reads
// the other module's source and fails when the assumption expires. A list
// derived from this struct would agree with it by construction and prove
// nothing; a list typed out here would drift the moment the client adds a
// field, which is the failure being gated.
//
// THREE ANSWERS, NOT TWO. If the TypeScript cannot be found or cannot be
// parsed this test FAILS LOUDLY rather than passing: an emptiness assertion
// over a file that was never read is the vacuous-gate failure this repository
// has now filed a dozen times.
func TestCreateConversationRequestHasAHomeForEveryWireField(t *testing.T) {
	const decl = "CreateConversationRequest"
	fields := fieldsOfDesktopInterface(t, decl)

	// Non-vacuity floor: the real declaration has five members. A parse that
	// found one or none would make every assertion below trivially true.
	if len(fields) < 3 {
		t.Fatalf("COULD NOT CHECK: parsed only %d field(s) out of the desktop `%s` declaration (%v). Every assertion in this test is an emptiness assertion, so a parse this small would pass vacuously. Fix the extractor, do not baseline the number.", len(fields), decl, fields)
	}

	have := map[string]bool{}
	typ := reflect.TypeOf(CreateConversationRequest{})
	for i := 0; i < typ.NumField(); i++ {
		tag := typ.Field(i).Tag.Get("json")
		if tag == "" || tag == "-" {
			continue
		}
		have[strings.Split(tag, ",")[0]] = true
	}

	for _, key := range fields {
		if !have[key] {
			t.Errorf("the desktop declares %s.%s and POSTs it at /api/v1/conversations, and CreateConversationRequest has no field tagged %q. encoding/json discards an unknown key SILENTLY and the handler answers 201, so the user is told the conversation was created the way they asked when it was not -- exactly how P0-1120 put every project chat at root and P3-46 killed drag-to-folder.", decl, key, key)
		}
	}
}

// fieldsOfDesktopInterface returns the wire keys of an exported interface in
// the desktop chat-engine's types.ts.
//
// Every failure here is a FAILURE OF THIS TEST, reported as one: an
// unreadable file, a declaration that is not there, a body that does not
// close. None of them is allowed to look like a pass.
func fieldsOfDesktopInterface(t *testing.T, name string) []string {
	t.Helper()

	// internal/chat -> go-server -> repo root -> rigrun-desktop
	rel := filepath.Join("..", "..", "..", "rigrun-desktop", "packages", "chat-engine", "src", "types.ts")
	abs, err := filepath.Abs(rel)
	if err != nil {
		t.Fatalf("COULD NOT CHECK: resolving %s: %v", rel, err)
	}
	raw, err := os.ReadFile(abs)
	if err != nil {
		t.Fatalf("COULD NOT CHECK: the desktop declaration of %s could not be read at %s: %v. This test compares the Go request struct against the client's own type; without that file it verifies nothing and must not report a pass.", name, abs, err)
	}
	src := string(raw)

	open := regexp.MustCompile(`(?m)^export interface ` + regexp.QuoteMeta(name) + `\s*\{`)
	loc := open.FindStringIndex(src)
	if loc == nil {
		t.Fatalf("COULD NOT CHECK: no `export interface %s {` in %s. Either it was renamed -- in which case this gate has stopped covering the type it names -- or the extractor is wrong.", name, abs)
	}

	// Brace-match the body so a nested object literal cannot end it early.
	depth, end := 0, -1
	for i := loc[1] - 1; i < len(src); i++ {
		switch src[i] {
		case '{':
			depth++
		case '}':
			depth--
			if depth == 0 {
				end = i
			}
		}
		if end >= 0 {
			break
		}
	}
	if end < 0 {
		t.Fatalf("COULD NOT CHECK: the body of %s in %s does not close; the extractor cannot delimit it.", name, abs)
	}
	body := src[loc[1]:end]

	// Strip comments WITHOUT moving anything, so a key mentioned in prose is
	// not read as a declaration. `// project_id` inside a doc comment is
	// exactly the shape that would otherwise fake a pass.
	body = regexp.MustCompile(`(?s)/\*.*?\*/`).ReplaceAllString(body, "")
	body = regexp.MustCompile(`(?m)//[^\n]*`).ReplaceAllString(body, "")

	member := regexp.MustCompile(`(?m)^\s*([A-Za-z_][A-Za-z0-9_]*)\??\s*:`)
	var out []string
	seen := map[string]bool{}
	for _, m := range member.FindAllStringSubmatch(body, -1) {
		if !seen[m[1]] {
			seen[m[1]] = true
			out = append(out, m[1])
		}
	}
	return out
}
