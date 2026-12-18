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
// FINISH.md P0-298 — THE CONVERSATION FAMILY, MEASURED BEFORE ANYTHING IS
// DELETED
// ---------------------------------------------------------------------------
//
// The row asks which of the two implementations the desktop actually calls, so
// the other can be deleted. [[P3-470]] is the warning attached to it: at the
// MESSAGE level the same question had the answer "neither" — both spellings
// were dead, reading an abandoned store — and a deletion taken on the obvious
// assumption would have removed the wrong half.
//
// THE ANSWER WAS THE THIRD ONE: BOTH ARE LIVE, AND BY DIFFERENT CLIENTS.
//
//	/api/v1/conversations...   handleChat*        the DESKTOP, exclusively.
//	/v1/conversations...       handleGet/List/... the DART client, exclusively,
//	                           at packages/rigrun_api_client/lib/src/client.dart.
//
// So "delete the one the desktop does not call" would have deleted the only
// conversation API the Dart client had, and that package ships in this
// repository.
//
// SETTLED 2026-09-21 (owner): keep /api/v1, port the /v1-only routes, retire
// /v1 -- and the Dart client moved with them, so BOTH clients are now on
// /api/v1. The assertions below inverted with the ruling; see the note on
// TestP0298WhichClientCallsWhichSpelling. Nothing has been REMOVED: /v1 stays
// until a mobile client release ships against /api/v1.
//
// AND THEY DO NOT AGREE ABOUT THE WIRE. They are over the same store now — both
// resolve through s.chatService — but through different code, and the two
// bodies have different shapes for the same resource. TestP0298 below measures
// that rather than asserting it, so the next agent inherits numbers.
//
// WHAT THIS MEANS FOR THE DELETION: it is a client migration, not a deletion,
// and it cannot be done from inside internal/server alone. Unifying on either
// spelling changes a response body that a shipped client parses. That is the
// reason this row exists rather than a simple deletion, and it is the reason
// the row's own instruction — "check both are live before assuming one is" —
// was the load-bearing one.
// ---------------------------------------------------------------------------

// TestP0298BothConversationImplementationsAreLive drives both spellings on ONE
// server, against ONE store, and records what each returns.
func TestP0298BothConversationImplementationsAreLive(t *testing.T) {
	srv, store := newTestServerWithConvStore(t)
	convID := seedConversation(t, store, "a seeded conversation", "gemma3:4b")

	v1 := doRequest(t, srv, http.MethodGet, "/v1/conversations/"+convID, nil)
	apiV1 := doRequest(t, srv, http.MethodGet, "/api/v1/conversations/"+convID, nil)

	if v1.Code != http.StatusOK {
		t.Errorf("GET /v1/conversations/{id} = %d, want 200. If this is a 404 the /v1 half is dead like the message readers were (P3-470); body: %s",
			v1.Code, v1.Body.String())
	}
	if apiV1.Code != http.StatusOK {
		t.Errorf("GET /api/v1/conversations/{id} = %d, want 200. This is the spelling the DESKTOP calls; body: %s",
			apiV1.Code, apiV1.Body.String())
	}
	if v1.Code != http.StatusOK || apiV1.Code != http.StatusOK {
		t.FailNow()
	}

	v1Keys := topLevelKeys(t, v1.Body.Bytes())
	apiKeys := topLevelKeys(t, apiV1.Body.Bytes())
	t.Logf("GET /v1/conversations/{id}      -> %v", v1Keys)
	t.Logf("GET /api/v1/conversations/{id}  -> %v", apiKeys)

	// Both must see the SAME conversation. If they diverge here, the two
	// implementations are over different stores and P3-470 has recurred one
	// level up — that is a far larger finding than a duplicate handler.
	if !strings.Contains(v1.Body.String(), "a seeded conversation") {
		t.Errorf("the /v1 handler does not see the seeded conversation; it is reading a different store: %s", v1.Body.String())
	}
	if !strings.Contains(apiV1.Body.String(), "a seeded conversation") {
		t.Errorf("the /api/v1 handler does not see the seeded conversation; it is reading a different store: %s", apiV1.Body.String())
	}

	// They are live, over one store, and they describe it differently. The
	// difference is the work the row is really asking for.
	if same(v1Keys, apiKeys) {
		t.Logf("NOTE: the two bodies now have identical top-level keys. If that is because somebody unified them, this test has done its job and the row can close.")
	} else {
		t.Logf("THE DISAGREEMENT: /v1 only %v ; /api/v1 only %v",
			missing(v1Keys, apiKeys), missing(apiKeys, v1Keys))
	}
}

