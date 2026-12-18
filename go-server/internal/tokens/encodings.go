// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package tokens

// EncodingForModel returns the tiktoken encoding name for a given model.
func EncodingForModel(model string) string {
	switch model {
	case "gpt-4o", "gpt-4o-mini":
		return "o200k_base"
	default:
		// Claude models and GPT-4 use cl100k_base
		return "cl100k_base"
	}
}
