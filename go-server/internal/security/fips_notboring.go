//go:build !boringcrypto

// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package security

// isBoringCryptoEnabled returns false when built without BoringCrypto.
// This file is compiled by default (when boringcrypto build tag is not set).
func isBoringCryptoEnabled() bool {
	return false
}