// TestP0298ListEndpointsReturnDifferentEnvelopes is the sharper half. A client
// written against one spelling cannot read the other's list response, which is
// why this is a client migration rather than a route deletion.
func TestP0298ListEndpointsReturnDifferentEnvelopes(t *testing.T) {
	srv, store := newTestServerWithConvStore(t)
	seedConversation(t, store, "one", "gemma3:4b")
	seedConversation(t, store, "two", "gemma3:4b")

	v1 := doRequest(t, srv, http.MethodGet, "/v1/conversations?limit=10", nil)
	apiV1 := doRequest(t, srv, http.MethodGet, "/api/v1/conversations?limit=10", nil)

	if v1.Code != http.StatusOK || apiV1.Code != http.StatusOK {
		t.Fatalf("COULD NOT CHECK: /v1 = %d, /api/v1 = %d", v1.Code, apiV1.Code)
	}

	v1Keys := topLevelKeys(t, v1.Body.Bytes())
	apiKeys := topLevelKeys(t, apiV1.Body.Bytes())
	t.Logf("GET /v1/conversations      envelope: %v", v1Keys)
	t.Logf("GET /api/v1/conversations  envelope: %v", apiKeys)

	if same(v1Keys, apiKeys) {
		return // unified; nothing to warn about
	}
	t.Logf("ONE RESOURCE, TWO ENVELOPES. /v1 only %v ; /api/v1 only %v. "+
		"Both shipped clients now read /api/v1 (P0-298); the /v1 envelope is what "+
		"an OpenAI-compatible or older TUI caller still receives, so removing it is "+
		"a release decision rather than a code one.",
		missing(v1Keys, apiKeys), missing(apiKeys, v1Keys))
}

// TestP0298WhichClientCallsWhichSpelling is the finding pinned so it cannot go
// stale, in the shape of P3-361: it reads the OTHER modules' source and fails
// when the assumption expires.
//
// Delete the /v1 conversation handlers and this test tells you, by name, the
// Dart call sites that will 404.
func TestP0298WhichClientCallsWhichSpelling(t *testing.T) {
	root := repoRootForP0298(t)

	desktop := countConversationCalls(t, filepath.Join(root, "rigrun-desktop", "apps", "desktop", "src"),
		[]string{".ts", ".tsx"})
	dart := countConversationCalls(t, filepath.Join(root, "packages", "rigrun_api_client", "lib"),
		[]string{".dart"})

	t.Logf("desktop  (rigrun-desktop/apps/desktop/src): /api/v1=%d  /v1=%d", desktop.apiV1, desktop.v1)
	t.Logf("dart     (packages/rigrun_api_client/lib):  /api/v1=%d  /v1=%d", dart.apiV1, dart.v1)

	if desktop.apiV1 == 0 {
		t.Errorf("COULD NOT CHECK: no /api/v1/conversations call sites found in the desktop tree. "+
			"Either the tree moved or the scan is broken; a zero here is an instrument failure, not a finding. Scanned %s",
			filepath.Join(root, "rigrun-desktop", "apps", "desktop", "src"))
	}
	if dart.apiV1 == 0 {
		t.Errorf("COULD NOT CHECK: no /api/v1/conversations call sites found in the Dart client. Scanned %s",
			filepath.Join(root, "packages", "rigrun_api_client", "lib"))
	}

	// THE ASSUMPTION EXPIRED, ON PURPOSE, AND THIS IS THE NEW ONE.
	//
	// Until 2026-09-21 this test asserted `dart.v1 > 0` and failed if the Dart
	// client gained an /api/v1 call -- correct while the question was open. The
	// owner then RULED: keep /api/v1, port the /v1-only routes, retire /v1
	// (FINISH.md P0-298). So the condition inverts. Both clients must now be on
	// /api/v1, and a NEW /v1 conversation call in either tree is the regression.
	//
	// What this test does NOT say, because it cannot see it: whether /v1 is safe
	// to REMOVE. That waits on a mobile client release shipping against /api/v1,
	// which is a release fact, not a source fact. p0_298_dart_client_contract
	// _test.go holds the source half -- every URL the Dart client spells must
	// answer under /api/v1 -- and the release half is the owner's to call.
	if desktop.v1 > 0 {
		t.Errorf("the desktop calls the /v1 conversation spelling in %d place(s). "+
			"The ruling is /api/v1 only; a /v1 call here is a step back toward two APIs.", desktop.v1)
	}
	if dart.v1 > 0 {
		t.Errorf("the Dart client calls the /v1 conversation spelling in %d place(s). "+
			"It was migrated to /api/v1 under P0-298; a /v1 call here undoes that.", dart.v1)
	}
}

