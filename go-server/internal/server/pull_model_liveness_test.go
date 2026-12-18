// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// pull_model_liveness_test.go — P0-212.
//
// A model pull runs for minutes and routinely says nothing for stretches of it
// while Ollama verifies a blob. It had NO heartbeat, NO rearm and NO arming at
// all: hard-capped at the absolute 300-second WriteTimeout, which a
// multi-gigabyte pull on a slow link cannot finish inside. The failure arrives
// as a dead connection partway through a download, which reads as a network
// problem rather than as a deadline the server set on itself.
//
// Exactly the shape that killed chat (P0-202), in the handler the census had
// been carrying as a known defect since.

package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/backend"
	"github.com/thornveil-ai/rigrun/internal/llm"
)

// pullingBackend is a MockBackend that also satisfies backend.ModelPuller.
type pullingBackend struct {
	*backend.MockBackend
	pull func(ctx context.Context, name string, cb func(llm.PullProgress)) error
}

func (p *pullingBackend) PullModel(ctx context.Context, name string, cb func(llm.PullProgress)) error {
	return p.pull(ctx, name, cb)
}

func (p *pullingBackend) DeleteModel(context.Context, string) error { return nil }

// recordingDeadlineWriter is a ResponseWriter that supports SetWriteDeadline —
// which is what a real *http.response provides and what httptest.ResponseRecorder
// does not. Every deadline set is recorded so the test can see whether the
// stream was taking itself off the absolute WriteTimeout.
//
// Concurrency-safe because the point of the fix is that a heartbeat goroutine
// and the progress callback both write.
type recordingDeadlineWriter struct {
	*httptest.ResponseRecorder
	mu        sync.Mutex
	deadlines []time.Time
}

func (d *recordingDeadlineWriter) SetWriteDeadline(t time.Time) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.deadlines = append(d.deadlines, t)
	return nil
}

func (d *recordingDeadlineWriter) count() int {
	d.mu.Lock()
	defer d.mu.Unlock()
	return len(d.deadlines)
}

func (d *recordingDeadlineWriter) Flush() {}

func pullRequest(t *testing.T, name string) *http.Request {
	t.Helper()
	body, err := json.Marshal(map[string]string{"name": name})
	if err != nil {
		t.Fatalf("marshalling: %v", err)
	}
	req := httptest.NewRequest(http.MethodPost, "/v1/models/local/pull", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	return req
}

// THE REGRESSION. A pull must arm its write deadline and roll it forward on
// every progress frame.
//
// Reverting the fix fails this test: with no beginSSEStream and no
// extendSSEDeadline, nothing ever calls SetWriteDeadline and the count is zero
// — the pull is back to being hard-capped at the absolute WriteTimeout.
func TestModelPullArmsAndRearmsItsWriteDeadline(t *testing.T) {
	const frames = 4

	mock := backend.NewMockBackend()
	puller := &pullingBackend{
		MockBackend: mock,
		pull: func(_ context.Context, _ string, cb func(llm.PullProgress)) error {
			for i := 0; i < frames; i++ {
				cb(llm.PullProgress{Status: "downloading", Completed: int64(i), Total: frames})
			}
			return nil
		},
	}

	srv := NewServerWithConfig(0, ServerConfig{Auth: NoAuthConfig(), Backend: puller})
	w := &recordingDeadlineWriter{ResponseRecorder: httptest.NewRecorder()}
	srv.router.ServeHTTP(w, pullRequest(t, "gemma4:12b"))

	// One for the arming, one per progress frame, one for the completion event.
	const wantAtLeast = 1 + frames + 1
	if got := w.count(); got < wantAtLeast {
		t.Errorf("the pull set %d write deadlines, want at least %d (1 arming + %d frames + 1 completion).\n"+
			"A pull that never moves its deadline is hard-capped at the absolute WriteTimeout, "+
			"so a large model on a slow link can never finish downloading.\nbody:\n%s",
			got, wantAtLeast, frames, w.Body.String())
	}

	if !strings.Contains(w.Body.String(), `"status":"success"`) {
		t.Errorf("the pull did not report completion.\nbody:\n%s", w.Body.String())
	}
}

// The other half: a pull that is alive but SILENT must still be kept alive.
//
// Ollama emits nothing while it verifies a blob, and arming a 90-second window
// with nothing to rearm it is WORSE than never touching the deadline — it
// shortens the life of the stream from 300 seconds to 90. The heartbeat is what
// makes arming safe, so the two are one change and this test is what stops half
// of it from shipping.
//
// The heartbeat interval is 15 seconds, so the pull is held open a little past
// one tick. There is no shorter honest version: a test that waited less would
// pass with no heartbeat goroutine at all.
func TestSilentModelPullIsKeptAliveByItsHeartbeat(t *testing.T) {
	if testing.Short() {
		t.Skip("holds a silent stream open past one 15-second heartbeat tick")
	}

	mock := backend.NewMockBackend()
	puller := &pullingBackend{
		MockBackend: mock,
		pull: func(ctx context.Context, _ string, _ func(llm.PullProgress)) error {
			// Not one progress frame: this is the blob-verification stretch.
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(17 * time.Second):
			}
			return nil
		},
	}

	srv := NewServerWithConfig(0, ServerConfig{Auth: NoAuthConfig(), Backend: puller})
	w := &recordingDeadlineWriter{ResponseRecorder: httptest.NewRecorder()}
	srv.router.ServeHTTP(w, pullRequest(t, "gemma4:12b"))

	body := w.Body.String()
	if !strings.Contains(body, ": heartbeat") {
		t.Errorf("a pull that produced no progress for 17 seconds emitted no heartbeat.\n"+
			"Its armed %v window would expire with nothing to rearm it, killing the stream "+
			"SOONER than the %v it replaced.\nbody:\n%q",
			SSEWriteWindow, serverWriteTimeout, body)
	}

	// The heartbeat has to carry the deadline forward, not merely write bytes.
	// P0-202's whole finding was that writes do not move an absolute deadline.
	if got := w.count(); got < 3 {
		t.Errorf("only %d write deadlines were set across a 17-second silent pull; "+
			"the heartbeat is writing without rearming, which moves nothing", got)
	}
}
