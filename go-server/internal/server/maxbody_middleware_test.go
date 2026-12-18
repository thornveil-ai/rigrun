// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// readAllHandler drains the body and reports whether it read cleanly. A body
// past the MaxBytesReader limit fails on read, which is how the limit surfaces.
func readAllHandler(t *testing.T, gotErr *bool, gotLen *int) http.Handler {
	t.Helper()
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, err := io.ReadAll(r.Body)
		*gotErr = err != nil
		*gotLen = len(b)
	})
}

func postBody(path string, size int) *http.Request {
	return httptest.NewRequest(http.MethodPost, path, strings.NewReader(strings.Repeat("a", size)))
}

// The default limit applies to endpoints with no override.
func TestMaxBodyMiddlewareEnforcesDefault(t *testing.T) {
	t.Parallel()

	var failed bool
	var n int
	h := MaxBodyMiddleware(1000, nil)(readAllHandler(t, &failed, &n))

	h.ServeHTTP(httptest.NewRecorder(), postBody("/v1/conversations", 500))
	if failed {
		t.Errorf("a body under the limit was rejected (read %d bytes)", n)
	}

	h.ServeHTTP(httptest.NewRecorder(), postBody("/v1/conversations", 5000))
	if !failed {
		t.Error("a body over the limit was accepted")
	}
}

// An overridden path gets its larger limit. This is the regression for chat
// completions rejecting at 1 MB while reporting an 8 MB limit: the handler had
// raised its own ceiling, which a handler cannot do.
func TestMaxBodyMiddlewarePathOverrideRaisesTheLimit(t *testing.T) {
	t.Parallel()

	var failed bool
	var n int
	h := MaxBodyMiddleware(1000, map[string]int64{"/v1/chat/completions": 100000})(
		readAllHandler(t, &failed, &n))

	// 50 KB: far past the default, well within the override.
	h.ServeHTTP(httptest.NewRecorder(), postBody("/v1/chat/completions", 50000))
	if failed {
		t.Errorf("override did not take effect; body rejected after %d bytes", n)
	}
	if n != 50000 {
		t.Errorf("read %d bytes, want 50000", n)
	}
}

// The override must be scoped to its path and not leak to other endpoints.
func TestMaxBodyMiddlewareOverrideDoesNotLeak(t *testing.T) {
	t.Parallel()

	var failed bool
	var n int
	h := MaxBodyMiddleware(1000, map[string]int64{"/v1/chat/completions": 100000})(
		readAllHandler(t, &failed, &n))

	h.ServeHTTP(httptest.NewRecorder(), postBody("/v1/admin/config", 50000))
	if !failed {
		t.Error("the chat override loosened an unrelated endpoint")
	}
}

// A handler may still tighten the limit; several endpoints rely on that.
func TestMaxBodyMiddlewareHandlerCanStillTighten(t *testing.T) {
	t.Parallel()

	var failed bool
	var n int
	inner := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.Body = http.MaxBytesReader(w, r.Body, 100)
		b, err := io.ReadAll(r.Body)
		failed = err != nil
		n = len(b)
	})
	h := MaxBodyMiddleware(100000, nil)(inner)

	h.ServeHTTP(httptest.NewRecorder(), postBody("/v1/tools", 5000))
	if !failed {
		t.Errorf("handler's tighter limit was ignored (read %d bytes)", n)
	}
}

// GET carries no body to limit.
func TestMaxBodyMiddlewareIgnoresNonMutatingMethods(t *testing.T) {
	t.Parallel()

	var failed bool
	var n int
	h := MaxBodyMiddleware(10, nil)(readAllHandler(t, &failed, &n))

	req := httptest.NewRequest(http.MethodGet, "/v1/models", nil)
	h.ServeHTTP(httptest.NewRecorder(), req)
	if failed {
		t.Error("GET was body-limited")
	}
}

// The configured chat override must actually be the chat constant. A mismatch
// here reproduces the original bug exactly: an endpoint whose advertised limit
// and enforced limit disagree.
func TestChatEndpointOverrideMatchesItsAdvertisedLimit(t *testing.T) {
	t.Parallel()

	var failed bool
	var n int
	h := MaxBodyMiddleware(MaxRequestBodySize, map[string]int64{
		"/v1/chat/completions": MaxChatRequestBodySize,
	})(readAllHandler(t, &failed, &n))

	// Just over the global 1 MB limit — the size that used to 413.
	h.ServeHTTP(httptest.NewRecorder(), postBody("/v1/chat/completions", MaxRequestBodySize+1024))
	if failed {
		t.Errorf("a 1 MB+ chat body was still rejected; read %d bytes", n)
	}
}
