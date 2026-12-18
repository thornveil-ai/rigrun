// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Package egresscensus measures, by driving real clients, which of this
// product's outbound HTTP paths pass through http.DefaultTransport.
//
// FINISH.md P0-219 asks whether SC-7 egress enforcement can be turned on.
// BoundaryProtection.EnforceTransport is the only mechanism that can enforce
// it, and it works by replacing http.DefaultTransport. So the question "can
// enforcement be turned on" reduces to a question that is measurable rather
// than arguable: DOES THIS PRODUCT'S EGRESS GO THROUGH http.DefaultTransport?
//
// Reading the config cannot answer that and neither can grepping for hostnames.
// Any http.Client with a nil Transport uses http.DefaultTransport and would be
// inspected; any http.Client with an explicit Transport field is invisible to
// it, no matter what host it dials. This file therefore installs a recorder on
// http.DefaultTransport and then drives the real constructors, each pointed at
// a local stub, and records which ones the recorder saw.
//
// It lives in its own package because internal/cloud, internal/llm and
// internal/tools all import internal/security; a census that imports them back
// cannot live in internal/security itself.
//
// THE PREMISE ABOVE IS NO LONGER THE WHOLE QUESTION (P0-229, wave 47B).
//
// "Does egress go through http.DefaultTransport" was the right reduction while
// http.DefaultTransport was the ONLY enforcement point. It is not any more:
// internal/cloud, internal/tools/web.go and internal/discovery/probe.go now
// COMPOSE security.EgressTransport into their own transports, so they are
// subject to the boundary without ever touching http.DefaultTransport. The
// question has therefore split in two, and this file measures only the first:
//
//	1. does this client reach http.DefaultTransport?  <- what this file measures
//	2. is this client's egress subject to the boundary at all?
//
// Answer (2) by whether the client's Transport is a composed egress transport
// (security.EgressComposed). The composition assertions live next to each
// client, because their Transport fields are unexported:
// internal/cloud/egress_composition_test.go,
// internal/tools/egress_composition_test.go,
// internal/discovery/egress_composition_test.go.
//
// So `wantInspected: false` below still means "does not go through
// http.DefaultTransport" and still reads TRUE of the cloud client. It no longer
// means "not covered by SC-7". Read the two files together or the cloud row
// says the opposite of what is now true.
package egresscensus

import (
	"context"
	"net/http"
	"net/http/httptest"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/cloud"
	"github.com/thornveil-ai/rigrun/internal/llm"
	"github.com/thornveil-ai/rigrun/internal/updater"
)

// recorder stands in for BoundaryTransport: it sees exactly what an installed
// enforcing transport would see, and nothing else.
type recorder struct {
	mu   sync.Mutex
	seen []string
	base http.RoundTripper
}

func (r *recorder) RoundTrip(req *http.Request) (*http.Response, error) {
	r.mu.Lock()
	r.seen = append(r.seen, req.URL.Host)
	r.mu.Unlock()
	return r.base.RoundTrip(req)
}

func (r *recorder) sawHost(host string) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, h := range r.seen {
		if h == host {
			return true
		}
	}
	return false
}

func (r *recorder) hosts() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	out := append([]string(nil), r.seen...)
	sort.Strings(out)
	return out
}

// installRecorder puts the recorder on http.DefaultTransport for the duration
// of the test, exactly as EnforceTransport would.
func installRecorder(t *testing.T) *recorder {
	t.Helper()
	original := http.DefaultTransport
	rec := &recorder{base: original}
	http.DefaultTransport = rec
	t.Cleanup(func() { http.DefaultTransport = original })
	return rec
}

