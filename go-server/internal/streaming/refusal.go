// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package streaming

import "strconv"

// TooManyConcurrentDetail is the sentence a person reads when the per-user
// stream cap refuses them.
//
// FINISH.md P0-307. It lives here because TWO front doors enforce one cap:
// internal/server's chat streams and internal/server/imagegenapi's image
// generations. imagegenapi cannot import internal/server (it is a
// subpackage of it), so wiring the second door to the same registry would
// otherwise have meant a second sentence -- one capability with two
// implementations of its refusal, which is this repository's most-filed
// defect and the reason the wording would drift the first time either was
// edited.
//
// WHAT IT DELIBERATELY DOES NOT SAY, and [[P3-3224]] is the row that
// settled it: no environment variable and no HTTP route. Both are homework,
// and the product already offers the cancel through a control. The
// machine-readable operand travels as the `max_concurrent_streams`
// extension on the problem document, which is where RFC 7807 puts it.
func TooManyConcurrentDetail(maxPerUser int) string {
	return "RigRun is already writing " + strconv.Itoa(maxPerUser) +
		" answers for you at once, which is as many as it runs at a time. " +
		"Stop one of them and send this again."
}
