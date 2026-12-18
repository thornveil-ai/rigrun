// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package httputil

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"sort"
	"strings"
	"testing"
)

// FINISH.md P0-341 / P0-450. A MACHINE-READABLE REASON NEEDS SOMEWHERE
// MACHINE-READABLE TO SIT.
//
// Every test below fails if the extensions map is taken out again, and each
// states what the OLD code did rather than only what the new code must do --
// so a reader can tell what was broken without a git log.

// TestP0450TheVisionRefusalCarriesBothModelsOutsideTheProse is the row's
// headline case.
//
// BEFORE: the only place "auto" and "llama3.2:3b" appeared on the wire was
// inside Detail -- "auto selects llama3.2:3b on this machine, and ...". A
// client wanting to offer "pick a vision-capable model" had to parse that
// sentence, which is exactly the defect the typed URN was introduced to remove.
func TestP0450TheVisionRefusalCarriesBothModelsOutsideTheProse(t *testing.T) {
	p := ProblemVirtualModelCannotSeeImages("auto", "llama3.2:3b", "")

	body, err := json.Marshal(p)
	if err != nil {
		t.Fatalf("marshalling the refusal: %v", err)
	}

	var wire map[string]any
	if err := json.Unmarshal(body, &wire); err != nil {
		t.Fatalf("the refusal is not JSON: %v (%s)", err, body)
	}

	if got := wire["model"]; got != "llama3.2:3b" {
		t.Errorf("wire member model = %v, want llama3.2:3b -- the model that would actually have answered must be readable without parsing Detail.\nwire: %s", got, body)
	}
	if got := wire["requested_model"]; got != "auto" {
		t.Errorf("wire member requested_model = %v, want auto -- the client sent a routing hint and cannot derive what it resolved to.\nwire: %s", got, body)
	}

	// The URN is unchanged: a client that already renders the plain refusal
	// keeps rendering this one. That was P0-321's deliberate choice and this
	// row must not quietly undo it.
	if got := wire["type"]; got != "urn:rigrun:error:vision:model_cannot_see" {
		t.Errorf("type = %v, want the shared vision URN", got)
	}

	// And the sentence is still there, because it is the fallback for a client
	// that does not know the URN.
	detail, _ := wire["detail"].(string)
	if !strings.Contains(detail, "llama3.2:3b") {
		t.Errorf("Detail no longer names the model; the extension is an ADDITION to the fallback, not a replacement for it. detail=%q", detail)
	}
}

// TestP0450ThePlainVisionRefusalCarriesTheModel covers the other constructor
// behind the same URN. One of two constructors needing prose is the same as
// the URN needing prose.
func TestP0450ThePlainVisionRefusalCarriesTheModel(t *testing.T) {
	p := ProblemModelCannotSeeImages("llama3.2:3b", "/v1/chat/completions")

	v, ok := p.Extension("model")
	if !ok || v != "llama3.2:3b" {
		t.Fatalf("Extension(model) = %v, %v; want llama3.2:3b, true", v, ok)
	}
	// requested_model is ABSENT, not empty: the caller named the model itself,
	// so there is no second fact to report (P3-297).
	if _, ok := p.Extension("requested_model"); ok {
		t.Errorf("requested_model is present on a refusal where the caller named the model; absence is the signal, and an empty string would be a member a renderer treats as content")
	}
}

// TestP0450TheInvalidBodyFieldNameIsNotOnlyInASentence is the row's second
// named constructor.
//
// BEFORE: `ProblemValidationInvalidBody` put the field name inside
// "The field \"temperature\" expects a number, but a string was sent." -- so a
// client that wanted to highlight the offending input had to find it in there.
func TestP0450TheInvalidBodyFieldNameIsNotOnlyInASentence(t *testing.T) {
	var target struct {
		Temperature float64 `json:"temperature"`
	}
	err := json.Unmarshal([]byte(`{"temperature": "hot"}`), &target)
	if err == nil {
		t.Fatal("fixture no longer produces a decode error; the test below would prove nothing")
	}

	p := ProblemValidationInvalidBody(err)

	for member, want := range map[string]any{
		"field":    "temperature",
		"expected": "number",
		"received": "string",
	} {
		got, ok := p.Extension(member)
		if !ok {
			t.Errorf("extension %q is absent; a client must not have to parse %q to find it", member, p.Detail)
			continue
		}
		if got != want {
			t.Errorf("extension %q = %v, want %v", member, got, want)
		}
	}
}

