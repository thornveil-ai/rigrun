// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"testing"
)

// ---------------------------------------------------------------------------
// FINISH.md P0-298 -- THE OWNER RULING, AND THE HALF OF IT NOBODY HAD MEASURED
// ---------------------------------------------------------------------------
//
// Ruling, 2026-09-21: keep /api/v1, port the /v1-only conversation routes,
// retire /v1. The Dart client at packages/rigrun_api_client moves with them.
// /v1 is not REMOVED until a mobile client release ships against /api/v1.
//
// p0_298_conversation_pair_test.go already pins WHICH client calls WHICH
// spelling. This file pins the thing that decides whether the move is safe:
// WHETHER THE CLIENT CAN DECODE WHAT THE SPELLING RETURNS.
//
// The requirement list is not written here. It is DERIVED from the Dart source
// on every run -- every `json['key'] as T` in a fromJson factory where T is not
// nullable is a key the decoder dereferences unconditionally, and a missing one
// is a TypeError at runtime, not a null field. So this test cannot go stale
// when the Dart models change; it re-reads them. (P3-361 shape: read the other
// module's source and fail when the assumption expires.)
// ---------------------------------------------------------------------------

// dartFromJsonRequiredKeys returns the JSON keys that `factory <class>.fromJson`
// casts to a NON-nullable Dart type, i.e. the keys whose absence is a crash.
//
// Exit code 2 discipline: every failure below is a t.Fatalf naming COULD NOT
// CHECK, because a zero-length requirement list would make every assertion in
// this file pass vacuously.
func dartFromJsonRequiredKeys(t *testing.T, path, class string) []string {
	t.Helper()
	blob, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("COULD NOT CHECK: reading %s: %v", path, err)
	}
	src := string(blob)

	marker := "factory " + class + ".fromJson("
	i := strings.Index(src, marker)
	if i < 0 {
		t.Fatalf("COULD NOT CHECK: %s has no %q. The Dart client moved or was renamed; this test is measuring nothing.", path, marker)
	}
	// The factory body is an expression ending at the first ";" that closes it.
	rest := src[i:]
	if j := strings.Index(rest, "\n  Map<String, dynamic> toJson"); j > 0 {
		rest = rest[:j]
	}

	// `json['key'] as List` / `as String` / `as Map<String, dynamic>` are
	// required; `as String?` / `as Map<String, dynamic>?` are not.
	//
	// The type is read by SCANNING rather than by a character class, because a
	// generic type contains a comma: `as Map<String, dynamic>?` terminated a
	// naive `[A-Za-z<>, ]+?` match at the comma inside the angle brackets and
	// reported a NULLABLE cast as required. That is the instrument reporting a
	// defect that is not there, so the scan tracks `<>` depth.
	re := regexp.MustCompile(`json\['([A-Za-z0-9_]+)'\]\s+as\s+`)
	seen := map[string]bool{}
	var out []string
	for _, loc := range re.FindAllStringSubmatchIndex(rest, -1) {
		key := rest[loc[2]:loc[3]]
		depth := 0
		nullable := false
		for i := loc[1]; i < len(rest); i++ {
			c := rest[i]
			if c == '<' {
				depth++
				continue
			}
			if c == '>' {
				depth--
				continue
			}
			if depth == 0 && (c == ',' || c == ')' || c == ';' || c == '\n') {
				break
			}
			if depth == 0 && c == '?' {
				nullable = true
				break
			}
		}
		if nullable {
			continue // nullable cast: absence is fine
		}
		if !seen[key] {
			seen[key] = true
			out = append(out, key)
		}
	}
	if len(out) == 0 {
		t.Fatalf("COULD NOT CHECK: extracted zero required keys from %s.%s. The extractor is broken, not the contract.", path, class)
	}
	sort.Strings(out)
	return out
}

// dartToJsonKeys returns the JSON keys a request class's toJson emits.
//
// `unconditionalOnly` keeps just the keys emitted with no `if (` guard, i.e.
// the fields the client ALWAYS sends. That is the body a default call produces,
// and it is the one worth driving: the first draft of this test invented
// {"summary": ...} and the server answered 400, which proved only that the test
// was wrong. A body read off the client cannot be wrong about the client.
func dartToJsonKeys(t *testing.T, path, class string, unconditionalOnly bool) []string {
	t.Helper()
	blob, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("COULD NOT CHECK: reading %s: %v", path, err)
	}
	src := string(blob)
	i := strings.Index(src, "class "+class+" {")
	if i < 0 {
		t.Fatalf("COULD NOT CHECK: %s has no `class %s`", path, class)
	}
	body := src[i:]
	j := strings.Index(body, "toJson()")
	if j < 0 {
		t.Fatalf("COULD NOT CHECK: %s.%s has no toJson()", path, class)
	}
	body = body[j:]
	if k := strings.Index(body, "\n}"); k > 0 {
		body = body[:k]
	}
	re := regexp.MustCompile(`'([a-z_]+)':`)
	var out []string
	for _, line := range strings.Split(body, "\n") {
		trimmed := strings.TrimSpace(line)
		if unconditionalOnly && strings.HasPrefix(trimmed, "if (") {
			continue
		}
		if m := re.FindStringSubmatch(trimmed); m != nil {
			out = append(out, m[1])
		}
	}
	if len(out) == 0 {
		t.Fatalf("COULD NOT CHECK: extracted no keys from %s.%s.toJson (unconditionalOnly=%v)", path, class, unconditionalOnly)
	}
	return out
}

