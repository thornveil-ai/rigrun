// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package egresscensus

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
// This package was added in Wave 47 (P0-229) and shipped without this file for
// one wave, which is how the gate is supposed to behave: a NEW package is the
// one case where "it obviously does not need it" is most persuasive and least
// checkable. egresscensus installs a recorder on http.DefaultTransport and
// drives real client constructors — several of which read configuration that
// resolves under the data dir — so the persuasive reading was also wrong.
func init() { testhome.Isolate() }
