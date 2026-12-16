// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package llm

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
)

// FINISH.md P0-164 -- "Ollama is not running" while Ollama was running.
//
// The measured failure was:
//
//	REQUEST_ERROR | tier=Local model=gemma4:12b error=Ollama is not running
//	POST /v1/chat/completions | 502 | 30.027s
//
// with Ollama listening on 11434 and serving /api/tags the whole time. The
// 30.027s is the tell: the 30s http.Client.Timeout expired, and because
// errors.Is(err, context.DeadlineExceeded) is FALSE for a client-level
// timeout, the code fell past its timeout guard into the blanket
// "return ErrNotRunning".
//
// Each case below asserts BOTH halves: the class it must be, and the class it
// must NOT be. Asserting only "some error came back" is what let one sentence
// stand in for five different states for as long as it did.

// stallServer accepts the connection and then never answers.
func stallServer(t *testing.T) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-r.Context().Done():
		case <-time.After(2 * time.Second):
		}
	}))
	t.Cleanup(srv.Close)
	return srv
}

// closedPort returns an address guaranteed to have nothing listening: bind it,
// read the port, close it.
func closedPort(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("could not bind a probe port: %v", err)
	}
	addr := ln.Addr().String()
	if err := ln.Close(); err != nil {
		t.Fatalf("could not release the probe port: %v", err)
	}
	return addr
}

func mustNotSay(t *testing.T, err error, forbidden string) {
	t.Helper()
	if err == nil {
		t.Fatalf("expected an error, got nil")
	}
	if strings.Contains(err.Error(), forbidden) {
		t.Errorf("error message claims %q, which was not observed.\n  got: %v", forbidden, err)
	}
}

func mustSay(t *testing.T, err error, want string) {
	t.Helper()
	if err == nil {
		t.Fatalf("expected an error, got nil")
	}
	if !strings.Contains(err.Error(), want) {
		t.Errorf("error message does not name the observation %q.\n  got: %v", want, err)
	}
}

// clientTimeoutError reproduces, exactly, what http.Client.Timeout throws:
// net.Error with Timeout() == true, and errors.Is(err, context.DeadlineExceeded)
// == FALSE. Measured on go1.24.12/windows before writing any of this.
type clientTimeoutError struct{}

func (clientTimeoutError) Error() string {
	return "context deadline exceeded (Client.Timeout exceeded while awaiting headers)"
}
func (clientTimeoutError) Timeout() bool   { return true }
func (clientTimeoutError) Temporary() bool { return true }

// THE MEASURED BUG, pinned at the branch that got it wrong.
//
// This is the one case that reproduces the exact report:
//
//	REQUEST_ERROR | tier=Local model=gemma4:12b error=Ollama is not running
//	POST /v1/chat/completions | 502 | 30.027s
//
// A 30s http.Client.Timeout expires. The guard the old code used --
// errors.Is(err, context.DeadlineExceeded) -- is FALSE for that error, so it
// fell straight past its own timeout branch into the blanket "not running",
// while Ollama was listening on 11434 and serving /api/tags with four models.
//
// Asserted against the classifier directly rather than through a socket,
// because what is being pinned is a decision, and a decision should not be
// reachable only by getting a race to land the right way.
func TestClassify_ClientTimeoutIsNotAnAbsentServer(t *testing.T) {
	t.Parallel()
	client := NewClientWithConfig(&ClientConfig{
		BaseURL: "http://127.0.0.1:11434",
		Timeout: 30 * time.Second,
	})

	// Wrapped the way net/http wraps it, so the classifier has to unwrap.
	wrapped := &url.Error{Op: "Post", URL: "http://127.0.0.1:11434/api/chat", Err: clientTimeoutError{}}

	// The premise, stated rather than assumed: this is why the old guard missed.
	if errors.Is(wrapped, context.DeadlineExceeded) {
		t.Fatal("premise broken: this error is supposed NOT to satisfy errors.Is(context.DeadlineExceeded)")
	}

	err := client.classifyTransportError(context.Background(), wrapped)

	if !IsTimeout(err) {
		t.Errorf("a client-level timeout must be classified as a timeout, got: %v", err)
	}
	if IsNotRunning(err) {
		t.Errorf("a client-level timeout must NOT be classified as 'not running'. got: %v", err)
	}
	if IsNotInstalled(err) {
		t.Errorf("a client-level timeout must NOT be classified as 'not installed'. got: %v", err)
	}
	mustNotSay(t, err, "Ollama is not running")
	mustSay(t, err, "no response from Ollama at http://127.0.0.1:11434")
	// The budget that ran out is part of the observation.
	mustSay(t, err, "30s")
}