func dartClientDir(t *testing.T) string {
	t.Helper()
	dir := filepath.Join(filepath.Dir(goServerRoot(t)), "packages", "rigrun_api_client", "lib", "src", "models")
	if _, err := os.Stat(dir); err != nil {
		t.Fatalf("COULD NOT CHECK: %s does not exist: %v", dir, err)
	}
	return dir
}

func bodyKeys(t *testing.T, raw []byte) map[string]bool {
	t.Helper()
	var m map[string]json.RawMessage
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatalf("COULD NOT CHECK: response is not a JSON object: %s", string(raw))
	}
	out := map[string]bool{}
	for k := range m {
		out[k] = true
	}
	return out
}

// TestP0298DartDecoderCanReadTheSpellingItCalls is the gate the ruling needs.
//
// It drives the REAL mux for every conversation operation the Dart client has,
// on the spelling the Dart client actually uses, and requires that every key
// that client's decoder dereferences is present in the body.
func TestP0298DartDecoderCanReadTheSpellingItCalls(t *testing.T) {
	models := dartClientDir(t)
	convRequired := dartFromJsonRequiredKeys(t, filepath.Join(models, "conversation.dart"), "Conversation")
	pageRequired := dartFromJsonRequiredKeys(t, filepath.Join(models, "pagination.dart"), "PaginatedResponse")
	t.Logf("Dart Conversation.fromJson requires:      %v", convRequired)
	t.Logf("Dart PaginatedResponse.fromJson requires: %v", pageRequired)

	prefix := dartConversationPrefix(t)
	t.Logf("Dart client conversation URL prefix:      %s", prefix)

	srv, store := newTestServerWithConvStore(t)
	convID := seedConversation(t, store, "a seeded conversation", "gemma3:4b")

	check := func(label, method, path string, body interface{}, required []string) {
		t.Helper()
		w := doRequest(t, srv, method, path, body)
		if w.Code == http.StatusNotFound {
			t.Errorf("%s: %s %s answered 404. The Dart client calls this URL; the route is not there.", label, method, path)
			return
		}
		if w.Code < 200 || w.Code >= 300 {
			t.Errorf("%s: %s %s = %d, want 2xx; body: %s", label, method, path, w.Code, w.Body.String())
			return
		}
		got := bodyKeys(t, w.Body.Bytes())
		var absent []string
		for _, k := range required {
			if !got[k] {
				absent = append(absent, k)
			}
		}
		if len(absent) > 0 {
			present := make([]string, 0, len(got))
			for k := range got {
				present = append(present, k)
			}
			sort.Strings(present)
			t.Errorf("%s: %s %s is missing %v, which the Dart decoder casts to a NON-nullable type. "+
				"That is a TypeError in the client, not a null field. Body carries: %v",
				label, method, path, absent, present)
		}
	}

	check("listConversations", http.MethodGet, prefix+"?page=1&per_page=20", nil, pageRequired)
	check("getConversation", http.MethodGet, prefix+"/"+convID, nil, convRequired)
	// The create/update bodies are read from the Dart request classes for the
	// same reason the response requirements are: a body this test invents can
	// agree with the server while the client disagrees with both. `title` is
	// what chat.CreateConversationRequest decodes and `summary` is the /v1
	// shape -- sending the wrong one answers 400, which is how this assertion
	// caught its own first draft.
	createBody := map[string]any{}
	for _, k := range dartToJsonKeys(t, filepath.Join(models, "conversation.dart"), "CreateConversationRequest", true) {
		createBody[k] = "gemma3:4b" // valid as a title and as a model
	}
	updateKeys := dartToJsonKeys(t, filepath.Join(models, "conversation.dart"), "UpdateConversationRequest", false)
	t.Logf("Dart create body (always sent): %v; update body keys: %v", createBody, updateKeys)
	check("createConversation", http.MethodPost, prefix, createBody, convRequired)
	check("updateConversation", http.MethodPatch, prefix+"/"+convID, map[string]any{updateKeys[0]: "renamed"}, convRequired)

	w := doRequest(t, srv, http.MethodDelete, prefix+"/"+convID, nil)
	if w.Code == http.StatusNotFound {
		t.Errorf("deleteConversation: DELETE %s/{id} answered 404", prefix)
	}
}

