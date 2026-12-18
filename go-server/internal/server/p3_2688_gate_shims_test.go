// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"github.com/thornveil-ai/rigrun/internal/llm"
	"github.com/thornveil-ai/rigrun/internal/tools"
)

// The two GATING predicates, named once so the P3-2688 test reads as a
// statement about behaviour rather than about import paths.
func thinkingGate(model string) bool { return llm.IsThinkingCapableModel(model) }
func toolsGate(model string) bool    { return tools.SupportsTools(model) }
