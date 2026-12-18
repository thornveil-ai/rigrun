// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package auth

import "testing"

func TestLogNotifier_SendPasswordReset(t *testing.T) {
	t.Parallel()

	var n Notifier = &LogNotifier{}
	if err := n.SendPasswordReset("user@example.com", "abc123"); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
}
