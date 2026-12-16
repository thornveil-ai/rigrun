// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/auth"
	"github.com/thornveil-ai/rigrun/internal/backend"
	"github.com/thornveil-ai/rigrun/internal/llm"
	"github.com/thornveil-ai/rigrun/internal/streaming"
)

// P1-8 — nothing registered a stream.
//
// The registry was constructed in cmd/serve, StartCleanup ran against it, and
// Stop drained it — while Register, Cancel, MarkComplete, MarkError, Touch and
// ActiveForUser had zero callers outside the registry's own tests. The map was
// empty for the life of the process, so the cleanup goroutine swept nothing,
// the per-user cap refused nothing, and there was no way to cancel a stream.
//
// These tests refuse to call the registry directly. They drive the real
// endpoints through the server's own middleware chain (buildHandler) over a
// real socket:
//
//   - POST /v1/chat/completions with stream:true, cancelled mid-flight via
//     DELETE /v1/streams/{id}, and observed to stop.
//   - The (cap+1)th concurrent stream, observed to be refused with 429.
//
// The backend is a mock that emits a chunk every few milliseconds until its
// context is cancelled, so "the stream stopped" is observable as the backend
// goroutine returning, not merely as the socket closing.

// slowStreamBackend emits chunks on an interval until ctx is done. started
// closes on the first chunk; stopped closes when the generator returns, which
// is the fact that proves cancellation reached the backend.
type slowStreamBackend struct {
	*backend.MockBackend

	startOnce sync.Once
	started   chan struct{}

	mu       sync.Mutex
	stops    int
	ctxEnded bool
}

func newSlowStreamBackend() *slowStreamBackend {
	b := &slowStreamBackend{
		MockBackend: backend.NewMockBackend(),
		started:     make(chan struct{}),
	}
	b.DefaultModel = "slow-model"
	b.ChatStreamWithOptionsFunc = func(ctx context.Context, _ string, _ []llm.Message, _ *llm.Options, cb llm.StreamCallback) error {
		ticker := time.NewTicker(10 * time.Millisecond)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				b.mu.Lock()
				b.stops++
				b.ctxEnded = true
				b.mu.Unlock()
				return ctx.Err()
			case <-ticker.C:
				cb(llm.StreamChunk{Content: "tok "})
				b.startOnce.Do(func() { close(b.started) })
			}
		}
	}
	return b
}

func (b *slowStreamBackend) cancelledByContext() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.ctxEnded
}

type streamRig struct {
	ts      *httptest.Server
	srv     *Server
	jwt     string
	backend *slowStreamBackend
}

// newStreamRig builds a server with a real StreamRegistry at the given cap.
func newStreamRig(t *testing.T, maxPerUser int) *streamRig {
	t.Helper()

	mock := newSlowStreamBackend()

	jwtSvc, err := auth.NewJWTService(auth.JWTConfig{
		Issuer:         "rigrun-stream-test",
		AccessTokenTTL: time.Hour,
	})
	if err != nil {
		t.Fatalf("NewJWTService: %v", err)
	}

	metrics := streaming.NewStreamMetrics()
	reg := streaming.NewStreamRegistry(metrics, streaming.WithMaxPerUser(maxPerUser))
	if got := reg.MaxPerUser(); got != maxPerUser {
		t.Fatalf("rig invariant broken: cap = %d, want %d", got, maxPerUser)
	}

	s := NewServerWithConfig(0, ServerConfig{
		Backend:        mock,
		JWTService:     jwtSvc,
		StreamRegistry: reg,
		StreamMetrics:  metrics,
	})

	handler, err := s.buildHandler()
	if err != nil {
		t.Fatalf("buildHandler: %v", err)
	}
	if s.rateLimiter != nil {
		t.Cleanup(s.rateLimiter.Stop)
	}

	token, err := jwtSvc.GenerateAccessToken(
		"stream-owner", "admin", []string{"read", "write", "admin", "tools"},
		"session-under-test", false, "device-under-test",
	)
	if err != nil {
		t.Fatalf("GenerateAccessToken: %v", err)
	}

	ts := httptest.NewServer(handler)
	t.Cleanup(func() {
		// Cancel anything still running so the server can close promptly.
		_ = reg.Shutdown(context.Background())
		ts.Close()
	})

	return &streamRig{ts: ts, srv: s, jwt: token, backend: mock}
}

