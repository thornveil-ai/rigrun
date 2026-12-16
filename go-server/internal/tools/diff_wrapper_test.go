// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package tools

import "testing"

func TestComputeEditDiff(t *testing.T) {
	t.Parallel()

	d := ComputeEditDiff("test.txt", "old", "new")
	if d == nil {
		t.Fatal("expected diff")
	}
}

func TestComputeWriteDiff(t *testing.T) {
	t.Parallel()

	d := ComputeWriteDiff("test.txt", "", "new")
	if d == nil {
		t.Fatal("expected diff")
	}
}

func TestPreviewWrite(t *testing.T) {
	t.Parallel()

	d := PreviewWrite("test.txt", "old", "new")
	if d == nil {
		t.Fatal("expected diff")
	}
}