// TestP0450AnExtensionCanNeverOverwriteACoreMember is the entire risk of
// choosing RFC 7807 flattening over a nested envelope, and it is checked on
// BOTH paths: the call site, and the wire.
func TestP0450AnExtensionCanNeverOverwriteACoreMember(t *testing.T) {
	// Path 1: With refuses at the call site.
	p := ProblemModelNotFound("gemma3:4b")
	p.With("status", 200).With("type", "urn:attacker").With("detail", "").With("", "nameless")
	if len(p.Extensions) != 0 {
		t.Errorf("With accepted a reserved or empty member name: %v", p.Extensions)
	}

	// Path 2: a struct literal that set Extensions directly still cannot reach
	// the wire with one. This is the guarantee; path 1 is only the early
	// warning.
	direct := &ProblemDetails{
		Type:   "urn:rigrun:error:model:not_found",
		Title:  "Model Not Found",
		Status: 404,
		Extensions: map[string]any{
			"status": 200,
			"type":   "urn:attacker",
			"model":  "gemma3:4b",
		},
	}
	body, err := json.Marshal(direct)
	if err != nil {
		t.Fatalf("marshalling: %v", err)
	}
	var wire map[string]any
	if err := json.Unmarshal(body, &wire); err != nil {
		t.Fatalf("not JSON: %v (%s)", err, body)
	}
	if wire["status"] != float64(404) {
		t.Errorf("status = %v, want 404 -- an extension rewrote the status a renderer keys on.\nwire: %s", wire["status"], body)
	}
	if wire["type"] != "urn:rigrun:error:model:not_found" {
		t.Errorf("type = %v -- an extension rewrote the URN.\nwire: %s", wire["type"], body)
	}
	// The legitimate member beside them still arrives: the guard drops the
	// colliding keys, not the document.
	if wire["model"] != "gemma3:4b" {
		t.Errorf("model = %v, want gemma3:4b -- a bad key must not take a good one with it.\nwire: %s", wire["model"], body)
	}
}

// TestP0450AProblemWithNoExtensionsIsByteIdenticalToBefore is the blast-radius
// check. This row changes the wire shape of EVERY problem in the product, so
// the shape of a problem that sets no extension must not move -- same members,
// same order, no empty envelope.
func TestP0450AProblemWithNoExtensionsIsByteIdenticalToBefore(t *testing.T) {
	p := &ProblemDetails{
		Type:     "urn:rigrun:error:authentication:missing",
		Title:    "Authentication Required",
		Status:   401,
		Detail:   "No authentication credentials provided.",
		Instance: "/v1/chat/completions",
		TraceID:  "req_abc",
	}
	const want = `{"type":"urn:rigrun:error:authentication:missing","title":"Authentication Required","status":401,"detail":"No authentication credentials provided.","instance":"/v1/chat/completions","trace_id":"req_abc"}`

	got, err := json.Marshal(p)
	if err != nil {
		t.Fatalf("marshalling: %v", err)
	}
	if string(got) != want {
		t.Errorf("the wire shape of an extension-free problem moved.\n got: %s\nwant: %s", got, want)
	}

	// omitempty still applies to the three optional core members.
	bare, err := json.Marshal(&ProblemDetails{Type: "urn:x", Title: "X", Status: 400})
	if err != nil {
		t.Fatalf("marshalling: %v", err)
	}
	if string(bare) != `{"type":"urn:x","title":"X","status":400}` {
		t.Errorf("omitempty no longer applies: %s", bare)
	}
}

// TestP0450MarshalIsTheSameFromAValueAndAPointer. WriteProblem encodes a
// pointer; tests and a handler or two marshal a value. A pointer receiver
// would have made those emit different documents -- the shape of defect this
// row closes, not one to add.
func TestP0450MarshalIsTheSameFromAValueAndAPointer(t *testing.T) {
	p := ProblemModelCannotSeeImages("llama3.2:3b", "")
	fromPointer, err := json.Marshal(p)
	if err != nil {
		t.Fatalf("pointer: %v", err)
	}
	fromValue, err := json.Marshal(*p)
	if err != nil {
		t.Fatalf("value: %v", err)
	}
	if string(fromPointer) != string(fromValue) {
		t.Errorf("value and pointer marshal differently.\npointer: %s\nvalue:   %s", fromPointer, fromValue)
	}
	if !strings.Contains(string(fromValue), `"model":"llama3.2:3b"`) {
		t.Errorf("the value path lost the extension: %s", fromValue)
	}
}

