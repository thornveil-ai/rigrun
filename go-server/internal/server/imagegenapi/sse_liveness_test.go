// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// sse_liveness_test.go — P0-212.
//
// THE SHARP ONE. This handler's generation context was 5 minutes and
// http.Server.WriteTimeout is 300 seconds measured from the START of the
// request, so the transport deadline was never longer than the work it carried
// and always began earlier. A generation that legitimately took four minutes
// was killed by the write deadline while its own context still considered it
// alive — and because every write error was discarded, the handler went on
// writing into a dead connection and returned as though it had succeeded.
//
// That is a GUARANTEED failure, not a risk: no value of the two constants made
// the completion event deliverable on a generation that used its budget.

package imagegenapi

import (
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/streaming"
)

// deadlineRecorder supports SetWriteDeadline, which is what a real
// *http.response provides and httptest.ResponseRecorder does not.
type deadlineRecorder struct {
	*httptest.ResponseRecorder
	mu        sync.Mutex
	deadlines []time.Time
	failWrite bool
}

func (d *deadlineRecorder) SetWriteDeadline(t time.Time) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.deadlines = append(d.deadlines, t)
	return nil
}

func (d *deadlineRecorder) Write(p []byte) (int, error) {
	if d.failWrite {
		return 0, http.ErrHandlerTimeout
	}
	return d.ResponseRecorder.Write(p)
}

func (d *deadlineRecorder) Flush() {}

func (d *deadlineRecorder) count() int {
	d.mu.Lock()
	defer d.mu.Unlock()
	return len(d.deadlines)
}

// Every SSE frame this service writes must roll the write deadline forward.
//
// Reverting the fix fails this test: writeSSEEvent formats and flushes without
// touching the deadline, so nothing ever calls SetWriteDeadline and the count
// is zero.
func TestWriteSSEEventRearmsTheWriteDeadline(t *testing.T) {
	t.Parallel()

	w := &deadlineRecorder{ResponseRecorder: httptest.NewRecorder()}
	before := time.Now()

	if err := writeSSEEvent(w, w, "imagegen_progress", map[string]any{"step": 1}); err != nil {
		t.Fatalf("writeSSEEvent: %v", err)
	}

	if w.count() != 1 {
		t.Fatalf("writeSSEEvent set %d write deadlines, want 1 — every frame of a "+
			"multi-minute generation races the absolute WriteTimeout without it", w.count())
	}
	w.mu.Lock()
	got := w.deadlines[0]
	w.mu.Unlock()
	if !got.After(before.Add(streaming.WriteWindow - time.Second)) {
		t.Errorf("deadline %v is not ~%v in the future", got, streaming.WriteWindow)
	}
}

// A failed write must be REPORTED, not discarded.
//
// The old signature returned nothing and every call site ignored it, so the
// handler kept generating and kept writing into a connection that was already
// gone, then logged a success. Reverting the fix fails this test because
// writeSSEEvent has no error to return.
func TestWriteSSEEventReportsAFailedWrite(t *testing.T) {
	t.Parallel()

	w := &deadlineRecorder{ResponseRecorder: httptest.NewRecorder(), failWrite: true}
	if err := writeSSEEvent(w, w, "imagegen_complete", map[string]any{"ok": true}); err == nil {
		t.Error("a write that failed was reported as a success — this is how a generation " +
			"kept paying a GPU to render output into a dead connection")
	}
}

// THE CONFLICT, stated as an assertion.
//
// generationTimeout is only survivable because the handler arms and rearms its
// write deadline. If the arming were removed, the absolute WriteTimeout would
// bound the stream instead, and this constant would be a promise the transport
// cannot keep. The relationship is recorded here so that changing either value
// without the other is visible.
func TestGenerationTimeoutIsOnlySurvivableBecauseTheStreamIsArmed(t *testing.T) {
	t.Parallel()

	// 300 seconds — internal/server's serverWriteTimeout, which is not
	// importable from here (that package imports this one's siblings). Stated
	// as a literal with its source named, because the point of the test is the
	// comparison, and a comparison against a value copied wrong is worse than
	// none.
	const absoluteWriteTimeout = 300 * time.Second

	if generationTimeout < absoluteWriteTimeout {
		t.Fatalf("generationTimeout (%v) is now shorter than the absolute WriteTimeout (%v); "+
			"this test's premise has changed and it should be rewritten rather than deleted",
			generationTimeout, absoluteWriteTimeout)
	}

	// The rearm window must be long enough that an ordinary gap between
	// progress events does not trip it, and shorter than the generation budget
	// so a wedged generation is still released.
	if streaming.WriteWindow >= generationTimeout {
		t.Errorf("the rearm window (%v) is not shorter than the generation budget (%v); "+
			"a wedged generation would never be released", streaming.WriteWindow, generationTimeout)
	}
	if streaming.WriteWindow <= streaming.DefaultHeartbeatInterval*2 {
		t.Errorf("the rearm window (%v) leaves too little margin over the %v heartbeat; "+
			"an idle-but-alive generation would trip its own deadline between beats",
			streaming.WriteWindow, streaming.DefaultHeartbeatInterval)
	}
}
