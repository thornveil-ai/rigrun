// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package httputil

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
)

// FINISH.md P0-260 -- GenerateRequestID, and the exemption that does not apply.
//
// The obvious reading of this site is that a request id exists for log
// correlation, so it does not need the fail-closed treatment a file id gets.
// That reading is wrong for THIS function, and the reason is not in this
// package: internal/server/authapi/service.go calls GenerateRequestID at login
// and at refresh to mint the JWT "sid" claim. A generator whose output becomes
// a session identity cannot be exempted on the strength of its other callers.
//
// TestRequestIDGeneratorIsUsedForSessionIdentity below pins that cross-module
// fact the way P3-361 does -- by reading the other module's source -- so the
// exemption cannot quietly become true again if authapi changes.

var errNoEntropy = errors.New("simulated entropy source failure")

func failEntropy(t *testing.T) {
	t.Helper()
	orig := randRead
	t.Cleanup(func() { randRead = orig })
	randRead = func(b []byte) (int, error) { return 0, errNoEntropy }
}

// TestGenerateRequestIDRefusesWhenEntropyFails is the direct assertion. The old
// fallback returned hex(ascii(hex(UnixNano))), so restoring it makes this fail
// with two ids that differ only in their trailing clock bytes -- and on Windows
// often do not differ at all.
func TestGenerateRequestIDRefusesWhenEntropyFails(t *testing.T) {
	failEntropy(t)

	first, err1 := GenerateRequestID()
	second, err2 := GenerateRequestID()

	if err1 == nil || err2 == nil {
		t.Fatalf("entropy failed and GenerateRequestID still answered: %q then %q", first, second)
	}
	if first != "" || second != "" {
		t.Fatalf("ids returned alongside errors: %q, %q", first, second)
	}
	if !errors.Is(err1, errNoEntropy) {
		t.Errorf("error does not wrap the underlying failure: %v", err1)
	}
}

// TestWriteProblemOmitsTraceIDRatherThanFabricatingOne is the OTHER half of the
// judgement, and it is the half a blanket fail-closed change would have got
// wrong. WriteProblem is itself the error path: refusing to answer would turn a
// useful 4xx into nothing at all. So the correct behaviour is to send the
// problem WITHOUT a trace id -- never to substitute a clock-derived string that
// looks like one.
func TestWriteProblemOmitsTraceIDRatherThanFabricatingOne(t *testing.T) {
	failEntropy(t)

	rec := httptest.NewRecorder()
	WriteProblem(rec, &ProblemDetails{
		Type:   "urn:rigrun:error:test",
		Title:  "Test",
		Status: http.StatusBadRequest,
		Detail: "something",
	})

	if rec.Code != http.StatusBadRequest {
		t.Fatalf("WriteProblem answered %d with no entropy; it must still answer %d",
			rec.Code, http.StatusBadRequest)
	}
	if ct := rec.Header().Get("Content-Type"); ct != "application/problem+json" {
		t.Errorf("Content-Type = %q; want application/problem+json", ct)
	}

	var body map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("problem body is not JSON: %v (%q)", err, rec.Body.String())
	}
	if trace, present := body["trace_id"]; present {
		t.Fatalf("WriteProblem emitted trace_id %v while entropy was failing. "+
			"An absent trace id is honest; a fabricated one is a label that silently "+
			"stopped meaning what its format claims.", trace)
	}
}

// TestWriteProblemStillCarriesATraceIDNormally pins the success path, so that
// deleting the trace id entirely would not pass the test above.
func TestWriteProblemStillCarriesATraceIDNormally(t *testing.T) {
	rec := httptest.NewRecorder()
	WriteProblem(rec, &ProblemDetails{
		Type:   "urn:rigrun:error:test",
		Title:  "Test",
		Status: http.StatusBadRequest,
	})

	var body map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("problem body is not JSON: %v", err)
	}
	trace, _ := body["trace_id"].(string)
	if !strings.HasPrefix(trace, "req_") || len(trace) != 36 {
		t.Fatalf("trace_id = %q; want a \"req_\" prefix and 36 characters", trace)
	}
}

// TestGenerateRequestIDStillWorksNormally pins the minter's success path.
func TestGenerateRequestIDStillWorksNormally(t *testing.T) {
	a, err := GenerateRequestID()
	if err != nil {
		t.Fatalf("GenerateRequestID failed with a working entropy source: %v", err)
	}
	b, err := GenerateRequestID()
	if err != nil {
		t.Fatalf("second call failed: %v", err)
	}
	if a == b {
		t.Fatalf("two calls returned the same id %q", a)
	}
	if !strings.HasPrefix(a, "req_") {
		t.Fatalf("GenerateRequestID returned %q; want a \"req_\" prefix", a)
	}
}

// TestRequestIDGeneratorIsUsedForSessionIdentity is a cross-module pin in the
// shape P3-361 established: it reads the OTHER module's source and fails when
// the assumption this package's design rests on expires.
//
// The assumption is that GenerateRequestID is not only a log label. If authapi
// ever stops minting the JWT "sid" claim from it, this test goes red and
// somebody has to decide deliberately whether the fail-closed treatment is
// still warranted -- rather than the exemption becoming true by drift while the
// comment above still argues against it.
func TestRequestIDGeneratorIsUsedForSessionIdentity(t *testing.T) {
	const authapiSource = "../server/authapi/service.go"

	src, err := os.ReadFile(authapiSource)
	if err != nil {
		// Exit code 2 in this effort's terms: the check could not run. That is
		// a defect in the test, not a verdict about the product, so say so.
		t.Fatalf("could not read %s to verify the cross-module assumption: %v. "+
			"This test cannot report a pass or a failure without it.", authapiSource, err)
	}

	const want = "sessionID, err := httputil.GenerateRequestID()"
	n := strings.Count(string(src), want)
	if n == 0 {
		t.Fatalf("%s no longer contains %q.\n\n"+
			"GenerateRequestID is documented and tested as fail-closed BECAUSE its output "+
			"becomes the JWT \"sid\" claim, not only a log label. If authapi now mints session "+
			"ids some other way, re-read that reasoning and decide deliberately -- do not let "+
			"the exemption become true by drift.", authapiSource, want)
	}
	t.Logf("%s mints the JWT sid from httputil.GenerateRequestID at %d call sites", authapiSource, n)
}
