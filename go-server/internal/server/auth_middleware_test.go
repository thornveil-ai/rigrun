// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// auth_middleware_test.go - P4-32 / P3-163: the public-path list, exercised.
//
// Before this file existed a grep for `publicPaths` or `isPublicPath` across
// every _test.go in the tree returned NOTHING. The list that decides which
// endpoints answer a stranger had zero tests, which is how both entries added
// here went missing without anyone noticing: /favicon.ico 401'd at every
// browser that opened a share link, and /v1/desktop/config -- the endpoint
// whose entire job is to report whether auth is on -- required auth to ask.
//
// Every case below carries its opposite. A test that only asserts "the public
// paths are public" passes just as happily against a middleware that
// authenticates nothing at all, which is the strictly worse defect.

package server

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// publicPathProbe runs one unauthenticated request through JWTAuthMiddleware
// and reports both the status and whether the wrapped handler was reached.
//
// Reaching the handler is the fact that matters. A 200 alone could come from
// the middleware writing its own response; "next was called" is the thing the
// public-path branch is for.
func publicPathProbe(t *testing.T, method, path string) (status int, reachedHandler bool) {
	t.Helper()
	var reached bool
	handler := JWTAuthMiddleware(nil, nil)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		reached = true
		w.WriteHeader(http.StatusOK)
	}))
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(method, path, nil))
	return rec.Code, reached
}

// TestPublicPathsAnswerWithoutCredentials pins which paths are reachable by a
// caller holding nothing, in both directions.
func TestPublicPathsAnswerWithoutCredentials(t *testing.T) {
	t.Run("public without a credential", func(t *testing.T) {
		public := []struct {
			path string
			why  string
		}{
			// P4-32.
			{"/favicon.ico", "browsers ask for this unprompted on the share page, which is the one surface a stranger sees"},
			// P3-163.
			{"/v1/desktop/config", "the endpoint whose job is to say whether auth is on cannot require auth to ask"},
			// Pre-existing entries, included so a regression that empties the
			// list is caught here rather than in production.
			{"/health", "liveness probes hold no credential"},
			{"/v1/version", "version is published"},
			{"/api/v1/auth/login", "you cannot present a token you are about to obtain"},
			{"/share/abc123", "a share recipient has no account"},
		}
		for _, tc := range public {
			t.Run(tc.path, func(t *testing.T) {
				status, reached := publicPathProbe(t, "GET", tc.path)
				if status == http.StatusUnauthorized {
					t.Errorf("GET %s = 401 without a credential; %s", tc.path, tc.why)
				}
				if !reached {
					t.Errorf("GET %s never reached the handler; the middleware answered it instead", tc.path)
				}
			})
		}
	})

	// THE NEGATIVE CONTROL. Without this the whole test above passes against a
	// middleware whose auth check has been deleted, which is a strictly worse
	// bug than the two this file was written to fix.
	t.Run("private still refused without a credential", func(t *testing.T) {
		private := []string{
			"/v1/chat/completions",
			"/v1/conversations",
			"/metrics",                            // M-35 removed this from the list on purpose.
			"/v1/desktop/config/../conversations", // not a prefix match
			"/sharepoint",                         // "/share" is a PREFIX rule; this must not match it
		}
		for _, path := range private {
			t.Run(path, func(t *testing.T) {
				status, reached := publicPathProbe(t, "GET", path)
				if status != http.StatusUnauthorized {
					t.Errorf("GET %s = %d without a credential, want 401", path, status)
				}
				if reached {
					t.Errorf("GET %s reached the handler without a credential", path)
				}
			})
		}
	})
}

// TestFaviconIsAnsweredCleanly is the acceptance criterion of P4-32 stated as
// the browser sees it: a share link loads with a clean console.
//
// 204 rather than 404 is the load-bearing part. Chrome logs a 404 as a failed
// resource, so "the path is public now" would have moved the console error
// from an auth failure to a not-found failure and fixed nothing.
func TestFaviconIsAnsweredCleanly(t *testing.T) {
	srv := NewServer(0)
	srv.WithAuth(NoAuthConfig())

	for _, method := range []string{"GET", "HEAD"} {
		t.Run(method, func(t *testing.T) {
			rec := httptest.NewRecorder()
			srv.router.ServeHTTP(rec, httptest.NewRequest(method, "/favicon.ico", nil))

			if rec.Code != http.StatusNoContent {
				t.Errorf("%s /favicon.ico = %d, want %d (No Content). "+
					"401 is the original defect; 404 is still a console error in Chrome, "+
					"which is the entire thing P4-32 is about.",
					method, rec.Code, http.StatusNoContent)
			}
			if body := rec.Body.Len(); body != 0 {
				t.Errorf("%s /favicon.ico returned %d bytes; 204 must carry no body", method, body)
			}
		})
	}
}

// TestDesktopConfigIsAskableBeforeAuthenticating states P3-163's grouped half.
//
// THE REQUEST GOES THROUGH THE MIDDLEWARE, not straight at srv.router. The
// first draft of this test did the latter and PASSED against a build with the
// publicPaths entry deleted -- it was asserting the handler's payload, which
// was never in question, while its name claimed something about auth. That is
// the same instrument failure P0-88 is about, reproduced here in the act of
// fixing it, which is a fair measure of how easy the mistake is.
//
// The response is asserted to contain auth_enabled, because that field is the
// reason the endpoint is public at all. If a later change made the payload
// depend on the caller, this is the test that has to be argued with.
func TestDesktopConfigIsAskableBeforeAuthenticating(t *testing.T) {
	srv := NewServer(0)
	srv.WithAuth(NoAuthConfig())

	handler := JWTAuthMiddleware(nil, nil)(srv.router)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest("GET", "/v1/desktop/config", nil))

	if rec.Code == http.StatusUnauthorized {
		t.Fatalf("GET /v1/desktop/config = 401 with no credential; the endpoint whose entire job " +
			"is to report whether auth is on cannot itself require auth to ask")
	}
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /v1/desktop/config = %d, want 200", rec.Code)
	}
	if body := rec.Body.String(); !strings.Contains(body, "\"auth_enabled\"") {
		t.Errorf("response has no auth_enabled field, which is the reason this endpoint is public: %s", body)
	}
}