// openStream starts a streaming chat completion and returns the live response.
// The caller owns closing the body.
func (r *streamRig) openStream(t *testing.T, prompt string) *http.Response {
	t.Helper()

	body, err := json.Marshal(ChatCompletionRequest{
		Model:    "slow-model",
		Messages: []ChatMessage{{Role: "user", Content: prompt}},
		Stream:   true,
	})
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	req, err := http.NewRequest(http.MethodPost, r.ts.URL+"/v1/chat/completions", bytes.NewReader(body))
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+r.jwt)

	resp, err := r.ts.Client().Do(req)
	if err != nil {
		t.Fatalf("POST /v1/chat/completions: %v", err)
	}
	return resp
}

// cancelStream issues DELETE /v1/streams/{id} and returns the status code.
func (r *streamRig) cancelStream(t *testing.T, id string) (int, string) {
	t.Helper()

	req, err := http.NewRequest(http.MethodDelete, r.ts.URL+"/v1/streams/"+id, nil)
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	req.Header.Set("Authorization", "Bearer "+r.jwt)

	resp, err := r.ts.Client().Do(req)
	if err != nil {
		t.Fatalf("DELETE /v1/streams/%s: %v", id, err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, strings.TrimSpace(string(raw))
}

// listStreams reads GET /v1/streams.
func (r *streamRig) listStreams(t *testing.T) StreamListResponse {
	t.Helper()

	req, err := http.NewRequest(http.MethodGet, r.ts.URL+"/v1/streams", nil)
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	req.Header.Set("Authorization", "Bearer "+r.jwt)

	resp, err := r.ts.Client().Do(req)
	if err != nil {
		t.Fatalf("GET /v1/streams: %v", err)
	}
	defer resp.Body.Close()

	var out StreamListResponse
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		t.Fatalf("decode /v1/streams: %v", err)
	}
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /v1/streams = %d", resp.StatusCode)
	}
	return out
}

// A stream cancelled mid-flight must actually stop: the backend's generator
// returns because its context was cancelled, and the response body ends.
func TestStreamCancelledMidFlightStops(t *testing.T) {
	rig := newStreamRig(t, 4)

	resp := rig.openStream(t, "keep going")
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		raw, _ := io.ReadAll(resp.Body)
		t.Fatalf("stream did not start: %d %s", resp.StatusCode, raw)
	}

	// The id must be discoverable before the first chunk. Without it a client
	// has nothing to cancel with.
	streamID := resp.Header.Get("X-Stream-Id")
	if streamID == "" {
		t.Fatal("no X-Stream-Id header: the client has no id to cancel with")
	}

	// Wait for the generation to be genuinely under way, so this is a
	// mid-flight cancellation and not a race with startup.
	select {
	case <-rig.backend.started:
	case <-time.After(5 * time.Second):
		t.Fatal("backend never produced a chunk")
	}

	// The registry must know about it. This is the registration that did not
	// exist: without it, Cancel below has nothing to find.
	listed := rig.listStreams(t)
	if listed.Active != 1 {
		t.Fatalf("GET /v1/streams reports %d active streams, want 1 — the stream was never registered", listed.Active)
	}
	if listed.Streams[0].ID != streamID {
		t.Errorf("registered id = %q, want %q", listed.Streams[0].ID, streamID)
	}

	// Read some chunks so there is a before-and-after to compare.
	reader := bufio.NewReader(resp.Body)
	readSomeSSE(t, reader, 2)

	if status, body := rig.cancelStream(t, streamID); status != http.StatusOK {
		t.Fatalf("DELETE /v1/streams/%s = %d %s", streamID, status, body)
	}

	// The body must end. If cancellation did not reach the generator this
	// blocks until the read deadline and the test fails.
	drained := make(chan error, 1)
	go func() {
		_, err := io.Copy(io.Discard, reader)
		drained <- err
	}()
	select {
	case <-drained:
	case <-time.After(10 * time.Second):
		t.Fatal("stream did not stop within 10s of being cancelled")
	}

	// The decisive assertion: the backend generator exited because its context
	// was cancelled. A closed socket alone would not prove the server stopped
	// generating.
	deadline := time.Now().Add(5 * time.Second)
	for !rig.backend.cancelledByContext() && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if !rig.backend.cancelledByContext() {
		t.Fatal("backend generation was never cancelled: the stream kept producing tokens after DELETE")
	}

	// And it must be gone from the registry.
	after := rig.listStreams(t)
	if after.Active != 0 {
		t.Errorf("cancelled stream still listed as active: %+v", after.Streams)
	}
}

