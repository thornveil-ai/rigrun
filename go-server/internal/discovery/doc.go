// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Package discovery finds inference endpoints and proves what they can do.
//
// The rule, and it is the whole package:
//
//	A capability is proven by a completed round-trip, or it is not offered.
//
// This exists because of a real failure. An agent with filesystem access, SSH
// to the box, and a note describing the setup could not find three loaded
// models — 96 GB of weights serving the whole time. Every step of the path
// declared a capability instead of proving one:
//
//   - A stored note named two ports. Both halves were wrong.
//   - GET /v1/models on the surviving port advertised three models, one of them
//     listed twice, and served none of them: 502 for every id.
//   - A probe with max_tokens: 16 came back with content: "" from two healthy
//     reasoning models, because they spent the whole budget thinking.
//   - The text, when the budget was raised, arrived under "reasoning" — not
//     "reasoning_content", and not "content".
//
// So: Probe asks /v1/models for a list of claims, then makes every claim prove
// itself with a chat completion, and reports what happened. Anything advertised
// that fails the round-trip is named in AdvertisedButDead with the reason it
// failed. Duplicated ids are reported in DuplicateIDs rather than silently
// collapsed, because a duplicate is an upstream defect and hiding it helps
// nobody.
//
// Nothing this package emits is named "available". Availability is a conclusion
// a caller draws from Answered; it is never a field a producer asserts.
//
// # Shape
//
// ProbeResult is the frozen contract in §9 of
// _private_docs/INFERENCE-DISCOVERY-DESIGN.md. Exactly one of Serving,
// ReachableNotServing and Refused is non-nil. Callers switch on which.
//
// # Callers
//
// Deliberate zero-callers at time of writing: this package is step 1 of the
// build order in §7 of that design and every other step is a caller —
// `rigrun doctor` (35.5B), server-side GPU detection (35.5C), the discovery
// ledger UI (35.5D) and the agentic gate (35.5E) all land on top of it. The
// package is exported and tested standalone on purpose so that none of them
// has to invent a second shape.
package discovery
