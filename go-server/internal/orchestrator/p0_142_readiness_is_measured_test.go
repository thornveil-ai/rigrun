package orchestrator

import (
	"net/http"
	"net/http/httptest"
	"reflect"
	"testing"
	"time"
)

// FINISH.md P0-142. The old chatCapability did a 2s `GET /v1/models` and
// treated HTTP 200 as "chat is answering", with Blocking: true. A model list is
// a catalogue, not an answer, and against :8090 that rendered a green BLOCKING
// capability for an endpoint that serves no chat at all.
//
// The owner's decision (2026-09-13) was option (b): round-trip asynchronously
// and report UNKNOWN until the first result lands. These tests hold all three
// halves of that -- the unknown state is distinguishable, the measurement is a
// real completion, and a catalogue endpoint fails it.

func resetChatProbe() {
	theChatProbe.mu.Lock()
	theChatProbe.byBase = map[string]chatProbeResult{}
	theChatProbe.inFlight = map[string]bool{}
	theChatProbe.mu.Unlock()
}

// waitForProbe blocks until a measurement for base lands, or the deadline
// passes. It polls the cache rather than the capability so a failure here is
// unambiguously "the probe never ran" and not "the capability read it wrong".
func waitForProbe(t *testing.T, base string) chatProbeResult {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		theChatProbe.mu.Lock()
		res, ok := theChatProbe.byBase[base]
		theChatProbe.mu.Unlock()
		if ok {
			return res
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("no measurement for %s within 10s: the background probe never ran", base)
	return chatProbeResult{}
}

// TestUnknownIsNotUnavailable is the row itself. Before anything has been
// measured the capability must say so, and it must NOT block.
func TestUnknownIsNotUnavailable(t *testing.T) {
	resetChatProbe()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(2 * time.Second) // slow enough that the first read is unknown
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"x"}}]}`))
	}))
	defer srv.Close()

	c := chatCapability(srv.URL)

	if c.Known {
		t.Fatalf("Known = true before any measurement landed; the whole point of this row is that "+
			"'nobody has looked yet' is a third state. got %+v", c)
	}
	if c.Available {
		t.Fatalf("Available = true while Known = false — that is the invented green P0-142 removes")
	}
	if c.Blocking {
		t.Fatalf("Blocking = true on an UNMEASURED capability. Reporting a blocking failure nobody " +
			"has measured is the same invented answer as the green it replaced, pointing the other way")
	}
}

// TestAnsweringBackendIsAvailableOnceMeasured proves the async path actually
// resolves rather than staying unknown forever.
func TestAnsweringBackendIsAvailableOnceMeasured(t *testing.T) {
	resetChatProbe()
	var gotPath string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"x"}}]}`))
	}))
	defer srv.Close()

	_ = chatCapability(srv.URL) // kicks off the probe
	waitForProbe(t, srv.URL)

	c := chatCapability(srv.URL)
	if !c.Known {
		t.Fatalf("Known = false after a measurement landed: %+v", c)
	}
	if !c.Available {
		t.Fatalf("an answering backend reported Available = false: %+v", c)
	}
	if c.Blocking {
		t.Fatalf("Blocking = true on a backend that answered: %+v", c)
	}
	if gotPath != "/v1/chat/completions" {
		t.Fatalf("probed %q, want /v1/chat/completions — a model LIST is a catalogue, not an answer, "+
			"and asking the wrong question is the defect this row is about", gotPath)
	}
}

// TestCatalogueEndpointIsNotChat is the exact shape that was green on :8090:
// GET /v1/models answers 200, and chat serves nothing.
func TestCatalogueEndpointIsNotChat(t *testing.T) {
	resetChatProbe()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/models" {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"data":[{"id":"some-model"}]}`))
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer srv.Close()

	_ = chatCapability(srv.URL)
	waitForProbe(t, srv.URL)

	c := chatCapability(srv.URL)
	if !c.Known {
		t.Fatalf("Known = false after a measurement landed: %+v", c)
	}
	if c.Available {
		t.Fatalf("a catalogue-only endpoint reported Available = true. This is the :8090 defect: "+
			"the old check read GET /v1/models and called 200 'is answering'. got %+v", c)
	}
	if !c.Blocking {
		t.Fatalf("chat cannot answer and Blocking = false: a front door that does not open is not "+
			"a degraded check. got %+v", c)
	}
}

// TestKnownIsAlwaysSerialised guards the P0-244 contract-break class: a bool
// with `omitempty` vanishes from the JSON in exactly the state this field
// exists to report.
func TestKnownIsAlwaysSerialised(t *testing.T) {
	f, ok := capabilityFieldTag("Known")
	if !ok {
		t.Fatal("Capability has no Known field")
	}
	if f != `json:"known"` {
		t.Fatalf("Known carries tag %s. It must be exactly `json:\"known\"` with NO omitempty — "+
			"a false bool with omitempty is omitted, and an omitted key against a non-optional "+
			"client type is the 34-instance defect class P0-244 catalogues", f)
	}
}

// capabilityFieldTag reads a struct tag off Capability by reflection, so the
// assertion is about the shipped type rather than about the source text.
func capabilityFieldTag(name string) (string, bool) {
	t := reflect.TypeOf(Capability{})
	f, ok := t.FieldByName(name)
	if !ok {
		return "", false
	}
	return string(f.Tag), true
}