// STATE: reachable but too slow. This is the exact shape of the measured bug.
func TestClassify_Stall_IsTimeoutNotAbsence(t *testing.T) {
	t.Parallel()
	srv := stallServer(t)

	client := NewClientWithConfig(&ClientConfig{
		BaseURL:    srv.URL,
		Timeout:    400 * time.Millisecond,
		MaxRetries: 1,
	})

	_, err := client.Chat(context.Background(), "gemma4:12b", []Message{{Role: "user", Content: "hi"}})
	if err == nil {
		t.Fatal("a server that never answers must produce an error")
	}
	if !IsTimeout(err) {
		t.Errorf("a stall must be classified as a timeout, got: %v", err)
	}
	if IsNotRunning(err) {
		t.Errorf("a stall must NOT be classified as 'not running' -- the server accepted the connection. got: %v", err)
	}
	if IsNotInstalled(err) {
		t.Errorf("a stall must NOT be classified as 'not installed'. got: %v", err)
	}
	// The regression in one line: this is the sentence the user was shown.
	mustNotSay(t, err, "Ollama is not running")
	mustSay(t, err, "no response from Ollama")
}

// Same state, streaming path -- the path a chat completion actually takes.
func TestClassify_Stall_StreamingIsTimeoutNotAbsence(t *testing.T) {
	t.Parallel()
	srv := stallServer(t)

	client := NewClientWithConfig(&ClientConfig{BaseURL: srv.URL, Timeout: 30 * time.Second})

	// ChatStream builds its own http.Client with no timeout, so the only
	// deadline is the caller's context -- the other half of the timeout
	// taxonomy, and a separate finding in its own right.
	ctx, cancel := context.WithTimeout(context.Background(), 400*time.Millisecond)
	defer cancel()

	err := client.ChatStream(ctx, "gemma4:12b", []Message{{Role: "user", Content: "hi"}}, func(StreamChunk) {
		t.Error("no chunk can arrive from a server that never answers")
	})
	if err == nil {
		t.Fatal("a stalled stream must produce an error")
	}
	if !IsTimeout(err) {
		t.Errorf("a stalled stream must be classified as a timeout, got: %v", err)
	}
	if IsNotRunning(err) {
		t.Errorf("a stalled stream must NOT be classified as 'not running'. got: %v", err)
	}
	mustNotSay(t, err, "Ollama is not running")
}

// STATE: not reachable. A refused dial is the one observation that licenses
// "nothing is listening".
func TestClassify_ConnectionRefused_NamesWhatWasObserved(t *testing.T) {
	t.Parallel()
	addr := closedPort(t)

	client := NewClientWithConfig(&ClientConfig{
		BaseURL:    "http://" + addr,
		Timeout:    2 * time.Second,
		MaxRetries: 1,
	})

	err := client.CheckRunning(context.Background())
	if err == nil {
		t.Fatal("a closed port must produce an error")
	}
	if IsTimeout(err) {
		t.Errorf("a refused connection is not a timeout. got: %v", err)
	}
	// Which of the two it is depends on whether this machine has an ollama
	// binary -- and that is precisely the distinction being asserted: the code
	// must have LOOKED, not guessed.
	if !IsNotRunning(err) && !IsNotInstalled(err) {
		t.Fatalf("a refused connection must be 'not running' or 'not installed', got: %v", err)
	}
	mustSay(t, err, "nothing is listening at http://"+addr)
	if IsNotRunning(err) {
		mustSay(t, err, "the connection was refused")
		// It used to end "start it with: ollama serve", and this line asserted
		// that it did. FINISH.md P0-445: agentic_handlers.go streams
		// `"Chat error: " + err.Error()` straight into the SSE a user is
		// watching, so this is one of the most-read sentences in the product
		// and it was a shell command.
		//
		// RigRun STARTS OLLAMA ITSELF -- `setup:start-ollama` is proven, the
		// packaged app already auto-starts the daemon, and chat.json's
		// `error.offer.startOllama` is the button. The machine-readable half
		// (ErrTypeNotRunning, which the renderer keys that button off) was
		// already carrying the meaning; the English was competing with it by
		// telling the user to go and do the same job by hand.
		//
		// WHAT THE ROW IS ACTUALLY ABOUT SURVIVES INTACT. The name of this
		// test is "NamesWhatWasObserved", and the observation is not the
		// command -- it is that a binary was FOUND and is not answering. That
		// is still asserted, and more precisely than before: the path.
		mustSay(t, err, "is not running")
		mustSay(t, err, "Ollama is installed at")
	} else {
		mustSay(t, err, "no ollama binary was found")
	}
	// BOTH branches now. The else branch already refused to name the command
	// -- "never tell someone to start a binary that is not there" -- which was
	// the right rule reached for half the reason. The command does not belong
	// in either: the product has a button for it.
	mustNotSay(t, err, "ollama serve")
}

