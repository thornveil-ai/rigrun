// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package llm

import "errors"

// UserFacing returns the half of an error that was written for a person.
//
// FINISH.md P0-1645. `ClientError` carries two things on purpose: a `Message`
// this package composes from what it OBSERVED --
//
//	nothing is listening at http://127.0.0.1:1, and no ollama binary was
//	found on PATH or in the usual install locations -- Ollama does not
//	appear to be installed
//
// -- and a `Cause`, the transport error underneath it. `Error()` concatenates
// both, because that is what an error string is for: a log, a wrapped return,
// an operator reading a stack.
//
// Every HTTP handler in this repository then wrote `err.Error()` into a
// response body, so the sentence a user actually read on the Models screen
// ended:
//
//	Get "http://127.0.0.1:1/api/tags": dial tcp: connectex: No connection
//	could be made because the target machine actively refused it.
//
// A correct diagnosis followed by a Winsock string. The curated half existed
// the whole time and had, measured at wave 61, ZERO readers outside this
// package -- the classification work P0-164 and P0-194 did was being thrown
// away at every boundary where it mattered.
//
// So this is the boundary function: the composed sentence when there is one,
// the raw error when there is not, and never both. A handler that wants the
// cause should log it, which is where a cause belongs.
func UserFacing(err error) string {
	if err == nil {
		return ""
	}
	var ce *ClientError
	if errors.As(err, &ce) && ce.Message != "" {
		return ce.Message
	}
	return err.Error()
}
