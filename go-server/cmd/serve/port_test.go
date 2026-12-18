// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package main

import (
	"strings"
	"testing"
)

// FINISH.md P0-189 — RIGRUN_BACKEND_PORT was read by nothing in this binary.
//
// The defect these pin is not "the wrong port was chosen". It is that a caller
// could set the documented isolation variable, receive no error, and bind 8787.
// So the load-bearing assertion in this file is the FIRST one: the variable
// alone, with no flag, decides the port. Revert cmd/serve/main.go to
//
//	port := flag.Int("port", 8787, "HTTP server port")
//
// with no resolveListenPort call and TestEnvVarAloneDecidesThePort still
// compiles — resolveListenPort would be unused, not absent — which is why the
// companion assertion lives in main.go's own wiring test below.

func TestEnvVarAloneDecidesThePort(t *testing.T) {
	got, err := resolveListenPort(false, DefaultBackendPort, "49321", BackendPortEnvVar)
	if err != nil {
		t.Fatalf("RIGRUN_BACKEND_PORT=49321 with no -port: unexpected error %v", err)
	}
	if got.Port != 49321 {
		t.Fatalf("port = %d, want 49321 — the environment variable is being ignored, "+
			"which is the whole of P0-189", got.Port)
	}
	if got.Source != portFromEnv {
		t.Errorf("source = %q, want %q", got.Source, portFromEnv)
	}
	if !strings.Contains(got.Detail, BackendPortEnvVar) {
		t.Errorf("detail %q does not name %s; an operator cannot tell which mechanism won",
			got.Detail, BackendPortEnvVar)
	}
}

func TestNothingSetUsesTheDefaultAndSaysSo(t *testing.T) {
	got, err := resolveListenPort(false, DefaultBackendPort, "", BackendPortEnvVar)
	if err != nil {
		t.Fatalf("unexpected error with nothing set: %v", err)
	}
	if got.Port != DefaultBackendPort {
		t.Fatalf("port = %d, want %d", got.Port, DefaultBackendPort)
	}
	if got.Source != portFromDefault {
		t.Errorf("source = %q, want %q", got.Source, portFromDefault)
	}
	if !strings.Contains(got.Detail, "default") {
		t.Errorf("detail %q does not say the default applied", got.Detail)
	}
}

func TestBlankEnvVarIsTreatedAsUnset(t *testing.T) {
	// Matches parsePortOverride() in electron/main/backend-port.ts. An exported
	// but empty variable is what a shell leaves behind when something was
	// cleared; failing on it would break builds over a value nobody chose.
	for _, raw := range []string{"", "   ", "\t"} {
		got, err := resolveListenPort(false, DefaultBackendPort, raw, BackendPortEnvVar)
		if err != nil {
			t.Fatalf("%s=%q should be treated as unset, got error %v", BackendPortEnvVar, raw, err)
		}
		if got.Source != portFromDefault {
			t.Errorf("%s=%q: source = %q, want %q", BackendPortEnvVar, raw, got.Source, portFromDefault)
		}
	}
}

func TestFlagAloneStillWorks(t *testing.T) {
	// Dockerfile.production CMD ["-port","8787"], docker-compose command: and
	// systemd/rigrun.service all pass the flag and set no variable. None of them
	// may start failing because of this item.
	got, err := resolveListenPort(true, 8787, "", BackendPortEnvVar)
	if err != nil {
		t.Fatalf("-port 8787 with no environment: unexpected error %v", err)
	}
	if got.Port != 8787 || got.Source != portFromFlag {
		t.Fatalf("port=%d source=%q, want 8787/%q", got.Port, got.Source, portFromFlag)
	}
}

func TestFlagAndEnvAgreeingIsFine(t *testing.T) {
	// The desktop's shape: backend-port.ts resolves RIGRUN_BACKEND_PORT and then
	// passes the SAME number as -port. If this ever became an error the packaged
	// app would stop starting, so it is pinned.
	got, err := resolveListenPort(true, 49321, "49321", BackendPortEnvVar)
	if err != nil {
		t.Fatalf("flag and env agreeing must not be an error, got %v", err)
	}
	if got.Port != 49321 {
		t.Fatalf("port = %d, want 49321", got.Port)
	}
}

func TestAnUnusableEnvValueIsFatalAndNeverFallsBackTo8787(t *testing.T) {
	// The literal value 39D's packaged run used, plus the shapes that would
	// silently become something else under a looser parser. "0" is in the list
	// because it is the one bad value that a naive Atoi accepts and that binds
	// a RANDOM port — success, on an address nothing can find.
	for _, bad := range []string{"not-a-port", "0", "-1", "65536", "8787abc", "87 87", "0x1F91"} {
		got, err := resolveListenPort(false, DefaultBackendPort, bad, BackendPortEnvVar)
		if err == nil {
			t.Fatalf("%s=%q was accepted and produced port %d; an unusable value must be fatal",
				BackendPortEnvVar, bad, got.Port)
		}
		if got.Port == DefaultBackendPort {
			t.Fatalf("%s=%q returned the 8787 default alongside its error; a caller that "+
				"ignores the error would land on exactly the port it was set to avoid",
				BackendPortEnvVar, bad)
		}
		if !strings.Contains(err.Error(), bad) {
			t.Errorf("%s=%q: error %q does not name the offending value", BackendPortEnvVar, bad, err)
		}
		if !strings.Contains(err.Error(), BackendPortEnvVar) {
			t.Errorf("%s=%q: error %q does not name the variable", BackendPortEnvVar, bad, err)
		}
	}
}

func TestFlagAndEnvDisagreeingIsFatalAndNamesBoth(t *testing.T) {
	_, err := resolveListenPort(true, 9000, "49321", BackendPortEnvVar)
	if err == nil {
		t.Fatal("-port 9000 with RIGRUN_BACKEND_PORT=49321 was resolved silently; " +
			"picking one without saying so is the defect wearing the other hat")
	}
	for _, want := range []string{"9000", "49321", BackendPortEnvVar} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("error %q does not name %q", err, want)
		}
	}
}

func TestAnUnusableFlagValueIsAlsoFatal(t *testing.T) {
	// Not the reported defect, but the flag was never validated either: -port 0
	// bound a random port and printed "Starting RigRun API server on port 0".
	if _, err := resolveListenPort(true, 0, "", BackendPortEnvVar); err == nil {
		t.Fatal("-port 0 was accepted; it binds a random port and reports success")
	}
	if _, err := resolveListenPort(true, 70000, "", BackendPortEnvVar); err == nil {
		t.Fatal("-port 70000 was accepted")
	}
}
