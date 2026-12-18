// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package httputil

import (
	"bytes"
	"encoding/json"
	"fmt"
	"log"
	"sort"
)

// ---------------------------------------------------------------------------
// EXTENSION MEMBERS (FINISH.md P0-341)
// ---------------------------------------------------------------------------
//
// WHAT WAS WRONG. ProblemDetails had six fields and no way to carry anything
// else, so two constructors put machine-readable facts into English prose:
//
//	ProblemValidationInvalidBody       the field name, inside a sentence
//	ProblemVirtualModelCannotSeeImages TWO model names, inside one sentence --
//	                                   "auto selects llama3.2:3b on this machine"
//
// And a comment in internal/server/vision_policy.go claimed the renderer keys
// off "this URN plus the `model` extension". It could not: the extension did
// not exist. So a client that wanted to offer "pick a vision-capable model"
// had to parse a sentence -- which is precisely the defect the typed URN was
// introduced to remove. The reason was half-delivered: a stable machine-
// readable CODE with no machine-readable OPERAND.
//
// TOP-LEVEL, NOT A NESTED "extensions" OBJECT. RFC 7807 section 3.2 defines
// extension members as additional members of the problem object itself:
//
//	{"type":"urn:rigrun:error:vision:model_cannot_see","title":"...",
//	 "status":400,"detail":"...","model":"llama3.2:3b","requested_model":"auto"}
//
// A nested envelope would have been less work -- no custom marshaller, and the
// OpenAPI schema would have been one more named property. It was rejected
// because ProblemDetails's own doc comment says it "implements RFC 7807", and
// shipping a shape that is not RFC 7807 under that sentence is this repo's
// most-filed defect class wearing new clothes: a document asserting a control
// the code does not have. If the claim is kept, the shape has to earn it.
//
// A RESERVED MEMBER IS NEVER OVERWRITTEN, AND THAT IS THE WHOLE RISK OF
// FLATTENING. Nesting cannot collide; flattening can. An extension named
// "status" or "type" that reached the wire would rewrite the exact fields a
// renderer keys on -- turning a refusal into a different refusal, silently.
// So the reserved set is refused TWICE: once in With, at the call site, where
// the log line names the caller's own key, and again in MarshalJSON, which is
// the only path to the wire and therefore the only place the guarantee can
// actually be made. A struct literal that sets Extensions directly still
// cannot overwrite a core member.
//
// A REFUSAL ALWAYS REACHES THE WIRE. MarshalJSON never fails because of an
// extension. A value that will not marshal is dropped and logged, because the
// alternative is WriteProblem's encoder erroring after WriteHeader has already
// sent the status -- an empty body where a 400 with a reason belonged. The
// extension is the addition; the problem document is the contract.
//
// THIS IS NOT A FALLBACK. Dropping a bad extension substitutes nothing and
// invents nothing: the member is absent, and absence is the honest report of a
// value that could not be carried (P3-297). What would be a fallback is
// writing "unknown" into it.

// reservedProblemMembers are the six members ProblemDetails itself defines.
// An extension may not use these names. Keyed by the JSON name, because that
// is what collides on the wire -- not the Go field name.
var reservedProblemMembers = map[string]bool{
	"type":     true,
	"title":    true,
	"status":   true,
	"detail":   true,
	"instance": true,
	"trace_id": true,
}

// IsReservedProblemMember reports whether key names one of the six core
// members of a problem document and therefore cannot be an extension.
//
// Exported so a test can assert the guard covers exactly the struct's own
// JSON tags rather than a hand-copied list that drifts when a field is added.
func IsReservedProblemMember(key string) bool { return reservedProblemMembers[key] }

// With attaches an RFC 7807 extension member and returns p, so a constructor
// reads as one expression:
//
//	return ProblemModelCannotSeeImages(model, instance).With("model", model)
//
// Refuses, with a log line and no change, when the key is empty, names a
// reserved member, or carries a value encoding/json cannot represent. All
// three are programming errors in THIS repository -- none is reachable from a
// request -- so the loud answer belongs in the log rather than in the response
// a user is about to read.
func (p *ProblemDetails) With(key string, value any) *ProblemDetails {
	if p == nil {
		return p
	}
	if key == "" {
		log.Printf("PROBLEM_EXTENSION_REFUSED | type=%s | an extension member must have a name", p.Type)
		return p
	}
	if IsReservedProblemMember(key) {
		log.Printf("PROBLEM_EXTENSION_REFUSED | type=%s key=%s | %s is a core member of the problem document and cannot be an extension", p.Type, key, key)
		return p
	}
	if _, err := json.Marshal(value); err != nil {
		log.Printf("PROBLEM_EXTENSION_REFUSED | type=%s key=%s err=%v | the value cannot be represented in JSON", p.Type, key, err)
		return p
	}
	if p.Extensions == nil {
		p.Extensions = make(map[string]any, 2)
	}
	p.Extensions[key] = value
	return p
}

