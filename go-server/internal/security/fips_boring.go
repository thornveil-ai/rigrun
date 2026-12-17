//go:build boringcrypto

// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: Apache-2.0

package security

// isBoringCryptoEnabled returns true when built with BoringCrypto.
// This file is only compiled when the boringcrypto build tag is set.
// Build with: CGO_ENABLED=1 GOEXPERIMENT=boringcrypto
func isBoringCryptoEnabled() bool {
	return true
}
