// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// "Found but not usable" is a verdict on the MODEL. "context canceled" is a
// fact about the PROBE.
//
// OBSERVED in the packaged build, Settings -> Discovery, after Probe now: four
// of five local models under "Found but not usable", each with the reason
// "context canceled" -- among them gemma4:12b and gemma4:e4b, which the same
// session had been holding conversations with minutes earlier. The sweep has a
// budget and each model has its own deadline; when the budget goes first the
// remaining probes are cut, and a model that was never asked was being
// reported as one that failed.
//
// Three verdicts, not two: clean, broken, and COULD NOT CHECK. This is the
// third, which the rest of this repository already runs on and which this one
// surface had collapsed away.
package discovery

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// A server that lists two models, answers the first and hangs on the second so
// the caller's deadline is what ends it.
func hangingOnSecond(t *testing.T) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/models") {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"data":[{"id":"answers"},{"id":"hangs"}]}`))
			return
		}
		body, _ := json.Marshal(map[string]any{})
		var req map[string]any
		_ = json.Unmarshal(body, &req)
		raw := make([]byte, r.ContentLength)
		_, _ = r.Body.Read(raw)
		if strings.Contains(string(raw), "hangs") {
			<-r.Context().Done() // never answers; the client's deadline ends it
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = fmt.Fprint(w, `{"choices":[{"message":{"content":"ok"}}]}`)
	}))
	t.Cleanup(srv.Close)
	return srv
}

func TestACancelledProbeIsMarkedUncheckedNotDead(t *testing.T) {
	srv := hangingOnSecond(t)

	// Enough time for the first model, not enough for the second.
	ctx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
	defer cancel()

	res := Probe(ctx, srv.URL, SourceConfigured, nil)
	if res.Serving == nil {
		t.Fatalf("the probe returned no Serving block at all, so nothing was checked: %+v", res)
	}

	var cancelled []DeadModel
	var failed []DeadModel
	for _, d := range res.Serving.AdvertisedButDead {
		if d.Unchecked {
			cancelled = append(cancelled, d)
		} else {
			failed = append(failed, d)
		}
	}

	// A positive control. If nothing landed in AdvertisedButDead the split below
	// is vacuous, and that is a different failure from the one under test.
	if len(res.Serving.AdvertisedButDead) == 0 {
		t.Fatalf("no model was reported as unusable, so the unchecked split was never exercised. "+
			"Serving: %+v", res.Serving)
	}

	for _, d := range failed {
		if errors.Is(errors.New(d.Reason), context.Canceled) || strings.Contains(d.Reason, "context canceled") ||
			strings.Contains(d.Reason, "context deadline exceeded") {
			t.Errorf("model %q was cancelled (%q) and is NOT marked unchecked, so the panel "+
				"will file it under \"Found but not usable\" -- a verdict on the model derived "+
				"from the prober running out of time.", d.ID, d.Reason)
		}
	}

	if len(cancelled) == 0 {
		t.Errorf("the second model hung until the deadline and nothing was marked unchecked. "+
			"AdvertisedButDead: %+v", res.Serving.AdvertisedButDead)
	}
}

// The other half: a model that genuinely answered badly must stay a verdict.
// Without this, marking everything unchecked would pass the test above and
// hide every real failure.
func TestAModelThatAnsweredBadlyIsStillAVerdict(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/models") {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"data":[{"id":"broken"}]}`))
			return
		}
		http.Error(w, "502 Backend unavailable", http.StatusBadGateway)
	}))
	defer srv.Close()

	res := Probe(context.Background(), srv.URL, SourceConfigured, nil)
	if res.Serving == nil || len(res.Serving.AdvertisedButDead) == 0 {
		t.Fatalf("the 502 model was not reported as unusable at all: %+v", res)
	}
	for _, d := range res.Serving.AdvertisedButDead {
		if d.Unchecked {
			t.Errorf("model %q answered with a 502 (%q) and was marked unchecked. "+
				"A server that refused is evidence; only a cancelled probe is an absence of it.",
				d.ID, d.Reason)
		}
	}
}
