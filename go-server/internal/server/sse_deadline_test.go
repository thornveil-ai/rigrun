package server

import (
	"net/http/httptest"
	"testing"
	"time"
)

// A ResponseRecorder supports no deadline control, so the helper must report
// failure rather than panic or pretend. The stream still has to work.
func TestExtendSSEDeadlineDegradesGracefully(t *testing.T) {
	t.Parallel()
	w := httptest.NewRecorder()
	if extendSSEDeadline(w) {
		t.Error("claimed deadline control over a recorder that has none")
	}
	// Must not panic, and must still be usable for logging the fallback.
	beginSSEStream(w, "test")
}

// deadlineWriter is a ResponseWriter that supports SetWriteDeadline, which is
// what a real *http.response provides.
type deadlineWriter struct {
	*httptest.ResponseRecorder
	deadlines []time.Time
}

func (d *deadlineWriter) SetWriteDeadline(t time.Time) error {
	d.deadlines = append(d.deadlines, t)
	return nil
}

// When the server does support deadlines, every event must push it forward.
// This is the whole mechanism: without it a stream dies at WriteTimeout no
// matter how healthy it is.
func TestExtendSSEDeadlinePushesTheDeadlineForward(t *testing.T) {
	t.Parallel()
	d := &deadlineWriter{ResponseRecorder: httptest.NewRecorder()}

	before := time.Now()
	if !extendSSEDeadline(d) {
		t.Fatal("deadline extension failed on a writer that supports it")
	}
	if len(d.deadlines) != 1 {
		t.Fatalf("expected 1 deadline set, got %d", len(d.deadlines))
	}
	got := d.deadlines[0]
	if !got.After(before.Add(SSEWriteWindow - time.Second)) {
		t.Errorf("deadline %v is not ~%v in the future", got, SSEWriteWindow)
	}
}

// The window must exceed the 15-second heartbeat interval, or an idle-but-alive
// stream would trip its own deadline between beats.
func TestSSEWriteWindowExceedsHeartbeatInterval(t *testing.T) {
	t.Parallel()
	const heartbeat = 15 * time.Second
	if SSEWriteWindow <= heartbeat*2 {
		t.Errorf("SSEWriteWindow (%v) leaves too little margin over the %v heartbeat",
			SSEWriteWindow, heartbeat)
	}
}

// The logging middleware wraps every response. If that wrapper does not expose
// Unwrap, http.ResponseController cannot reach the writer that implements
// SetWriteDeadline, and every extendSSEDeadline call in the server becomes a
// no-op — capping all streaming at the absolute WriteTimeout.
func TestResponseWriterWrapperSupportsDeadlineExtension(t *testing.T) {
	base := &deadlineWriter{ResponseRecorder: httptest.NewRecorder()}
	wrapped := newResponseWriter(base)

	if !extendSSEDeadline(wrapped) {
		t.Fatal("extendSSEDeadline failed through the logging wrapper; SSE streams will be truncated at WriteTimeout")
	}
	if len(base.deadlines) == 0 {
		t.Error("the deadline never reached the underlying writer")
	}
}