// Extension returns the named extension member and whether it was present.
//
// Present-and-nil and absent are different answers and this reports them
// differently, which is the point of returning the bool at all (P3-297).
func (p *ProblemDetails) Extension(key string) (any, bool) {
	if p == nil || p.Extensions == nil {
		return nil, false
	}
	v, ok := p.Extensions[key]
	return v, ok
}

// problemCore is ProblemDetails's six members with their JSON tags, and
// WITHOUT a MarshalJSON method -- which is what stops MarshalJSON below from
// recursing into itself.
//
// The tags are duplicated from ProblemDetails deliberately and
// TestProblemCoreMatchesProblemDetailsTags fails the day the two disagree.
// A generated map[string]any would not need the duplication, but marshalling a
// map sorts the keys, which would silently reorder every problem document this
// product has ever emitted.
type problemCore struct {
	Type     string `json:"type"`
	Title    string `json:"title"`
	Status   int    `json:"status"`
	Detail   string `json:"detail,omitempty"`
	Instance string `json:"instance,omitempty"`
	TraceID  string `json:"trace_id,omitempty"`
}

// MarshalJSON writes the six core members in their declared order, then the
// extension members after them, sorted by name so the bytes are deterministic.
//
// Value receiver on purpose: WriteProblem encodes a *ProblemDetails, but tests
// and the odd handler marshal a value, and a pointer receiver would make those
// two paths emit different documents -- which is the shape of defect this row
// exists to close, not one to add.
func (p ProblemDetails) MarshalJSON() ([]byte, error) {
	core, err := json.Marshal(problemCore{
		Type:     p.Type,
		Title:    p.Title,
		Status:   p.Status,
		Detail:   p.Detail,
		Instance: p.Instance,
		TraceID:  p.TraceID,
	})
	if err != nil {
		// The six core members are strings and an int. This cannot happen, and
		// if it ever does the honest answer is the error, not a partial
		// document: there is nothing left to send.
		return nil, err
	}
	if len(p.Extensions) == 0 {
		return core, nil
	}

	keys := make([]string, 0, len(p.Extensions))
	for k := range p.Extensions {
		keys = append(keys, k)
	}
	sort.Strings(keys)

	var buf bytes.Buffer
	// core always has at least type/title/status, so it is never "{}" and the
	// trailing byte is always '}'.
	buf.Write(core[:len(core)-1])
	for _, k := range keys {
		if k == "" || IsReservedProblemMember(k) {
			// Second net. With refuses these at the call site; this is the
			// guarantee for a struct literal that set Extensions directly.
			log.Printf("PROBLEM_EXTENSION_DROPPED | type=%s key=%q | a core member cannot be overwritten by an extension", p.Type, k)
			continue
		}
		value, vErr := json.Marshal(p.Extensions[k])
		if vErr != nil {
			log.Printf("PROBLEM_EXTENSION_DROPPED | type=%s key=%s err=%v | the value cannot be represented in JSON; the problem is sent without it", p.Type, k, vErr)
			continue
		}
		name, nErr := json.Marshal(k)
		if nErr != nil {
			log.Printf("PROBLEM_EXTENSION_DROPPED | type=%s key=%q err=%v | the member name cannot be represented in JSON", p.Type, k, nErr)
			continue
		}
		buf.WriteByte(',')
		buf.Write(name)
		buf.WriteByte(':')
		buf.Write(value)
	}
	buf.WriteByte('}')
	return buf.Bytes(), nil
}

// UnmarshalJSON is MarshalJSON's inverse: the six core members into their
// fields, everything else into Extensions.
//
// It exists because three tests in internal/server decode a response body into
// a ProblemDetails, and a type that can emit a member it cannot read back is a
// type whose round trip silently loses data. Also the shape a Go client would
// need.
func (p *ProblemDetails) UnmarshalJSON(data []byte) error {
	var core problemCore
	if err := json.Unmarshal(data, &core); err != nil {
		return err
	}
	var all map[string]json.RawMessage
	if err := json.Unmarshal(data, &all); err != nil {
		return err
	}

	p.Type = core.Type
	p.Title = core.Title
	p.Status = core.Status
	p.Detail = core.Detail
	p.Instance = core.Instance
	p.TraceID = core.TraceID
	p.Extensions = nil

	for k, raw := range all {
		if IsReservedProblemMember(k) {
			continue
		}
		var v any
		if err := json.Unmarshal(raw, &v); err != nil {
			return fmt.Errorf("problem extension %q: %w", k, err)
		}
		if p.Extensions == nil {
			p.Extensions = make(map[string]any, len(all))
		}
		p.Extensions[k] = v
	}
	return nil
}
