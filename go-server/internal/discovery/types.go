// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package discovery

import "time"

// Source names where an endpoint came from, so the ledger can group by it and
// a reader can tell "this is my laptop" from "this is a machine on my tailnet".
type Source string

const (
	// SourceLocal is this machine: the well-known serving ports on 127.0.0.1.
	SourceLocal Source = "local"
	// SourceTailscale is a peer on the user's tailnet. Their machine, their
	// weights, their network — this is local-first, not cloud.
	SourceTailscale Source = "tailscale"
	// SourceLAN is an opt-in subnet sweep. It is a scan, and it says so.
	SourceLAN Source = "lan"
	// SourceCloud is a hosted provider reached with a key. Not produced by this
	// package yet; declared so callers do not invent a second spelling.
	SourceCloud Source = "cloud"
	// SourceConfigured is an endpoint the user typed in or used before. These
	// always produce a result, including a refusal, because a user who
	// configured an address is owed an answer about it.
	SourceConfigured Source = "configured"
)

// ContentField records where the answer text was found in the completion.
//
// Recorded because two of three healthy models on the reference box answered
// via reasoning while a probe reading only content marked them dead. Content is
// preferred when both carry text: content is the answer, reasoning is how the
// model got there.
type ContentField string

const (
	// FieldContent means choices[0].message.content carried the text.
	FieldContent ContentField = "content"
	// FieldReasoning means the text arrived only under reasoning.
	FieldReasoning ContentField = "reasoning"
	// FieldNone means the model returned nothing usable in either field, even
	// with the full token budget. That is a failure, and it is reported as one.
	FieldNone ContentField = "none"
)

// ProbeResult is one endpoint at one moment in time.
//
// Exactly one of Serving, ReachableNotServing and Refused is non-nil. All three
// keys are always present in JSON — a consumer reads the shape, it does not
// guess from absence.
type ProbeResult struct {
	Endpoint string `json:"endpoint"`
	Source   Source `json:"source"`
	// Peer is the hostname when one is known, null otherwise. A tailnet peer
	// has one; a raw address does not.
	Peer *string `json:"peer"`
	// LatencyMS is network reachability — the TCP connect — not completion
	// time. Completion time is per model, in ModelProbe.CompletionMS.
	LatencyMS int64     `json:"latency_ms"`
	ProbedAt  time.Time `json:"probed_at"`

	Serving             *Serving `json:"serving"`
	ReachableNotServing *Reason  `json:"reachable_not_serving"`
	Refused             *Reason  `json:"refused"`
}

// Reason is a refusal with its cause. There is no refusal without one.
type Reason struct {
	Reason string `json:"reason"`
}

// Serving is what an endpoint advertised and what survived the round-trip.
type Serving struct {
	// Models holds only ids that returned usable text. An id in here has been
	// proven, not claimed. Never null; empty means nothing answered.
	Models []ModelProbe `json:"models"`
	// AdvertisedButDead holds every id /v1/models listed that failed the
	// round-trip, each with the reason it failed. REQUIRED, not optional: the
	// reference proxy advertised three models and served none, and a shape with
	// nowhere to say that produces a UI that cannot say it.
	AdvertisedButDead []DeadModel `json:"advertised_but_dead"`
	// DuplicateIDs holds ids /v1/models returned more than once. An upstream
	// defect, reported rather than silently collapsed.
	DuplicateIDs []string `json:"duplicate_ids"`
}

// ModelProbe is one model that completed a round-trip.
type ModelProbe struct {
	ID string `json:"id"`
	// Answered is always true for a model in Serving.Models. It is carried
	// anyway so that a caller reads a proof rather than inferring one from
	// presence in a list.
	Answered bool `json:"answered"`
	// CompletionMS is how long the chat completion took, wall clock.
	CompletionMS int64 `json:"completion_ms"`
	// ContentField says where the text was found.
	ContentField ContentField `json:"content_field"`
	// ReasoningModel is true when the response carried a non-empty reasoning
	// field — the model thinks before it answers, and a caller sizing a token
	// budget needs to know that.
	ReasoningModel bool `json:"reasoning_model"`
	// ProbeTokens is usage.completion_tokens for the probe, so a later reader
	// can tell "the budget was too small" from "the model is broken". Zero
	// means the server reported no usage, not that no tokens were spent.
	ProbeTokens int `json:"probe_tokens"`
}

// DeadModel is an id that was advertised and could not deliver.
type DeadModel struct {
	ID     string `json:"id"`
	Reason string `json:"reason"`
	// Unchecked separates "was never asked" from "did not answer".
	//
	// The sweep has a budget and each model has a deadline; when the budget
	// runs out first the remaining probes are cancelled. Those models produced
	// no evidence either way, and reporting them beside genuine failures put
	// four working models under "Found but not usable" with the reason
	// "context canceled" -- a verdict on the model derived from a fact about
	// the prober.
	//
	// Three verdicts, not two: clean, broken, and COULD NOT CHECK. This field
	// is the third one, which the rest of this repository already runs on.
	Unchecked bool `json:"unchecked"`
}

// IsServing reports whether at least one model on this endpoint proved itself.
//
// This is the only place the word "offered" is decided, and it is decided from
// a completed round-trip.
func (r ProbeResult) IsServing() bool {
	return r.Serving != nil && len(r.Serving.Models) > 0
}

// AnsweredModelIDs returns the ids that completed a round-trip, in probe order.
func (r ProbeResult) AnsweredModelIDs() []string {
	if r.Serving == nil {
		return nil
	}
	out := make([]string, 0, len(r.Serving.Models))
	for _, m := range r.Serving.Models {
		if m.Answered {
			out = append(out, m.ID)
		}
	}
	return out
}

// SweepResult is one source swept once.
//
// A sweep of speculative ports reports the endpoints that answered at the TCP
// level, not one refusal per closed port: a hundred "connection refused" lines
// for ports nobody claimed is noise, and EndpointsScanned records the scope so
// the omission is visible rather than silent. SourceConfigured is the exception
// — every configured endpoint produces a result, refusals included, because a
// user who typed an address is owed an answer about it.
type SweepResult struct {
	Source     Source    `json:"source"`
	StartedAt  time.Time `json:"started_at"`
	DurationMS int64     `json:"duration_ms"`
	// EndpointsScanned is how many host:port pairs were attempted.
	EndpointsScanned int           `json:"endpoints_scanned"`
	Results          []ProbeResult `json:"results"`
	// Refused is set when the source itself could not be swept — tailscale not
	// installed, the daemon stopped, LAN sweep not enabled. Never a silent
	// empty success.
	Refused *Reason `json:"refused"`
	// Notes are things that happened worth saying: peers skipped because they
	// were offline, subnets declined as too large.
	Notes []string `json:"notes"`
}
