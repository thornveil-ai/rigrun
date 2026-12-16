// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// p3_1860_the_allowlist_names_the_real_image_test.go -- FINISH.md P3-1860.
//
// WHAT WAS WRONG, AND WHY NOTHING CAUGHT IT
//
// handleCreateSandbox's allowlist admitted `rigrun/sandbox-python:latest` and
// `rigrun/sandbox-node:latest` -- names that appear NOWHERE else in this
// repository, are built by nothing and are served by no registry -- and did NOT
// admit `rigrun-sandbox:latest`, which is the image the product actually runs.
//
// It passed because `""` is also allowed and no caller in this tree sends the
// `image` field at all, so only the default branch was ever exercised. A list
// whose named entries are unreachable from every test is a list nobody has read
// against the product. The two dead names were a reachable path to a GUARANTEED
// failure, and the one real name was a 400.
//
// These tests are hermetic. They assert the DECISION -- which names the
// allowlist admits and refuses -- and never start a container, so they hold on
// a box with no engine at all.

package sandboxapi

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/sandbox"
)

// rejectedImage returns the refusal `detail` for an image name, or "" if the
// request got past the allowlist.
//
// Getting PAST the allowlist is what is under test, not what happens next: with
// no engine the create then fails for an unrelated reason, and a test that
// demanded 201 would be measuring Docker rather than the list.
func rejectedImage(t *testing.T, mux *http.ServeMux, image string) string {
	t.Helper()
	body := fmt.Sprintf(`{"conversation_id":"p3-1860","classification":"UNCLASSIFIED","image":%q}`, image)
	rec := do(mux, tools(), http.MethodPost, "/v1/sandbox", body)
	if rec.Code == http.StatusTooManyRequests {
		// THE FIXTURE, NOT THE PRODUCT. POST /v1/sandbox is rate-limited to 5
		// per minute per user; a table of six names sharing one mux exhausts
		// it and the sixth returns 429, which would read as "the allowlist
		// accepted this". Caught by the one name that happened to be sixth.
		// Each case now builds its own mux; this branch stays so the next
		// reader gets the reason rather than the symptom.
		t.Fatalf("COULD NOT CHECK (exit 2): the create rate limiter answered 429 for %q, so the "+
			"allowlist was never consulted. Give this case its own mux.", image)
	}
	if rec.Code != http.StatusBadRequest {
		// GOT PAST THE ALLOWLIST, which is the answer this helper exists to
		// give -- and on a box with a working engine it also started a real
		// container. Stop it here, through the product's own route.
		//
		// P0-1664 is this lane's other row and it is about exactly this: a
		// `go test` binary that exits without stopping what it started strands
		// the container forever, because the sweep that would reap it runs in
		// a LATER process whose isolated data directory cannot see this one's
		// lease. A test in this package is not exempt from the defect it is
		// shipped beside.
		if rec.Code == http.StatusCreated {
			var resp CreateSandboxResponse
			if err := json.Unmarshal(rec.Body.Bytes(), &resp); err == nil && resp.SandboxID != "" {
				t.Cleanup(func() {
					do(mux, tools(), http.MethodDelete, "/v1/sandbox/"+resp.SandboxID, "")
				})
			}
		}
		return ""
	}
	var p map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &p); err != nil {
		t.Fatalf("a 400 that is not RFC 7807: %v (body=%s)", err, rec.Body.String())
	}
	d, _ := p["detail"].(string)
	if d == "" {
		t.Fatalf("a 400 with no detail: %s", rec.Body.String())
	}
	return d
}

// TestP3_2090_TheAllowlistAdmitsTheImageTheProductActuallyRuns is the half that
// fails at HEAD.
func TestP3_2090_TheAllowlistAdmitsTheImageTheProductActuallyRuns(t *testing.T) {
	mux := realMux(t, newFakeManager())

	if detail := rejectedImage(t, mux, sandbox.DefaultImageName); detail != "" {
		t.Errorf("POST /v1/sandbox with image=%q was REFUSED by the allowlist:\n  %s\n"+
			"That is the image this product builds, ships a recipe for, and starts by default. "+
			"A caller naming it explicitly must not be told it is not allowed.",
			sandbox.DefaultImageName, detail)
	}
}

