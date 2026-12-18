// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package discovery

import (
	"context"
	"encoding/json"
	"os"
	"strings"
	"testing"
)

// Live evidence, not part of the suite.
//
// Everything else in this package is hermetic: httptest replays recorded bodies
// and no packet leaves the machine. This one file talks to a real box, and it
// only runs when someone asks for it:
//
//	RIGRUN_DISCOVERY_LIVE=http://100.64.0.1 go test ./internal/discovery/ \
//	    -run TestLive -v -count=1
//
// It is read-only -- GET /v1/models and a one-word chat completion, nothing
// else -- and it is skipped by default because a test that needs someone's rig
// powered on goes red for reasons that have nothing to do with the code.

const liveEnv = "RIGRUN_DISCOVERY_LIVE"

// livePorts are the reference topology: three healthy models, a proxy that
// advertises three and serves none, and a control web UI that is not an
// inference endpoint at all.
var livePorts = []int{8087, 8088, 8089, 8090, 8788}

func TestLiveReferenceBox(t *testing.T) {
	host := strings.TrimSpace(os.Getenv(liveEnv))
	if host == "" {
		t.Skipf("set %s=http://host to run the live evidence probe", liveEnv)
	}
	host = strings.TrimSuffix(host, "/")

	for _, port := range livePorts {
		endpoint := host
		if !strings.Contains(strings.TrimPrefix(host, "http://"), ":") {
			endpoint = host + ":" + itoa(port)
		}
		res := Probe(context.Background(), endpoint, SourceTailscale, nil)
		raw, err := json.MarshalIndent(res, "", "  ")
		if err != nil {
			t.Fatal(err)
		}
		t.Logf("\n=== %s ===\n%s", endpoint, raw)
	}
}

func itoa(i int) string {
	if i == 0 {
		return "0"
	}
	var b [8]byte
	n := len(b)
	for i > 0 {
		n--
		b[n] = byte('0' + i%10)
		i /= 10
	}
	return string(b[n:])
}

// The tailnet sweep, live. The missing capability, exercised end to end against
// a real tailnet: enumerate peers with the real CLI, probe every online one, and
// print the ledger. Gated separately because it touches every machine the user
// owns.
//
//	RIGRUN_DISCOVERY_LIVE_TAILNET=1 go test ./internal/discovery/ \
//	    -run TestLiveTailnetSweep -v -count=1 -timeout 10m
func TestLiveTailnetSweep(t *testing.T) {
	if os.Getenv("RIGRUN_DISCOVERY_LIVE_TAILNET") == "" {
		t.Skip("set RIGRUN_DISCOVERY_LIVE_TAILNET=1 to sweep the real tailnet")
	}
	sweep := SweepTailscale(context.Background(), SweepOptions{Tailscale: true})
	raw, err := json.MarshalIndent(sweep, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("\n%s", raw)
}
