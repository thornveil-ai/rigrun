// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// p0_2320_the_round_trip_test.go -- FINISH.md P0-2320.
//
// NOBODY HAD EVER RUN CODE MODE END TO END.
//
// P0-1631 proved it could not work: `rigrun-sandbox:latest` was compiled into
// the product and built by nothing on earth. P0-2128 tracked the recipe that
// go-server/.gitignore:105 had been hiding under the comment "(local dev)".
// Neither of those rows is a COMPLETED EXECUTION, and the round-trip rule says
// a capability is proven by a completed round trip or it is not offered.
//
// This file is that round trip, through the SHIPPED ROUTE TABLE -- the same
// mux RegisterRoutes builds, behind the same "tools" scope gate, over a real
// sandbox.Manager talking to a real container engine. It creates, executes,
// reads bytes back, and tears down, and it asserts at every step against the
// ENGINE rather than against the product's own report of itself.
//
// # WHY THE ASSERTIONS ARE WHAT THEY ARE
//
// The output token is COMPUTED INSIDE THE CONTAINER from a nonce this process
// minted a moment ago. A test that asserts `print("hello")` produces "hello"
// is satisfied by any layer that echoes a string; one that asserts the
// container multiplied two numbers this run chose is not. That matters here
// more than usual, because the subject of this row is a capability that
// reported itself ready for the life of the repository while being incapable
// of running a single line.
//
// Teardown is asserted against `docker inspect`, not against the 200. P0-1664
// counted 41 containers stranded on the owner's box by servers that believed
// they had cleaned up.
package sandboxapi

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/sandbox"
)

// engineOK reports whether this box has a container engine that answers
// within sandbox.ProbeBudget so a hung Docker Desktop pipe skips cleanly in
// seconds rather than stalling the package for minutes (T9).
func engineOK(t *testing.T) {
	t.Helper()
	if _, err := exec.LookPath("docker"); err != nil {
		t.Skipf("COULD NOT CHECK (exit 2): no `docker` on PATH, so the round trip this row " +
			"exists to prove cannot be driven here. This is a statement about this box, NOT " +
			"evidence that Code Mode works.")
	}
	ctx, cancel := context.WithTimeout(context.Background(), sandbox.ProbeBudget)
	defer cancel()
	cmd := exec.CommandContext(ctx, "docker", "version", "--format", "{{.Server.Version}}")
	cmd.WaitDelay = 2 * time.Second
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Skipf("COULD NOT CHECK (exit 2): the container engine did not answer `docker version` within %s "+
			"(%v): %s", sandbox.ProbeBudget, err, strings.TrimSpace(string(out)))
	}
}

// liveManager returns a Manager over the real engine with the real image, and
// makes sure the image is actually here first.
//
// EnsureImage NEVER BLOCKS -- that is its contract -- so a test that called it
// once and went straight to create would measure a 503 on any box that had not
// built the image yet. It is polled, with the reason named on timeout.
func liveManager(t *testing.T) *sandbox.Manager {
	t.Helper()
	mgr := sandbox.NewManager(sandbox.DefaultManagerConfig())
	t.Cleanup(mgr.Cleanup)
	deadline := time.Now().Add(sandbox.ImageBuildBudget)
	for {
		st := mgr.EnsureImage()
		if st.Presence == sandbox.ImagePresent && !st.Building {
			return mgr
		}
		if st.FailReason != "" && !st.Building {
			t.Skipf("COULD NOT CHECK (exit 2): this box could not provision %s: %s",
				st.Image, st.FailReason)
		}
		if time.Now().After(deadline) {
			t.Skipf("COULD NOT CHECK (exit 2): %s was still %s after %s (building=%v). The round "+
				"trip was not driven.", st.Image, st.Presence, sandbox.ImageBuildBudget, st.Building)
		}
		time.Sleep(3 * time.Second)
	}
}

// containerField reads one `docker inspect` field of a container by name.
// ok is false when the container does not exist.
func containerField(t *testing.T, name, format string) (value string, ok bool) {
	t.Helper()
	out, err := exec.Command("docker", "inspect", "--format", format, name).CombinedOutput()
	s := strings.TrimSpace(string(out))
	if err != nil {
		if strings.Contains(strings.ToLower(s), "no such object") {
			return "", false
		}
		t.Fatalf("COULD NOT CHECK (exit 2): `docker inspect %s` failed for a reason other than "+
			"absence: %v: %s", name, err, s)
	}
	return s, true
}