type convCallCounts struct{ v1, apiV1 int }

var (
	convAPIV1Re = regexp.MustCompile(`['"` + "`" + `]/api/v1/conversations`)
	convV1Re    = regexp.MustCompile(`['"` + "`" + `]/v1/conversations`)
)

// countConversationCalls counts conversation call sites by URL spelling.
// Comment lines are skipped: a paragraph explaining this defect must not count
// as a call site (P0-284).
func countConversationCalls(t *testing.T, dir string, exts []string) convCallCounts {
	t.Helper()
	if _, err := os.Stat(dir); err != nil {
		t.Fatalf("COULD NOT CHECK: %s does not exist: %v", dir, err)
	}

	var counts convCallCounts
	err := filepath.Walk(dir, func(path string, info os.FileInfo, err error) error {
		if err != nil || info == nil || info.IsDir() {
			return nil
		}
		name := info.Name()
		if strings.Contains(name, ".test.") || strings.Contains(name, "_test.") || strings.Contains(path, "__tests__") {
			return nil
		}
		ok := false
		for _, ext := range exts {
			if strings.HasSuffix(name, ext) {
				ok = true
			}
		}
		if !ok {
			return nil
		}
		blob, readErr := os.ReadFile(path)
		if readErr != nil {
			return readErr
		}
		for _, line := range strings.Split(string(blob), "\n") {
			trimmed := strings.TrimSpace(line)
			if strings.HasPrefix(trimmed, "//") || strings.HasPrefix(trimmed, "*") || strings.HasPrefix(trimmed, "/*") {
				continue
			}
			counts.apiV1 += len(convAPIV1Re.FindAllString(line, -1))
			// A /api/v1 match also contains "/v1/conversations" but not
			// preceded by a quote, so the two patterns do not double-count.
			counts.v1 += len(convV1Re.FindAllString(line, -1))
		}
		return nil
	})
	if err != nil {
		t.Fatalf("COULD NOT CHECK: walking %s: %v", dir, err)
	}
	return counts
}

func topLevelKeys(t *testing.T, body []byte) []string {
	t.Helper()
	var m map[string]json.RawMessage
	if err := json.Unmarshal(body, &m); err != nil {
		// A bare array is a shape too, and a meaningful one.
		var arr []json.RawMessage
		if json.Unmarshal(body, &arr) == nil {
			return []string{"(bare array)"}
		}
		t.Fatalf("COULD NOT CHECK: response is not JSON: %s", string(body))
	}
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

func same(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func missing(from, other []string) []string {
	set := map[string]bool{}
	for _, k := range other {
		set[k] = true
	}
	var out []string
	for _, k := range from {
		if !set[k] {
			out = append(out, k)
		}
	}
	return out
}

func repoRootForP0298(t *testing.T) string {
	t.Helper()
	// goServerRoot is the go-server directory; the repo root is its parent.
	return filepath.Dir(goServerRoot(t))
}