// TestP0450TheRoundTripKeepsTheExtensions. Three tests in internal/server
// decode a response body into a ProblemDetails. A type that can emit a member
// it cannot read back loses data silently.
func TestP0450TheRoundTripKeepsTheExtensions(t *testing.T) {
	orig := ProblemVirtualModelCannotSeeImages("auto", "llama3.2:3b", "/v1/chat/completions")
	orig.TraceID = "req_round"

	body, err := json.Marshal(orig)
	if err != nil {
		t.Fatalf("marshalling: %v", err)
	}
	var back ProblemDetails
	if err := json.Unmarshal(body, &back); err != nil {
		t.Fatalf("unmarshalling: %v", err)
	}

	if back.Type != orig.Type || back.Status != orig.Status || back.Detail != orig.Detail ||
		back.Instance != orig.Instance || back.TraceID != orig.TraceID || back.Title != orig.Title {
		t.Errorf("a core member did not survive the round trip:\n got %+v\nwant %+v", back, *orig)
	}
	if !reflect.DeepEqual(back.Extensions, orig.Extensions) {
		t.Errorf("extensions did not survive the round trip:\n got %v\nwant %v", back.Extensions, orig.Extensions)
	}

	// A problem with no extensions round-trips to nil, not to an empty map:
	// absent and empty are different answers.
	var plain ProblemDetails
	if err := json.Unmarshal([]byte(`{"type":"urn:x","title":"X","status":400}`), &plain); err != nil {
		t.Fatalf("unmarshalling: %v", err)
	}
	if plain.Extensions != nil {
		t.Errorf("Extensions = %v on a document that carried none; want nil", plain.Extensions)
	}
}

// TestP0450WriteProblemPutsTheExtensionsOnTheWire drives the REAL exit point
// rather than json.Marshal, because WriteProblem is what every handler calls
// and it is where a change to Content-Type or ordering would actually show.
func TestP0450WriteProblemPutsTheExtensionsOnTheWire(t *testing.T) {
	rec := httptest.NewRecorder()
	WriteProblem(rec, ProblemVirtualModelCannotSeeImages("auto", "llama3.2:3b", "/v1/chat/completions"))

	if rec.Code != http.StatusBadRequest {
		t.Errorf("status = %d, want 400", rec.Code)
	}
	if ct := rec.Header().Get("Content-Type"); ct != "application/problem+json" {
		t.Errorf("Content-Type = %q, want application/problem+json", ct)
	}

	var wire map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &wire); err != nil {
		t.Fatalf("response body is not JSON: %v (%s)", err, rec.Body.String())
	}
	if wire["model"] != "llama3.2:3b" || wire["requested_model"] != "auto" {
		t.Errorf("WriteProblem dropped the extension members: %s", rec.Body.String())
	}
	if wire["trace_id"] == nil || wire["trace_id"] == "" {
		t.Errorf("WriteProblem no longer mints a trace id: %s", rec.Body.String())
	}
}

// TestProblemCoreMatchesProblemDetailsTags pins the duplication in
// problem_extensions.go. problemCore restates ProblemDetails's six JSON tags so
// that marshalling preserves declaration order (a map would sort them). A
// seventh core field added to ProblemDetails and not to problemCore would
// vanish from every problem document in the product, silently.
func TestProblemCoreMatchesProblemDetailsTags(t *testing.T) {
	tagsOf := func(v any) []string {
		rt := reflect.TypeOf(v)
		var out []string
		for i := 0; i < rt.NumField(); i++ {
			tag := rt.Field(i).Tag.Get("json")
			if tag == "" || tag == "-" {
				continue
			}
			out = append(out, tag)
		}
		return out
	}

	core := tagsOf(problemCore{})
	full := tagsOf(ProblemDetails{})
	if !reflect.DeepEqual(core, full) {
		t.Fatalf("problemCore and ProblemDetails disagree about the core members.\nproblemCore:    %v\nProblemDetails: %v\nAdd the new field to problemCore and to MarshalJSON, or it will not reach the wire.", core, full)
	}

	// And the reserved set is exactly those members, by name. A hand-copied
	// list that drifts is how an extension would come to overwrite a field.
	var names []string
	for _, tag := range core {
		names = append(names, strings.Split(tag, ",")[0])
	}
	var reserved []string
	for k := range reservedProblemMembers {
		reserved = append(reserved, k)
	}
	sort.Strings(names)
	sort.Strings(reserved)
	if !reflect.DeepEqual(names, reserved) {
		t.Errorf("reservedProblemMembers does not match the struct's JSON names.\nstruct:   %v\nreserved: %v", names, reserved)
	}
}

