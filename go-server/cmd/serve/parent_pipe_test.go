// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package main

import (
	"io"
	"testing"
	"time"
)

func TestParentPipeCloseRequestsShutdown(t *testing.T) {
	r, w := io.Pipe()
	ch := watchParentPipe(r)

	select {
	case <-ch:
		t.Fatal("watchParentPipe channel closed before pipe writer closed")
	case <-time.After(50 * time.Millisecond):
	}

	_ = w.Close()

	select {
	case <-ch:
	case <-time.After(1 * time.Second):
		t.Fatal("watchParentPipe channel did not close within 1s of writer close")
	}
}