// forceRemove is the BACKSTOP, and it is deliberately not the teardown under
// test. Every test here asserts the PRODUCT removed the container; this runs
// afterwards so a failing assertion does not add to the 41 P0-1664 counted.
func forceRemove(name string) {
	_ = exec.Command("docker", "rm", "-f", name).Run()
}

// createLive drives POST /v1/sandbox for one classification and returns the
// decoded 201.
func createLive(t *testing.T, mux *http.ServeMux, subject, classification string) CreateSandboxResponse {
	t.Helper()
	body := fmt.Sprintf(`{"conversation_id":%q,"classification":%q}`, subject, classification)
	rec := do(mux, claimsFor(subject, "tools"), http.MethodPost, "/v1/sandbox", body)
	if rec.Code != http.StatusCreated {
		t.Fatalf("THE ROUND TRIP STOPS AT CREATE for %s. POST /v1/sandbox = %d, want 201.\nbody=%s",
			classification, rec.Code, rec.Body.String())
	}
	var created CreateSandboxResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &created); err != nil {
		t.Fatalf("create response is not the documented shape: %v (body=%s)", err, rec.Body.String())
	}
	if created.SandboxID == "" {
		t.Fatalf("create returned 201 with no sandbox_id: %s", rec.Body.String())
	}
	return created
}

// execLive drives POST /v1/sandbox/{id}/exec and returns the decoded 200.
func execLive(t *testing.T, mux *http.ServeMux, subject, id, code string) SandboxExecResponse {
	t.Helper()
	body, err := json.Marshal(SandboxExecRequest{Code: code, Language: "python", Timeout: 60})
	if err != nil {
		t.Fatalf("marshalling the exec request: %v", err)
	}
	rec := do(mux, claimsFor(subject, "tools"), http.MethodPost, "/v1/sandbox/"+id+"/exec", string(body))
	if rec.Code != http.StatusOK {
		t.Fatalf("THE ROUND TRIP STOPS AT EXEC. POST /v1/sandbox/{id}/exec = %d, want 200.\nbody=%s",
			rec.Code, rec.Body.String())
	}
	var res SandboxExecResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &res); err != nil {
		t.Fatalf("exec response is not the documented shape: %v (body=%s)", err, rec.Body.String())
	}
	return res
}

// TestCodeModeCompletesARoundTrip is the row: create, execute, read bytes,
// tear down, all through the shipped routes and all asserted against the
// engine.
func TestCodeModeCompletesARoundTrip(t *testing.T) {
	engineOK(t)
	mgr := liveManager(t)

	mux := realMux(t, mgr)
	const subject = "p0-2320-uncl"

	created := createLive(t, mux, subject, "UNCLASSIFIED")
	defer forceRemove(created.SandboxID)

	// THE ENGINE IS ASKED, NOT THE PRODUCT. A 201 is the product's claim; a
	// running container is the fact.
	state, exists := containerField(t, created.SandboxID, "{{.State.Status}}")
	if !exists {
		t.Fatalf("POST /v1/sandbox answered 201 with container_id %q but the engine has no "+
			"container named %s. The product reported a success it did not perform.",
			created.ContainerID, created.SandboxID)
	}
	if state != "running" {
		t.Fatalf("container %s is %q, want \"running\"", created.SandboxID, state)
	}

	// OWNERSHIP, P0-1664. A container the product cannot later prove is its own
	// is a container that leaks; 41 of those were counted on the owner's box.
	owner, _ := containerField(t, created.SandboxID,
		`{{index .Config.Labels "dev.rigrun.sandbox-owner"}}`)
	if strings.TrimSpace(owner) == "" || owner == "<no value>" {
		t.Errorf("container %s carries no %s label, so no later server can prove it orphaned "+
			"(P0-1664). This is how the stranded containers came to be unreapable.",
			created.SandboxID, sandbox.OwnerLabel)
	}

	// EXECUTE. The expected token is computed from a nonce minted HERE, so an
	// echo, a cache or a stub cannot produce it. The write to /workspace is the
	// whole of P0-1631's SECOND WALL: a tmpfs lands root-owned over the image's
	// build-time chown and `docker exec` runs as uid 1000, so the open() below
	// is the exact line that used to fail with "Permission denied".
	nonce := time.Now().UnixNano()%1000003 + 11
	code := fmt.Sprintf("import sys\n"+
		"open('/workspace/p0_2320.txt','w').write('%d')\n"+
		"back = open('/workspace/p0_2320.txt').read()\n"+
		"print('TOKEN', int(back) * 7, sys.version_info[0])\n", nonce)

	res := execLive(t, mux, subject, created.SandboxID, code)
	if res.ExitCode != 0 {
		t.Fatalf("THE ROUND TRIP STOPS AT EXEC. exit_code=%d.\nstdout=%q\nstderr=%q",
			res.ExitCode, res.Stdout, res.Stderr)
	}
	want := fmt.Sprintf("TOKEN %d 3", nonce*7)
	if !strings.Contains(res.Stdout, want) {
		t.Fatalf("the container did not produce the value this run asked for.\nwant substring %q\n"+
			"stdout=%q\nstderr=%q", want, res.Stdout, res.Stderr)
	}
	t.Logf("ROUND TRIP COMPLETED: %s ran python in %s and returned %q in %d ms",
		created.SandboxID, created.NetworkMode, strings.TrimSpace(res.Stdout), res.DurationMs)

	// TEARDOWN, asserted against the engine.
	rec := do(mux, claimsFor(subject, "tools"), http.MethodDelete, "/v1/sandbox/"+created.SandboxID, "")
	if rec.Code != http.StatusOK && rec.Code != http.StatusNoContent {
		t.Fatalf("DELETE /v1/sandbox/{id} = %d, want 200 or 204.\nbody=%s", rec.Code, rec.Body.String())
	}
	if _, still := containerField(t, created.SandboxID, "{{.Id}}"); still {
		t.Fatalf("DELETE answered %d but container %s is STILL on this box. This is exactly the "+
			"shape P0-1664 counted 41 times.", rec.Code, created.SandboxID)
	}
}

