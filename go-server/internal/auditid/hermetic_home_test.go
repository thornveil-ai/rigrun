// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: Apache-2.0

package auditid

import "github.com/thornveil-ai/rigrun/internal/testhome"

// P1-26: keep this package's tests out of the developer's real ~/.rigrun.
//
// Load-bearing here rather than ceremonial: logAs writes through
// security.GlobalAuditLogger, which lazily creates ~/.rigrun/audit.log on
// first use. Without this the attribution tests below would append to Jesse's
// real, HMAC-chained audit log.
func init() { testhome.Isolate() }