// TestEgressCensus_WhichClientsReachTheEnforcementPoint is the measurement.
//
// It is written as one test so the report is one table. Each subject is driven
// through its REAL constructor at a local stub; the assertion is not "the
// request succeeded" but "the enforcement point saw it".
func TestEgressCensus_WhichClientsReachTheEnforcementPoint(t *testing.T) {
	stub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		// Enough of each shape to get past the client's own parsing.
		switch {
		case strings.Contains(r.URL.Path, "/api/tags"):
			_, _ = w.Write([]byte(`{"models":[]}`))
		case strings.Contains(r.URL.Path, "/models"):
			_, _ = w.Write([]byte(`{"data":[]}`))
		default:
			_, _ = w.Write([]byte(`{"tag_name":"v0.0.1","assets":[]}`))
		}
	}))
	defer stub.Close()

	stubHost := strings.TrimPrefix(stub.URL, "http://")

	rec := installRecorder(t)

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	type subject struct {
		name string
		// wantInspected records the MEASURED answer, not the desired one. A
		// change here is a change in what SC-7 could cover.
		wantInspected bool
		drive         func()
	}

	subjects := []subject{
		{
			// The model server. Ollama, llama.cpp, or a remote rig -- whatever
			// chat_backend.base_url points at (P0-213).
			name:          "internal/llm Ollama client",
			wantInspected: true,
			drive: func() {
				c := llm.NewClientWithConfig(&llm.ClientConfig{BaseURL: stub.URL})
				_, _ = c.ListModels(ctx)
			},
		},
		{
			// The cloud provider path: OpenRouter, and everything the router
			// reaches through it.
			name:          "internal/cloud OpenRouter client",
			wantInspected: false,
			drive: func() {
				c := cloud.NewOpenRouterClient("test-key").WithBaseURL(stub.URL)
				_, _ = c.ListModels(ctx)
			},
		},
		{
			// The update channel.
			name:          "internal/updater GitHub releases check",
			wantInspected: true,
			drive: func() {
				u := updater.New(updater.Config{
					Enabled:        true,
					UpdateURL:      stub.URL + "/repos/x/y/releases/latest",
					CurrentVersion: "0.0.0",
				})
				_, _ = u.CheckForUpdateContext(ctx)
			},
		},
	}

	for _, s := range subjects {
		rec.mu.Lock()
		rec.seen = nil
		rec.mu.Unlock()

		s.drive()

		got := rec.sawHost(stubHost)
		if got != s.wantInspected {
			if s.wantInspected {
				t.Errorf("%s: the enforcing transport did NOT see this request, so SC-7 "+
					"cannot inspect it. Recorded: %v", s.name, rec.hosts())
			} else {
				t.Errorf("%s: this request IS now visible to the enforcing transport. That "+
					"is an improvement, and this census must be updated to say so. "+
					"Recorded: %v", s.name, rec.hosts())
			}
		}
	}
}

// TestEgressCensus_TheBypassIsStructuralNotIncidental names why the cloud path
// is invisible, so a reader does not conclude it is a missing hostname in an
// allow-list.
//
// internal/cloud builds every one of its four clients with an explicit
// Transport field (sharedHTTPClient, sharedStreamingClient, and both
// NewOpenRouterClient constructors), because it needs FIPS cipher suites and
// the pinned PKI TLS config. http.Client only falls back to
// http.DefaultTransport when Transport is nil. So the boundary transport is
// structurally incapable of seeing cloud egress, and no allow-list entry can
// change that: the fix is a transport the cloud clients wrap, not a host.
func TestEgressCensus_TheBypassIsStructuralNotIncidental(t *testing.T) {
	stub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"data":[]}`))
	}))
	defer stub.Close()

	// A transport that refuses EVERYTHING. If the cloud client went through
	// http.DefaultTransport this request could not succeed.
	original := http.DefaultTransport
	http.DefaultTransport = refuseEverything{}
	t.Cleanup(func() { http.DefaultTransport = original })

	c := cloud.NewOpenRouterClient("test-key").WithBaseURL(stub.URL)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	if _, err := c.ListModels(ctx); err != nil {
		t.Fatalf("the cloud client failed while http.DefaultTransport refused everything. "+
			"If this is now a refusal from the default transport, the cloud path has been "+
			"routed through the enforcement point and this census is out of date: %v", err)
	}
}

type refuseEverything struct{}

func (refuseEverything) RoundTrip(*http.Request) (*http.Response, error) {
	return nil, errBlockedByCensus
}

var errBlockedByCensus = &censusBlock{}

type censusBlock struct{}

func (*censusBlock) Error() string {
	return "blocked by the egress census: this request went through http.DefaultTransport"
}