// networkProbe is python that tries to open ONE socket to a literal address.
// No DNS, no remote service is used: connect() either gets a stack or it does
// not.
const networkProbe = "import socket\n" +
	"try:\n" +
	"    s = socket.socket()\n" +
	"    s.settimeout(3)\n" +
	"    s.connect(('1.1.1.1', 53))\n" +
	"    print('NET reachable')\n" +
	"except OSError as e:\n" +
	"    print('NET blocked', type(e).__name__)\n"

// TestCUIRoundTripIsAirGappedAndUnclassifiedIsNot holds the classification
// difference the product SELLS, and holds it in both directions.
//
// A test that only asserted CUI has no network would pass on a build that gave
// NOTHING a network -- a silently broken UNCLASSIFIED tier rather than a
// security property. Both legs are measured here for that reason.
//
// THE CUI LEG HAS TWO INDEPENDENT CONTROLS AND THE FIRST ONE HIDES THE SECOND.
// This was found by writing the obvious test and watching it fail on its own
// fixture: sending the probe below to a CUI sandbox does not produce "NET
// blocked", it produces
//
//	400 blocked import for CUI sandbox: socket (network-capable imports not allowed)
//
// The static validator in codegen_policy refuses the code before any container
// sees it. That is a real control and it is asserted here -- but it means a
// build that DROPPED `--network none` entirely would still pass a
// product-path-only test, because the import never reaches the kernel to find
// out. So the kernel control is measured SEPARATELY, by exec'ing into the
// container through the engine, where no validator stands in the way. Two
// controls, two measurements; neither is allowed to vouch for the other.
func TestCUIRoundTripIsAirGappedAndUnclassifiedIsNot(t *testing.T) {
	engineOK(t)
	mgr := liveManager(t)

	// A separate mux (and subject) per leg: POST /v1/sandbox is rate-limited to
	// 5 per minute PER USER, and a 429 here would read as a failed create.
	for _, tc := range []struct {
		classification string
		wantNetwork    string
		subject        string
	}{
		{"CUI", "none", "p0-2320-cui"},
		{"UNCLASSIFIED", "bridge", "p0-2320-net"},
	} {
		t.Run(tc.classification, func(t *testing.T) {
			mux := realMux(t, mgr)
			created := createLive(t, mux, tc.subject, tc.classification)
			defer forceRemove(created.SandboxID)

			if created.NetworkMode != tc.wantNetwork {
				t.Errorf("POST /v1/sandbox reported network_mode=%q for %s, want %q",
					created.NetworkMode, tc.classification, tc.wantNetwork)
			}

			// THE ENGINE, NOT THE RESPONSE FIELD. The response is the product
			// describing its own intent; HostConfig.NetworkMode is what the
			// kernel was actually asked for.
			got, ok := containerField(t, created.SandboxID, "{{.HostConfig.NetworkMode}}")
			if !ok {
				t.Fatalf("the engine has no container named %s after a 201", created.SandboxID)
			}
			if got != tc.wantNetwork {
				t.Errorf("container %s runs with HostConfig.NetworkMode=%q, want %q for %s. The "+
					"product's response said %q.",
					created.SandboxID, got, tc.wantNetwork, tc.classification, created.NetworkMode)
			}

			// CONTROL 1: what the PRODUCT'S OWN exec path does with the probe.
			body, err := json.Marshal(SandboxExecRequest{Code: networkProbe, Language: "python", Timeout: 60})
			if err != nil {
				t.Fatalf("marshalling the exec request: %v", err)
			}
			rec := do(mux, claimsFor(tc.subject, "tools"), http.MethodPost,
				"/v1/sandbox/"+created.SandboxID+"/exec", string(body))
			if tc.classification == "CUI" {
				if rec.Code != http.StatusBadRequest {
					t.Errorf("A CUI SANDBOX ACCEPTED NETWORK-CAPABLE CODE. POST exec = %d, want "+
						"400 from the import validator.\nbody=%s", rec.Code, rec.Body.String())
				} else if d := problemDetail(t, rec); !strings.Contains(d, "socket") {
					t.Errorf("the CUI refusal does not name the import it blocked: %q", d)
				}
			} else if rec.Code != http.StatusOK {
				t.Fatalf("UNCLASSIFIED refused the network probe: %d\nbody=%s", rec.Code, rec.Body.String())
			} else {
				var res SandboxExecResponse
				if err := json.Unmarshal(rec.Body.Bytes(), &res); err != nil {
					t.Fatalf("exec response shape: %v (%s)", err, rec.Body.String())
				}
				t.Logf("UNCLASSIFIED through the product path (%s): %s", got, strings.TrimSpace(res.Stdout))
			}

			// CONTROL 2: THE KERNEL, measured where no validator can stand in
			// for it. `docker exec` runs as the image's USER (uid 1000) and
			// python lives on the read-only rootfs, so this needs nothing the
			// container does not already have.
			out, _ := exec.Command("docker", "exec", created.SandboxID,
				"python", "-c", networkProbe).CombinedOutput()
			kernel := strings.TrimSpace(string(out))
			t.Logf("%s direct in-container probe (%s): %s", tc.classification, got, kernel)
			switch tc.wantNetwork {
			case "none":
				if !strings.Contains(kernel, "NET blocked") {
					t.Errorf("A CUI CONTAINER REACHED THE NETWORK. --network none is the control "+
						"this tier is sold on, and the import validator cannot substitute for it: "+
						"a caller who gets any socket by another route is unconstrained.\nprobe=%q",
						kernel)
				}
			default:
				if !strings.Contains(kernel, "NET reachable") {
					t.Errorf("an UNCLASSIFIED container could NOT reach the network (%q). The two "+
						"tiers are then indistinguishable and the CUI assertion above is vacuous.",
						kernel)
				}
			}

			// CUI MUST STILL BE ABLE TO RUN CODE. Refusing sockets is the
			// point; refusing everything would be a broken tier that this
			// file's other assertions would happily pass.
			nonce := time.Now().UnixNano()%999983 + 13
			res := execLive(t, mux, tc.subject, created.SandboxID,
				fmt.Sprintf("print('OK', %d * 3)\n", nonce))
			if res.ExitCode != 0 || !strings.Contains(res.Stdout, fmt.Sprintf("OK %d", nonce*3)) {
				t.Errorf("%s could not complete a plain execution round trip: exit=%d stdout=%q "+
					"stderr=%q", tc.classification, res.ExitCode, res.Stdout, res.Stderr)
			}

			rec = do(mux, claimsFor(tc.subject, "tools"), http.MethodDelete,
				"/v1/sandbox/"+created.SandboxID, "")
			if rec.Code != http.StatusOK && rec.Code != http.StatusNoContent {
				t.Fatalf("DELETE = %d, want 200 or 204: %s", rec.Code, rec.Body.String())
			}
			if _, still := containerField(t, created.SandboxID, "{{.Id}}"); still {
				t.Errorf("DELETE answered %d but %s is still on this box", rec.Code, created.SandboxID)
			}
		})
	}
}