// Exceeding the per-user cap must be refused with 429 before the stream
// starts — not queued, and not accepted and then killed.
func TestConcurrentStreamCapRefuses(t *testing.T) {
	const maxStreams = 2
	rig := newStreamRig(t, maxStreams)

	var open []*http.Response
	t.Cleanup(func() {
		for _, resp := range open {
			resp.Body.Close()
		}
	})

	for i := 0; i < maxStreams; i++ {
		resp := rig.openStream(t, fmt.Sprintf("stream %d", i))
		open = append(open, resp)
		if resp.StatusCode != http.StatusOK {
			raw, _ := io.ReadAll(resp.Body)
			t.Fatalf("stream %d of %d was refused: %d %s", i+1, maxStreams, resp.StatusCode, raw)
		}
		// Read one event so the handler has certainly registered and is
		// streaming, rather than still being set up.
		readSomeSSE(t, bufio.NewReader(resp.Body), 1)
	}

	if got := rig.listStreams(t).Active; got != maxStreams {
		t.Fatalf("active streams = %d, want %d", got, maxStreams)
	}

	// One over.
	refused := rig.openStream(t, "one too many")
	defer refused.Body.Close()
	raw, _ := io.ReadAll(refused.Body)

	if refused.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("stream %d of a %d-stream cap returned %d, want 429 — the cap refused nothing.\nbody: %s",
			maxStreams+1, maxStreams, refused.StatusCode, raw)
	}

	// FINISH.md P3-3224. The requirement here is unchanged and correct -- the
	// refusal must name the limit and how to act on it, or the caller is sent to
	// read source. What changed is WHERE each half is required to live.
	//
	// This used to assert that problem.Detail CONTAINS
	// `streaming.MaxPerUserEnv` and the literal "DELETE /v1/streams/". Detail is
	// the sentence a user reads mid-chat, and P0-2701 removed exactly those two
	// errands from it on purpose: an environment variable and an HTTP verb are
	// homework this product has a standing rule against. So this file and
	// p0_2701_the_stream_limit_is_not_homework_test.go asserted CONTRADICTORY
	// things about one string, and the package has been deterministically red
	// since before wave 70 opened.
	//
	// The reflex repair is to reword the product back, which satisfies this test
	// and reintroduces the defect. The operands are not gone; they moved to
	// where RFC 7807 puts them (P0-341), and BOTH halves are asserted below,
	// which is strictly more than the two substring checks proved.
	var problem ProblemDetails
	if err := json.Unmarshal(raw, &problem); err != nil {
		t.Fatalf("refusal body is not a problem document: %v (%s)", err, raw)
	}

	// The human half: the sentence states the limit that was enforced and an
	// action the reader can take without leaving the app.
	if !strings.Contains(problem.Detail, itoa(maxStreams)) {
		t.Errorf("the refusal does not name the limit it enforced (%d): %q",
			maxStreams, problem.Detail)
	}
	if !strings.Contains(strings.ToLower(problem.Detail), "stop") {
		t.Errorf("the refusal names no control the reader already has: %q", problem.Detail)
	}
	for _, errand := range []string{streaming.MaxPerUserEnv, "DELETE /v1/streams/"} {
		if strings.Contains(problem.Detail, errand) {
			t.Errorf("the sentence a user reads hands out the errand %q again: %q",
				errand, problem.Detail)
		}
	}

	// The machine half: a non-human caller still gets both operands, on the
	// document and on the listing rather than inside prose.
	if got, ok := problem.Extensions["max_concurrent_streams"]; !ok {
		t.Errorf("max_concurrent_streams is not an extension member; a client has "+
			"nothing to read: %v", problem.Extensions)
	} else if fmt.Sprint(got) != itoa(maxStreams) {
		t.Errorf("max_concurrent_streams = %v, want %d", got, maxStreams)
	}

	// Freeing a slot must let the next stream in — the cap is a concurrency
	// limit, not a quota that stays spent.
	listed := rig.listStreams(t)
	if status, body := rig.cancelStream(t, listed.Streams[0].ID); status != http.StatusOK {
		t.Fatalf("cancel to free a slot: %d %s", status, body)
	}

	var admitted *http.Response
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		candidate := rig.openStream(t, "after freeing a slot")
		if candidate.StatusCode == http.StatusOK {
			admitted = candidate
			break
		}
		candidate.Body.Close()
		time.Sleep(20 * time.Millisecond)
	}
	if admitted == nil {
		t.Fatal("cancelling a stream did not free a slot: the cap never recovers")
	}
	admitted.Body.Close()
}

