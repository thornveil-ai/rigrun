// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import "github.com/thornveil-ai/rigrun/internal/llm"

// visionSupportForTest is the ONE table, reached from the server package's
// tests without letting any production file here grow a second opinion.
func visionSupportForTest(model string) (supported bool, known bool) {
	return llm.VisionSupport(model)
}
