package server

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// FINISH.md P3-1960 -- the boot gate's 503 carried no Access-Control-Allow-Origin,
// so the ONE context with a user in it could not read the phase payload the boot
// gate exists to publish.
//
// Measured at the socket against the shipped binary with `Origin: app://localhost`:
// 503 with ACAO null, then 200 with ACAO `app://localhost` once the API was
// promoted. `serveBoot` set Retry-After, Cache-Control and Content-Type and ran
// BEFORE the CORS middleware existed -- it cannot not, because that middleware is
// built with the server the gate is standing in for.
//
// The consequence was not cosmetic: `page.tsx`'s auth probe of
// `/v1/desktop/config` THREW during startup and classified a server that was
// answering as `unreachable`, and every packaged launch logged a red CORS error
// (11 of 11 runs). It was harmless only because the startup screen is fed by a
// separate main-process IPC watch -- one narrator, not two.
//
// WHY THE NEGATIVE ARM IS HERE. An ACAO test with only a positive case is
// satisfiable by `Set("Access-Control-Allow-Origin", "*")`, which would make a
// starting server readable by any page on the internet. The pair is the property.
func TestP3_1960_TheBootGate503IsReadableByTheRenderer(t *testing.T) {
	g := &BootGate{port: 8787}
	g.Phase("binding", "listening")

	cases := []struct {
		name   string
		origin string
		want   string
	}{
		{"the packaged renderer", "app://localhost", "app://localhost"},
		{"a dev renderer", "http://localhost:3456", "http://localhost:3456"},
		{"a file:// renderer", "file://", "file://"},
		{"a remote site gets nothing", "https://evil.example", ""},
		{"a LAN page gets nothing", "http://192.168.1.50:3000", ""},
		{"no Origin header at all", "", ""},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, "/v1/desktop/config", nil)
			if tc.origin != "" {
				req.Header.Set("Origin", tc.origin)
			}
			rec := httptest.NewRecorder()
			g.serveBoot(rec, req)

			if rec.Code != http.StatusServiceUnavailable {
				t.Fatalf("status = %d, want 503 -- a starting server must not claim to be ready", rec.Code)
			}
			got := rec.Header().Get("Access-Control-Allow-Origin")
			if got != tc.want {
				t.Fatalf("Access-Control-Allow-Origin = %q, want %q", got, tc.want)
			}
			if got == "*" {
				t.Fatalf("a wildcard makes a starting server readable by any page on the internet")
			}
		})
	}
}

// The payload itself must survive: a header fix that broke the body would be a
// worse outcome than the header being absent.
func TestP3_1960_ThePhasePayloadIsStillServed(t *testing.T) {
	g := &BootGate{port: 8787}
	g.Phase("migrating", "schema 12 of 14")

	req := httptest.NewRequest(http.MethodGet, "/health", nil)
	req.Header.Set("Origin", "app://localhost")
	rec := httptest.NewRecorder()
	g.serveBoot(rec, req)

	if ct := rec.Header().Get("Content-Type"); ct != "application/json" {
		t.Fatalf("Content-Type = %q, want application/json", ct)
	}
	if ra := rec.Header().Get("Retry-After"); ra != "1" {
		t.Fatalf("Retry-After = %q, want 1", ra)
	}
	if v := rec.Header().Get("Vary"); v != "Origin" {
		t.Fatalf("Vary = %q, want Origin -- a per-origin header must not be cached across origins", v)
	}
	body := rec.Body.String()
	for _, want := range []string{`"status":"starting"`, `"phase":"migrating"`, `"detail":"schema 12 of 14"`} {
		if !strings.Contains(body, want) {
			t.Fatalf("body %q does not contain %q", body, want)
		}
	}
}

// A HEAD request must carry the header too -- a probe that asks for headers only
// is exactly the caller this row is about.
func TestP3_1960_HeadCarriesTheHeaderAndNoBody(t *testing.T) {
	g := &BootGate{port: 8787}
	g.Phase("binding", "listening")

	req := httptest.NewRequest(http.MethodHead, "/health", nil)
	req.Header.Set("Origin", "app://localhost")
	rec := httptest.NewRecorder()
	g.serveBoot(rec, req)

	if got := rec.Header().Get("Access-Control-Allow-Origin"); got != "app://localhost" {
		t.Fatalf("Access-Control-Allow-Origin = %q on HEAD, want app://localhost", got)
	}
	if rec.Body.Len() != 0 {
		t.Fatalf("HEAD returned %d body bytes", rec.Body.Len())
	}
}