// dartConversationPrefix reads the URL prefix the Dart client actually uses for
// conversations, so this file measures the client that exists rather than the
// one the ledger remembers.
func dartConversationPrefix(t *testing.T) string {
	t.Helper()
	path := filepath.Join(filepath.Dir(goServerRoot(t)), "packages", "rigrun_api_client", "lib", "src", "client.dart")
	blob, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("COULD NOT CHECK: reading %s: %v", path, err)
	}
	src := string(blob)
	api := strings.Count(src, "'/api/v1/conversations")
	legacy := strings.Count(src, "'/v1/conversations")
	t.Logf("client.dart: /api/v1/conversations x%d, /v1/conversations x%d", api, legacy)
	switch {
	case api > 0 && legacy == 0:
		return "/api/v1/conversations"
	case legacy > 0 && api == 0:
		return "/v1/conversations"
	case api > 0 && legacy > 0:
		t.Fatalf("COULD NOT CHECK: client.dart uses BOTH spellings (%d /api/v1, %d /v1). "+
			"P0-298's ruling is one client, one spelling; a split client has no single contract to gate.", api, legacy)
	}
	t.Fatalf("COULD NOT CHECK: client.dart issues no conversation URL at all")
	return ""
}

// containsStringP0298 is a local membership test. The package already has a
// `contains` (compliance_status_test.go:94) with a different signature, so this
// one is suffixed rather than shadowing it.
func containsStringP0298(hay []string, needle string) bool {
	for _, h := range hay {
		if h == needle {
			return true
		}
	}
	return false
}

// patternsRegisteredNowhere returns those of the given /api/v1 paths for which
// no non-test Go file in go-server carries a route pattern literal, under
// either prefix.
func patternsRegisteredNowhere(t *testing.T, apiPaths []string) []string {
	t.Helper()
	root := goServerRoot(t)
	var corpus strings.Builder
	err := filepath.Walk(root, func(p string, info os.FileInfo, err error) error {
		if err != nil || info == nil || info.IsDir() || !strings.HasSuffix(p, ".go") || strings.HasSuffix(p, "_test.go") {
			return nil
		}
		blob, readErr := os.ReadFile(p)
		if readErr != nil {
			return readErr
		}
		corpus.Write(blob)
		return nil
	})
	if err != nil {
		t.Fatalf("COULD NOT CHECK: walking %s: %v", root, err)
	}
	src := corpus.String()
	if len(src) == 0 {
		t.Fatalf("COULD NOT CHECK: read no Go source under %s", root)
	}
	// A BARE PATH IS NOT A REGISTRATION, and the first version of this scan
	// believed it was. `/v1/auth/me` appears in exactly one non-test Go file --
	// internal/security/sectest.go:704, where it sits in a `userAllowedPaths`
	// slice inside the RBAC self-assessment -- so a substring match reported a
	// URL no handler serves as "registered". That is a grep proving a NAME and
	// being read as a behaviour (WAVES.md checklist item 8), and it would have
	// hidden the very defect this escalation exists to surface.
	//
	// A registration is a ServeMux pattern: METHOD, one space, the path, and
	// then either the closing quote or a wildcard segment. Matching that shape
	// excludes an inventory entry, a doc string and a test fixture alike.
	methods := []string{"GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"}
	registered := func(path string) bool {
		for _, m := range methods {
			pat := `"` + m + " " + path
			for i := 0; ; {
				j := strings.Index(src[i:], pat)
				if j < 0 {
					break
				}
				k := i + j + len(pat)
				if k < len(src) && (src[k] == '"' || src[k] == '/') {
					return true
				}
				i = i + j + len(pat)
			}
		}
		return false
	}
	var out []string
	for _, p := range apiPaths {
		legacy := "/" + strings.TrimPrefix(p, "/api/")
		if registered(p) || registered(legacy) {
			continue
		}
		out = append(out, p)
	}
	return out
}