// STATE: the caller withdrew. Reported as "request timed out" before P0-164.
func TestClassify_CallerCancelled_IsNotATimeout(t *testing.T) {
	t.Parallel()
	srv := stallServer(t)

	client := NewClientWithConfig(&ClientConfig{BaseURL: srv.URL, Timeout: 30 * time.Second, MaxRetries: 1})

	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		time.Sleep(150 * time.Millisecond)
		cancel()
	}()

	err := client.ChatStream(ctx, "gemma4:12b", []Message{{Role: "user", Content: "hi"}}, func(StreamChunk) {})
	if err == nil {
		t.Fatal("a cancelled stream must produce an error")
	}
	if !IsCanceled(err) {
		t.Errorf("a caller cancellation must be classified as cancelled, got: %v", err)
	}
	if IsTimeout(err) {
		t.Errorf("a caller cancellation is not a timeout -- nothing was slow. got: %v", err)
	}
	if IsNotRunning(err) {
		t.Errorf("a caller cancellation is not an absent server. got: %v", err)
	}
	mustSay(t, err, "cancelled before it finished")
}

// STATE: reachable, and it refused the request. Distinct from all of the above.
func TestClassify_ServerRefusedRequest_NamesTheServersOwnReason(t *testing.T) {
	t.Parallel()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte("{\"error\":\"model requires more system memory than is available\"}"))
	}))
	t.Cleanup(srv.Close)

	client := NewClientWithConfig(&ClientConfig{BaseURL: srv.URL, Timeout: 2 * time.Second, MaxRetries: 1})

	_, err := client.Chat(context.Background(), "gemma4:12b", []Message{{Role: "user", Content: "hi"}})
	if err == nil {
		t.Fatal("an HTTP 500 must produce an error")
	}
	if IsNotRunning(err) || IsTimeout(err) || IsNotInstalled(err) {
		t.Errorf("a server that answered is neither absent nor slow. got: %v", err)
	}
	mustSay(t, err, "model requires more system memory")
	mustNotSay(t, err, "Ollama is not running")
}

// POSITIVE CONTROL. Without this, a client that failed every request would pass
// every case above.
func TestClassify_HealthyServer_Succeeds(t *testing.T) {
	t.Parallel()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte("{\"model\":\"gemma4:12b\",\"message\":{\"role\":\"assistant\",\"content\":\"hello\"},\"done\":true}"))
	}))
	t.Cleanup(srv.Close)

	client := NewClientWithConfig(&ClientConfig{BaseURL: srv.URL, Timeout: 2 * time.Second, MaxRetries: 1})

	if err := client.CheckRunning(context.Background()); err != nil {
		t.Fatalf("a healthy server must produce no error from CheckRunning, got: %v", err)
	}

	resp, err := client.Chat(context.Background(), "gemma4:12b", []Message{{Role: "user", Content: "hi"}})
	if err != nil {
		t.Fatalf("a healthy server must produce no error from Chat, got: %v", err)
	}
	if resp.Message.Content != "hello" {
		t.Fatalf("positive control did not round-trip the response: %+v", resp)
	}
}