// TestP3_2091_TheAllowlistNamesNoArtefactThatDoesNotExist is the other half,
// and it is the one that keeps the list honest going forward.
//
// The two dead names are asserted by literal, deliberately. Deriving them from
// the allowlist would make the test agree with whatever the list says, which is
// the failure mode the row describes.
func TestP3_2091_TheAllowlistNamesNoArtefactThatDoesNotExist(t *testing.T) {
	dead := []string{
		"rigrun/sandbox-python:latest",
		"rigrun/sandbox-node:latest",
		// Removed with them: public base images that have never been started
		// under this product's hardening (--read-only, --cap-drop ALL,
		// --user 1000:1000, a tmpfs over the work dir). No completed execution
		// through any of them exists in this repository, so offering one is a
		// capability with no round-trip behind it.
		"python:3.12-slim",
		"python:3.11-slim",
		"node:20-slim",
		"node:22-slim",
	}

	for _, name := range dead {
		t.Run(name, func(t *testing.T) {
			// A mux per case, so the 5-per-minute create limiter cannot turn
			// a refusal into an acceptance for the sixth name in the table.
			mux := realMux(t, newFakeManager())
			detail := rejectedImage(t, mux, name)
			if detail == "" {
				t.Errorf("POST /v1/sandbox with image=%q was ACCEPTED by the allowlist.\n"+
					"Nothing in this repository builds it and no registry serves it, so the "+
					"request reaches `docker run` and dies on a pull that cannot succeed -- "+
					"an advertised path to a guaranteed failure.", name)
			}
		})
	}
}

// TestP3_2092_ARefusalNamesWhatISAllowed.
//
// The old refusal said only "is not in the allowed image list", which is the
// shape that let two fictional entries sit unread for the life of the file: a
// caller could not discover the list and neither could a reader. It also must
// not hand out homework (P0-1624) -- naming the server's own accepted values is
// not an instruction to go and do something elsewhere.
func TestP3_2092_ARefusalNamesWhatIsAllowed(t *testing.T) {
	mux := realMux(t, newFakeManager())

	detail := rejectedImage(t, mux, "definitely-not-an-image:v0")
	if detail == "" {
		t.Fatal("an arbitrary image name was accepted; the allowlist is not a list")
	}
	if !strings.Contains(detail, sandbox.DefaultImageName) {
		t.Errorf("the refusal does not name what IS allowed:\n  %s\n"+
			"want it to name %q", detail, sandbox.DefaultImageName)
	}
	for _, homework := range []string{"docker run", "docker pull", "Run '", "--help"} {
		if strings.Contains(detail, homework) {
			t.Errorf("the refusal contains %q, which is a terminal instruction this product "+
				"does not issue (P0-1624/P0-194):\n  %s", homework, detail)
		}
	}
}

// TestP3_2093_TheImageNameHasOneSpelling.
//
// The row counts four spellings of one artefact. This holds the two production
// ones to a single constant so a fifth cannot be introduced by a literal.
func TestP3_2093_TheImageNameHasOneSpelling(t *testing.T) {
	if got := sandbox.DefaultSandboxConfig().Image; got != sandbox.DefaultImageName {
		t.Errorf("DefaultSandboxConfig().Image = %q, DefaultImageName = %q; two spellings",
			got, sandbox.DefaultImageName)
	}
	if got := sandbox.DefaultManagerConfig().ImageName; got != sandbox.DefaultImageName {
		t.Errorf("DefaultManagerConfig().ImageName = %q, DefaultImageName = %q; two spellings",
			got, sandbox.DefaultImageName)
	}
}