// TestP0298EveryDartRouteExistsUnderAPIV1 is the PORT half of the ruling.
//
// Retiring /v1 is only safe once every URL this client issues answers under
// /api/v1. This enumerates the client's own paths from its source and probes
// the real mux for the /api/v1 spelling of each. A 404 here names exactly the
// route still owed before /v1 can be deleted.
func TestP0298EveryDartRouteExistsUnderAPIV1(t *testing.T) {
	path := filepath.Join(filepath.Dir(goServerRoot(t)), "packages", "rigrun_api_client", "lib", "src")
	var paths []string
	seen := map[string]bool{}
	re := regexp.MustCompile(`'(/(?:api/)?v1/[A-Za-z0-9_/{}$.\-]*)'`)
	err := filepath.Walk(path, func(p string, info os.FileInfo, err error) error {
		if err != nil || info == nil || info.IsDir() || !strings.HasSuffix(p, ".dart") {
			return nil
		}
		blob, readErr := os.ReadFile(p)
		if readErr != nil {
			return readErr
		}
		for _, line := range strings.Split(string(blob), "\n") {
			if strings.HasPrefix(strings.TrimSpace(line), "//") {
				continue
			}
			for _, m := range re.FindAllStringSubmatch(line, -1) {
				u := m[1]
				// Normalise Dart interpolation into a concrete segment.
				u = regexp.MustCompile(`\$[A-Za-z0-9_]+`).ReplaceAllString(u, "probe-id")
				if !strings.HasPrefix(u, "/api/") {
					u = "/api" + u
				}
				if !seen[u] {
					seen[u] = true
					paths = append(paths, u)
				}
			}
		}
		return nil
	})
	if err != nil {
		t.Fatalf("COULD NOT CHECK: walking %s: %v", path, err)
	}
	if len(paths) == 0 {
		t.Fatalf("COULD NOT CHECK: found no /v1 URLs in the Dart client at %s", path)
	}
	sort.Strings(paths)

	srv, _ := newTestServerWithConvStore(t)

	// A route's EXISTENCE is what is measured: ServeMux answers 404 only when
	// no pattern matches. Any other status means the door is there. Every
	// method is probed, because ServeMux patterns carry the method and a
	// GET-only registration 405s rather than 404s.
	exists := func(p string) bool {
		for _, m := range []string{http.MethodGet, http.MethodPost, http.MethodPatch, http.MethodPut, http.MethodDelete} {
			if doRequest(t, srv, m, p, nil).Code != http.StatusNotFound {
				return true
			}
		}
		return false
	}

	// THE DISCRIMINATOR, and the reason this test is worth anything.
	//
	// This fixture is NewServer(0); it does not wire every subsystem cmd/serve
	// wires. So an /api/v1 404 here has two possible causes -- the route is
	// genuinely /v1-only, or the whole subsystem is absent from the fixture --
	// and collapsing them would report the second as the first. The /v1
	// spelling separates them: if /v1 answers and /api/v1 does not, the route
	// is genuinely unported (exit 1, YOUR CODE). If NEITHER answers, this
	// fixture cannot see the subsystem at all (exit 2, COULD NOT CHECK).
	var unported, unmeasurable []string
	for _, p := range paths {
		legacy := "/" + strings.TrimPrefix(p, "/api/")
		switch {
		case exists(p):
			// ported
		case exists(legacy):
			unported = append(unported, p)
		default:
			unmeasurable = append(unmeasurable, p)
		}
	}
	t.Logf("Dart client URLs probed under /api/v1: %d", len(paths))

	// The COULD-NOT-CHECK bucket still contains a real defect class, so it is
	// escalated rather than shrugged at. A path nothing can probe is either a
	// subsystem this fixture does not wire (authapi is registered only by
	// cmd/serve) or a URL NO Go file registers at all -- and the second is a
	// client calling a door that does not exist.
	//
	// The escalation is a SOURCE scan, so it proves a NAME, not a behaviour: it
	// says a pattern literal appears in a non-test .go file. That is the right
	// instrument here precisely because the subject IS a registration literal,
	// and what it cannot see is whether the handler behind it works -- the
	// probe above is what answers that, for everything it can reach.
	if len(unmeasurable) > 0 {
		unregistered := patternsRegisteredNowhere(t, unmeasurable)
		var wired []string
		for _, p := range unmeasurable {
			if !containsStringP0298(unregistered, p) {
				wired = append(wired, p)
			}
		}
		if len(wired) > 0 {
			t.Logf("COULD NOT CHECK by probe, but registered in source (subsystem not wired into this fixture): %v", wired)
		}
		if len(unregistered) > 0 {
			t.Errorf("the Dart client calls %v, and NO non-test Go file in this repository registers that path under EITHER prefix. "+
				"A client method pointed at a URL nothing serves answers 404 on every build.", unregistered)
		}
	}
	if len(unported) > 0 {
		t.Errorf("these URLs answer on /v1 and NOT on /api/v1, so retiring /v1 breaks the Dart client: %v", unported)
	}
}
