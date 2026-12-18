// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

//go:build airgap

package cloud

import (
	"errors"

	"github.com/thornveil-ai/rigrun/internal/offline"
)

func init() {
	offline.SetOfflineMode(true)
}

// ErrAirgapMode is returned by all cloud operations when built with the
// airgap build tag. This provides a compile-time guarantee that cloud
// connectivity is stripped from air-gapped deployments.
var ErrAirgapMode = errors.New("cloud operations disabled: built with airgap tag (NIST SC-7)")

// AirgapMode is true when the binary is compiled with -tags airgap.
const AirgapMode = true