// TestP0450AnUnmarshalableExtensionDoesNotCostTheRefusal. A problem document is
// the contract; an extension is the addition. A value encoding/json cannot
// represent is dropped and logged rather than failing the encode after
// WriteHeader has already sent the status -- which would leave the client a
// 400 with an empty body where a reason belonged.
func TestP0450AnUnmarshalableExtensionDoesNotCostTheRefusal(t *testing.T) {
	// With refuses it at the call site...
	p := ProblemModelNotFound("gemma3:4b")
	p.With("bad", make(chan int))
	if _, ok := p.Extension("bad"); ok {
		t.Errorf("With accepted a value that cannot be marshalled")
	}

	// ...and a struct literal that set it directly still gets a complete
	// problem document, minus that member.
	direct := &ProblemDetails{
		Type: "urn:x", Title: "X", Status: 400,
		Extensions: map[string]any{"bad": make(chan int), "good": "kept"},
	}
	rec := httptest.NewRecorder()
	WriteProblem(rec, direct)

	var wire map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &wire); err != nil {
		t.Fatalf("the refusal did not reach the wire as JSON: %v (%q)", err, rec.Body.String())
	}
	if wire["status"] != float64(400) || wire["good"] != "kept" {
		t.Errorf("a bad extension cost the document its other members: %s", rec.Body.String())
	}
	if _, present := wire["bad"]; present {
		t.Errorf("an unmarshalable member reached the wire: %s", rec.Body.String())
	}
}

// TestP0450TheRendererAgreesWhichMembersAreCore is a CROSS-MODULE pin, in
// P3-361's shape: it reads the other module's source and fails when the
// assumption expires.
//
// 53G's transport (apps/desktop/src/lib/api.ts) splits a problem document into
// core fields and extensions using its own PROBLEM_CORE_MEMBERS set. Because
// this row chose RFC 7807 FLATTENING over a nested envelope, the two sides must
// agree about which top-level names are core: a member this side adds to
// problemCore and that side does not know would be read by the renderer as an
// EXTENSION, and one that side lists and this side drops would be silently
// discarded. A carrier and its consumer disagreeing about which fields are core
// is the exact contract this repository keeps finding broken in one direction
// only, so it is checked from here rather than assumed.
//
// Measured when written: both sides are
// [type, title, status, detail, instance, trace_id].
//
// COULD NOT CHECK is a FAILURE here, not a skip. If api.ts cannot be read or
// the set cannot be parsed, this test has verified nothing, and a pass would be
// a claim it did not earn.
func TestP0450TheRendererAgreesWhichMembersAreCore(t *testing.T) {
	// go-server/internal/httputil -> go-server -> repo root
	apiTS := filepath.Join("..", "..", "..", "rigrun-desktop", "apps", "desktop", "src", "lib", "api.ts")
	src, err := os.ReadFile(apiTS)
	if err != nil {
		t.Fatalf("COULD NOT CHECK: %s is not readable (%v). This row flattens extension members to "+
			"top level, so the renderer's core-member list is half of the contract; an unreadable "+
			"consumer is not a pass.", apiTS, err)
	}

	re := regexp.MustCompile(`PROBLEM_CORE_MEMBERS\s*=\s*new Set\(\[([^\]]*)\]\)`)
	m := re.FindSubmatch(src)
	if m == nil {
		t.Fatalf("COULD NOT CHECK: PROBLEM_CORE_MEMBERS is no longer a `new Set([...])` literal in %s. "+
			"Either it was renamed -- in which case find it and re-point this test -- or the renderer "+
			"stopped distinguishing core members from extensions, which is a bigger problem than this "+
			"test.", apiTS)
	}

	var renderer []string
	for _, raw := range strings.Split(string(m[1]), ",") {
		name := strings.Trim(strings.TrimSpace(raw), "'\"`")
		if name != "" {
			renderer = append(renderer, name)
		}
	}
	if len(renderer) == 0 {
		t.Fatalf("COULD NOT CHECK: PROBLEM_CORE_MEMBERS parsed to an empty set from %q", m[1])
	}

	var ours []string
	rt := reflect.TypeOf(problemCore{})
	for i := 0; i < rt.NumField(); i++ {
		tag := rt.Field(i).Tag.Get("json")
		if tag == "" || tag == "-" {
			continue
		}
		ours = append(ours, strings.Split(tag, ",")[0])
	}

	sort.Strings(renderer)
	sort.Strings(ours)
	if !reflect.DeepEqual(renderer, ours) {
		t.Errorf("the server and the renderer disagree about which problem members are CORE.\n"+
			"  go-server/internal/httputil (problemCore): %v\n"+
			"  %s (PROBLEM_CORE_MEMBERS):                  %v\n"+
			"Because extension members are flattened to top level, a name only one side calls core is "+
			"either read as an extension by the client or dropped by it. Change both, in the same "+
			"commit, and run `npm run generate:api`.", ours, apiTS, renderer)
	}
}
