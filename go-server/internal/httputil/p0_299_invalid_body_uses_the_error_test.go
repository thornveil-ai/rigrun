// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package httputil

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"testing"
)

// TestP0299InvalidBodyReportsTheActualReason is the behavioural half of the
// row. Each case decodes a REAL body with encoding/json and asserts on what a
// user is told, so the test cannot pass by matching a hand-built error that no
// handler produces.
func TestP0299InvalidBodyReportsTheActualReason(t *testing.T) {
	t.Parallel()

	type target struct {
		Temperature float64  `json:"temperature"`
		Name        string   `json:"name"`
		Tags        []string `json:"tags"`
	}

	cases := []struct {
		name       string
		body       string
		strict     bool
		wantStatus int
		wantAll    []string
		wantNone   []string
	}{
		{
			name:       "valid JSON with a wrong field type names the field",
			body:       `{"temperature": "hot"}`,
			wantStatus: 400,
			wantAll:    []string{`"temperature"`, "a number", "a string"},
			// The old sentence was the whole defect: this body is NOT
			// malformed and does NOT contain invalid JSON.
			wantNone: []string{"malformed", "invalid JSON"},
		},
		{
			name:       "an array where an object belongs",
			body:       `["temperature"]`,
			wantStatus: 400,
			wantAll:    []string{"an object", "an array"},
			wantNone:   []string{"malformed"},
		},
		{
			name:       "an empty body says so",
			body:       ``,
			wantStatus: 400,
			wantAll:    []string{"empty"},
			wantNone:   []string{"malformed"},
		},
		{
			name:       "a truncated body says it was truncated",
			body:       `{"name": "a`,
			wantStatus: 400,
			wantAll:    []string{"truncated"},
		},
		{
			name:       "genuinely malformed JSON still says so, and says where",
			body:       `{"name": }`,
			wantStatus: 400,
			wantAll:    []string{"not valid JSON", "byte"},
		},
		{
			name:       "an unknown field is named",
			body:       `{"temprature": 1}`,
			strict:     true,
			wantStatus: 400,
			wantAll:    []string{`"temprature"`, "not one this endpoint accepts"},
			wantNone:   []string{"malformed"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var v target
			dec := json.NewDecoder(strings.NewReader(tc.body))
			if tc.strict {
				dec.DisallowUnknownFields()
			}
			err := dec.Decode(&v)
			if err == nil {
				t.Fatalf("COULD NOT CHECK: %q decoded without error, so this case tests nothing", tc.body)
			}

			p := ProblemValidationInvalidBody(err)
			if p.Status != tc.wantStatus {
				t.Errorf("status = %d, want %d (detail: %s)", p.Status, tc.wantStatus, p.Detail)
			}
			for _, want := range tc.wantAll {
				if !strings.Contains(p.Detail, want) {
					t.Errorf("detail %q does not mention %q\n  underlying error: %v", p.Detail, want, err)
				}
			}
			for _, none := range tc.wantNone {
				if strings.Contains(p.Detail, none) {
					t.Errorf("detail %q still says %q — the error was discarded\n  underlying error: %v", p.Detail, none, err)
				}
			}
		})
	}
}

// TestP0299OversizeBodyIsA413NotAMalformedJSONError. Two call sites decode
// straight through http.MaxBytesReader with no *http.MaxBytesError check, so
// an over-size upload arrived here and was answered "malformed JSON", 400. The
// error carries the limit; using it fixes both the status and the sentence.
func TestP0299OversizeBodyIsA413NotAMalformedJSONError(t *testing.T) {
	t.Parallel()

	const limit = 32
	rec := &discardResponseWriter{h: http.Header{}}
	// ONE JSON value, larger than the limit. A stream of small values would
	// decode the first one and never reach the cap.
	body := io.NopCloser(strings.NewReader(`{"name":"` + strings.Repeat("x", 500) + `"}`))
	limited := http.MaxBytesReader(rec, body, limit)

	var v struct {
		Name string `json:"name"`
	}
	err := json.NewDecoder(limited).Decode(&v)
	if err == nil {
		t.Fatal("COULD NOT CHECK: the body decoded despite exceeding the limit")
	}

	p := ProblemValidationInvalidBody(err)
	if p.Status != 413 {
		t.Errorf("status = %d, want 413; an over-size body is not a syntax error (detail: %s, err: %v)", p.Status, p.Detail, err)
	}
	if !strings.Contains(p.Detail, "32") {
		t.Errorf("detail %q does not name the limit the error carried", p.Detail)
	}
	if strings.Contains(p.Detail, "malformed") {
		t.Errorf("detail %q still calls an over-size body malformed", p.Detail)
	}
}

// TestP0299UnrecognisedErrorKeepsTheSafeSentence pins the deliberate floor: an
// error this function cannot classify must NOT have its text pasted into a
// response, because that is the one case where the text cannot be shown to be
// about the caller's own body.
func TestP0299UnrecognisedErrorKeepsTheSafeSentence(t *testing.T) {
	t.Parallel()

	p := ProblemValidationInvalidBody(errSecretInternal{})
	if strings.Contains(p.Detail, "connection to 10.0.0.4") {
		t.Errorf("an unclassified error's text leaked into the response: %q", p.Detail)
	}
	if p.Detail != "Request body is malformed or contains invalid JSON." {
		t.Errorf("detail = %q, want the generic fallback", p.Detail)
	}
	if p.Status != 400 {
		t.Errorf("status = %d, want 400", p.Status)
	}
}

type errSecretInternal struct{}

func (errSecretInternal) Error() string {
	return "postgres: connection to 10.0.0.4 refused (user=rigrun_svc)"
}

// discardResponseWriter is the minimum http.ResponseWriter MaxBytesReader
// needs; it exists to make the real *http.MaxBytesError rather than a
// hand-constructed one.
type discardResponseWriter struct{ h http.Header }

func (d *discardResponseWriter) Header() http.Header         { return d.h }
func (d *discardResponseWriter) Write(b []byte) (int, error) { return len(b), nil }
func (d *discardResponseWriter) WriteHeader(int)             {}
