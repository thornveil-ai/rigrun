// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package httputil

import "github.com/thornveil-ai/rigrun/internal/testhome"

// P1-26: keep this package's tests out of the developer's real ~/.rigrun.
//
// Present in EVERY test package on purpose, including the ones that plainly do
// not need it. Judging per package which ones "touch the home directory" is
// exactly the reasoning that let internal/server/authapi write the real
// lockout_state.json and lock Jesse out of his own account: authapi does not
// name ~/.rigrun anywhere in its own source and reaches it three calls down.
// See internal/testhome.
//
// 37C: this package had NO test file until P3-217's added one, which is why the
// gate went red rather than this being copied in with the rest. That is the
// gate working -- a package crosses from "no tests" to "tests" exactly once,
// and that is the moment the isolation has to arrive with them.
func init() { testhome.Isolate() }
