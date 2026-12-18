// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package backend

import (
	"strings"
	"testing"
)

// A gate in front of the model ends a stream by writing its own payload and
// then [DONE]. That payload unmarshals cleanly into a chunk with no choices, so
// it used to pass through as an empty delta and the stream "finished" normally
// — the user got a half-written answer reported as a success.
func TestDecodeStreamAbortRecognisesAGateAbort(t *testing.T) {
	t.Parallel()

	line := `{"signet_abort": true, "reason": "output character count 129 exceeds scope-drift cap 88 (max_tokens=20 * 4 * (1+0.1))", "correlation_id": "851279b0", "stage": "inspection", "check": "scope_drift"}`

	abort := decodeStreamAbort(line)
	if abort == nil {
		t.Fatal("a real gate abort was not recognised")
	}

	desc := abort.Describe()
	for _, want := range []string{"scope_drift", "inspection", "851279b0", "exceeds scope-drift cap"} {
		if !strings.Contains(desc, want) {
			t.Errorf("Describe() lost %q: %s", want, desc)
		}
	}
}

// An ordinary completion chunk must not be mistaken for an abort.
func TestDecodeStreamAbortIgnoresNormalChunks(t *testing.T) {
	t.Parallel()

	for _, line := range []string{
		`{"choices":[{"delta":{"content":"hello"}}],"model":"m"}`,
		`{"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5}}`,
		`{"id":"chatcmpl-1","object":"chat.completion.chunk","choices":[{"delta":{}}]}`,
		`[DONE]`,
		``,
	} {
		if got := decodeStreamAbort(line); got != nil {
			t.Errorf("normal chunk treated as an abort: %s", line)
		}
	}
}

// signet_abort: false is not an abort — the key being present is not enough.
func TestDecodeStreamAbortRequiresTheFlagToBeTrue(t *testing.T) {
	t.Parallel()

	if got := decodeStreamAbort(`{"signet_abort": false, "reason": "fine"}`); got != nil {
		t.Error("signet_abort:false was treated as an abort")
	}
}

// Malformed JSON carrying the marker must not panic or half-decode.
func TestDecodeStreamAbortHandlesMalformedPayloads(t *testing.T) {
	t.Parallel()

	if got := decodeStreamAbort(`{"signet_abort": true, `); got != nil {
		t.Error("truncated JSON was decoded as a valid abort")
	}
}

// An abort with no detail still produces a usable message rather than an empty
// string, so the log line is never just "stream aborted upstream: ".
func TestAbortDescribeAlwaysSaysSomething(t *testing.T) {
	t.Parallel()

	a := &streamAbort{Aborted: true}
	if got := a.Describe(); strings.TrimSpace(got) == "" {
		t.Error("Describe() returned nothing for a detail-free abort")
	}
}