// GET /v1/streams must report the limits, so a 429 can be understood and the
// cap changed without reading source.
func TestStreamListReportsConfiguredLimits(t *testing.T) {
	rig := newStreamRig(t, 7)

	listed := rig.listStreams(t)
	if listed.MaxConcurrent != 7 {
		t.Errorf("max_concurrent = %d, want 7", listed.MaxConcurrent)
	}
	if listed.ConfigEnvVar != streaming.MaxPerUserEnv {
		t.Errorf("config_env_var = %q, want %q", listed.ConfigEnvVar, streaming.MaxPerUserEnv)
	}
	if listed.IdleTimeoutSecs <= 0 || listed.MaxDurationSecs <= 0 {
		t.Errorf("reaping thresholds not reported: idle=%d max=%d",
			listed.IdleTimeoutSecs, listed.MaxDurationSecs)
	}
}

// One user must not be able to cancel — or probe for — another's stream.
func TestCancelForeignStreamIsNotFound(t *testing.T) {
	rig := newStreamRig(t, 4)

	resp := rig.openStream(t, "mine")
	defer resp.Body.Close()
	streamID := resp.Header.Get("X-Stream-Id")
	if streamID == "" {
		t.Fatal("no X-Stream-Id header")
	}
	select {
	case <-rig.backend.started:
	case <-time.After(5 * time.Second):
		t.Fatal("backend never produced a chunk")
	}

	jwtSvc := rig.srv.jwtService
	intruderToken, err := jwtSvc.GenerateAccessToken(
		"someone-else", "admin", []string{"read", "write", "admin", "tools"},
		"other-session", false, "other-device",
	)
	if err != nil {
		t.Fatalf("GenerateAccessToken: %v", err)
	}

	req, err := http.NewRequest(http.MethodDelete, rig.ts.URL+"/v1/streams/"+streamID, nil)
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	req.Header.Set("Authorization", "Bearer "+intruderToken)
	got, err := rig.ts.Client().Do(req)
	if err != nil {
		t.Fatalf("DELETE: %v", err)
	}
	defer got.Body.Close()

	if got.StatusCode != http.StatusNotFound {
		t.Errorf("cross-user cancel = %d, want 404", got.StatusCode)
	}
	if rig.backend.cancelledByContext() {
		t.Error("another user's DELETE stopped the stream")
	}
}

// The cap is configuration. An unreadable value must be refused, not silently
// replaced by the default — a resource control quietly set to a different
// number is the failure this ledger is about.
func TestStreamCapConfigurationIsValidated(t *testing.T) {
	t.Run("default when unset", func(t *testing.T) {
		t.Setenv(streaming.MaxPerUserEnv, "")
		n, source, err := streaming.ResolveMaxPerUser()
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if n != streaming.DefaultMaxConcurrentStreams {
			t.Errorf("cap = %d, want the documented default %d", n, streaming.DefaultMaxConcurrentStreams)
		}
		if source != "default" {
			t.Errorf("source = %q, want %q", source, "default")
		}
	})

	t.Run("environment override", func(t *testing.T) {
		t.Setenv(streaming.MaxPerUserEnv, "12")
		n, source, err := streaming.ResolveMaxPerUser()
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if n != 12 {
			t.Errorf("cap = %d, want 12", n)
		}
		if source != streaming.MaxPerUserEnv {
			t.Errorf("source = %q, want %q", source, streaming.MaxPerUserEnv)
		}
	})

	for _, bad := range []string{"0", "-1", "banana", "1001", "8787.0"} {
		t.Run("refuses "+bad, func(t *testing.T) {
			t.Setenv(streaming.MaxPerUserEnv, bad)
			if n, _, err := streaming.ResolveMaxPerUser(); err == nil {
				t.Errorf("%s=%q was accepted as %d instead of refused", streaming.MaxPerUserEnv, bad, n)
			}
		})
	}
}

// readSomeSSE reads up to n non-empty SSE lines, failing if the stream stalls.
func readSomeSSE(t *testing.T, reader *bufio.Reader, n int) {
	t.Helper()

	type line struct {
		text string
		err  error
	}
	lines := make(chan line, 1)
	go func() {
		for {
			text, err := reader.ReadString('\n')
			lines <- line{text, err}
			if err != nil {
				return
			}
		}
	}()

	seen := 0
	deadline := time.After(10 * time.Second)
	for seen < n {
		select {
		case l := <-lines:
			if l.err != nil {
				t.Fatalf("stream ended after %d of %d events: %v", seen, n, l.err)
			}
			if strings.HasPrefix(l.text, "data:") {
				seen++
			}
		case <-deadline:
			t.Fatalf("stream stalled after %d of %d events", seen, n)
		}
	}
}
