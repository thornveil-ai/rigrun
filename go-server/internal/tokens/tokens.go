// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package tokens

import (
	"sync"

	"github.com/pkoukk/tiktoken-go"
)

var encodingCache sync.Map

// CountTokens returns the exact BPE token count for the given text and encoding.
// Supported encodings: "cl100k_base", "o200k_base"
func CountTokens(text string, encoding string) (int, error) {
	enc, err := getEncoding(encoding)
	if err != nil {
		return 0, err
	}
	tokens := enc.Encode(text, nil, nil)
	return len(tokens), nil
}

// CountTokensForModel returns the token count using the appropriate encoding for the model.
func CountTokensForModel(text string, model string) (int, error) {
	encoding := EncodingForModel(model)
	return CountTokens(text, encoding)
}

func getEncoding(name string) (*tiktoken.Tiktoken, error) {
	if cached, ok := encodingCache.Load(name); ok {
		return cached.(*tiktoken.Tiktoken), nil
	}
	enc, err := tiktoken.GetEncoding(name)
	if err != nil {
		return nil, err
	}
	// Use LoadOrStore to avoid a double-store race: two goroutines may both
	// miss the initial Load and call GetEncoding concurrently. LoadOrStore
	// ensures only one encoding instance is retained per name.
	actual, _ := encodingCache.LoadOrStore(name, enc)
	return actual.(*tiktoken.Tiktoken), nil
}
