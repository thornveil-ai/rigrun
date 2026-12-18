// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package research

import (
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
	"time"
)

// FINISH.md P0-2664.
//
// executeSearch tried SearxNG, and when it failed it entered a five-second
// backoff UNCONDITIONALLY -- including when the failure was a refused TCP
// connection, which is what a stranger's machine returns for the dev
// docker-compose default `http://localhost:8888`. Measured over six
// consecutive queries on the owner's box: 5.67 s per query of which 5.0 s was
// the sleep, 88% of the search phase, on a provider that is not installed.
//
// The retry is worth spending on a provider that might answer (rate limiting,
// a slow response, a 5xx). It is not worth spending on one that refused the
// connection, and "refused the connection" is a STRUCTURAL fact -- a TCP dial
// -- rather than a string to match, which matters because Go's refusal text is
// "connection refused" on Linux and "connectex: No connection could be made
// because the target machine actively refused it" on Windows.

// closedPort returns a loopback address with nothing listening on it, by
// binding and immediately releasing one.
func closedPort(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("could not bind a probe port: %v", err)
	}
	addr := ln.Addr().(*net.TCPAddr)
	_ = ln.Close()
	return "http://127.0.0.1:" + strconv.Itoa(addr.Port)
}

func TestP0_2664_RefusedConnectionIsNotWorthARetry(t *testing.T) {
	ctx := context.Background()

	if searxngWorthRetrying(ctx, closedPort(t)) {
		t.Error("a port that refuses the connection was judged worth a 5 s retry")
	}

	// A listener that answers is worth retrying: the failure could have been a
	// 429 or a 503, which is what the backoff was written for.
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusTooManyRequests)
	}))
	defer srv.Close()
	if !searxngWorthRetrying(ctx, srv.URL) {
		t.Error("a reachable instance that rate-limited was judged not worth a retry -- the backoff exists for exactly this case")
	}
}

// The round trip the row measured: the whole search call, with SearxNG pointed
// at a closed port. At HEAD this takes 5 s plus the DuckDuckGo leg. The
// assertion is on the SEARXNG leg alone so the test does not depend on
// DuckDuckGo's latency or on this machine having a network at all -- it times
// the two calls the fix is about.
func TestP0_2664_ClosedPortCostsNoBackoff(t *testing.T) {
	dead := closedPort(t)
	ctx := context.Background()

	start := time.Now()
	if searxngWorthRetrying(ctx, dead) {
		// Reproduce what executeSearch used to do unconditionally.
		select {
		case <-ctx.Done():
		case <-time.After(searxngRetryBackoff):
		}
	}
	elapsed := time.Since(start)

	if elapsed >= searxngRetryBackoff {
		t.Errorf("a closed SearxNG port still cost %v; the backoff is %v and it is being spent on a provider that refused the connection", elapsed, searxngRetryBackoff)
	}
}
