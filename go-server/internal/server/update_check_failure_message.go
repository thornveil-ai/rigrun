// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

// FINISH.md P0-2704 / P0-2981. What a failed update check is allowed to say.
//
// The endpoint used to return `err.Error()` verbatim, which on a blocked
// outbound path produced a sentence containing a proxy diagnostic, a numbered
// socket refusal, the full API URL and the repository path. Every one of
// those is the transport talking to a developer; none of them is a limit a
// person can act on, and the repository path is a deployment detail that
// P0-2421 records as the one thing about this feed that keeps changing.
//
// THE RULE THIS ENCODES, from WAVES.md: a degraded path STATES THE LIMIT, and
// it does not hand the reader an errand. No URL, no command, no "go and
// check" -- if RigRun can act it acts, and if it cannot it says what it could
// not do.
//
// Classification is by TYPE, never by matching the text of a wrapped error:
// the text is what we are trying to stop depending on, and a string match on
// it would break silently the first time a message is reworded.

import (
	"context"
	"errors"
	"net"
	"net/url"

	"github.com/thornveil-ai/rigrun/internal/updater"
)

// updateCheckFailureMessage maps a failed update check to the sentence the
// client is allowed to see. The caller is expected to log err separately --
// the operator keeps the transport detail, the user gets the limit.
func updateCheckFailureMessage(err error) string {
	if err == nil {
		// Not reachable from the handler, and stated rather than assumed: an
		// empty message here would reproduce the exact P1-19 defect this
		// endpoint was rebuilt to remove, where a broken check read as
		// healthy. Fail loud instead.
		return "The update check failed for an unrecorded reason."
	}

	switch {
	case errors.Is(err, context.DeadlineExceeded):
		return "The update check timed out. RigRun will try again on the next check."

	case errors.Is(err, context.Canceled):
		return "The update check was cancelled before it finished."
	}

	var status *updater.UpstreamStatusError
	if errors.As(err, &status) {
		switch {
		case status.StatusCode == 401 || status.StatusCode == 403:
			return "The release host refused the update check. This is usually a rate limit, and it clears on its own."
		case status.StatusCode == 404:
			return "There are no published releases to update to yet."
		case status.StatusCode >= 500:
			return "The release host is not answering correctly right now. RigRun will try again on the next check."
		default:
			return "The release host declined the update check. RigRun will try again on the next check."
		}
	}

	var netErr net.Error
	var urlErr *url.Error
	if errors.As(err, &netErr) || errors.As(err, &urlErr) {
		return "RigRun could not reach the release host, so it cannot tell whether an update exists. Nothing has changed on this machine."
	}

	// Everything else: a malformed response, an unreadable body, a request
	// that could not be built. The user cannot act on the distinction.
	return "The update check did not complete, so RigRun cannot tell whether an update exists."
}
