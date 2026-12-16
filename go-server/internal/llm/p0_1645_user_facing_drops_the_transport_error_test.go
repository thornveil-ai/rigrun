// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package llm

import (
	"errors"
	"fmt"
	"strings"
	"testing"
)

// FINISH.md P0-1645 — the curated half of a ClientError is what a person sees.
//
// MEASURED IN THE PACKAGED APP: Settings -> Models -> Download on a machine
// with no engine produced a toast reading
//
//	Failed to list local models: nothing is listening at http://127.0.0.1:1,
//	and no ollama binary was found ... Ollama does not appear to be
//	installed. Get "http://127.0.0.1:1/api/tags": dial tcp: connectex: No
//	connection could be made because the target machine actively refused it.
//
// The first half is this package doing exactly what P0-164 and P0-194 asked of
// it. The second half is `Error()` appending `Cause`, which is correct for a
// log and wrong for a toast, and `server.go` was writing `err.Error()`.
//
// The two directions are asserted separately because they fail differently: a
// UserFacing that returned the Cause would be the shipped defect, and one that
// returned "" for an ordinary error would delete a diagnosis entirely.
func TestUserFacingKeepsTheDiagnosisAndDropsTheTransportError(t *testing.T) {
	transport := errors.New(
		`Get "http://127.0.0.1:1/api/tags": dial tcp: connectex: No connection could be ` +
			`made because the target machine actively refused it.`)
	diagnosis := "nothing is listening at http://127.0.0.1:1, and no ollama binary was found " +
		"on PATH or in the usual install locations -- Ollama does not appear to be installed"

	err := &ClientError{Type: ErrTypeNotInstalled, Message: diagnosis, Cause: transport}

	// The shape that shipped, kept here so the regression is legible rather
	// than merely detected.
	if !strings.Contains(err.Error(), "connectex") {
		t.Fatalf("fixture is wrong: Error() no longer carries the cause, so this test proves nothing")
	}

	got := UserFacing(err)
	if got != diagnosis {
		t.Errorf("UserFacing dropped or altered the diagnosis:\n got %q\nwant %q", got, diagnosis)
	}
	if strings.Contains(got, "connectex") || strings.Contains(got, "dial tcp") {
		t.Errorf("UserFacing still carries the transport error: %q", got)
	}
}

func TestUserFacingReachesThroughAWrap(t *testing.T) {
	inner := &ClientError{
		Type:    ErrTypeNotRunning,
		Message: "nothing is listening at http://127.0.0.1:11434 (the connection was refused).",
		Cause:   errors.New("dial tcp 127.0.0.1:11434: connectex: refused"),
	}
	wrapped := fmt.Errorf("listing models: %w", inner)

	if got := UserFacing(wrapped); got != inner.Message {
		t.Errorf("UserFacing did not reach through the wrap:\n got %q\nwant %q", got, inner.Message)
	}
}

func TestUserFacingDoesNotSwallowAnOrdinaryError(t *testing.T) {
	plain := errors.New("the model name was empty")
	if got := UserFacing(plain); got != "the model name was empty" {
		t.Errorf("an ordinary error must pass through unchanged, got %q", got)
	}
	if got := UserFacing(nil); got != "" {
		t.Errorf("nil must produce an empty string, got %q", got)
	}
	// A ClientError with no composed sentence has nothing curated to return,
	// so it must fall back rather than render as an empty toast.
	empty := &ClientError{Type: ErrTypeUnknown, Cause: errors.New("boom")}
	if got := UserFacing(empty); !strings.Contains(got, "boom") {
		t.Errorf("a ClientError with no Message must fall back to the error, got %q", got)
	}
}
