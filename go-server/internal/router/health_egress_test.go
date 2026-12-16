// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package router

import (
	"context"
	"errors"
	"net"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func installNonLoopbackDialGuard(t *testing.T) func() []string {
	t.Helper()
	orig := http.DefaultTransport
	var (
		mu     sync.Mutex
		dialed []string
	)
	http.DefaultTransport = &http.Transport{
		DialContext: func(_ context.Context, _, addr string) (net.Conn, error) {
			host, _, err := net.SplitHostPort(addr)
			if err != nil {
				host = addr
			}
			isLoop := strings.EqualFold(host, "localhost")
			if ip := net.ParseIP(host); ip != nil && ip.IsLoopback() {
				isLoop = true
			}
			if !isLoop {
				mu.Lock()
				dialed = append(dialed, addr)
				mu.Unlock()
			}
			return nil, errors.New("test dial guard refused connection")
		},
	}
	t.Cleanup(func() {
		http.DefaultTransport = orig
	})
	return func() []string {
		mu.Lock()
		defer mu.Unlock()
		out := make([]string, len(dialed))
		copy(out, dialed)
		return out
	}
}

func TestHealthMonitorDialsNothingOutsideThisMachineByDefault(t *testing.T) {
	recorded := installNonLoopbackDialGuard(t)

	hm := NewHealthMonitor("", false, 5*time.Millisecond)
	hm.Start(context.Background())
	time.Sleep(200 * time.Millisecond)
	hm.Stop()

	if got := recorded(); len(got) != 0 {
		t.Fatalf("default HealthMonitor dialed outside loopback with no gate: %v", got)
	}
}

func TestCloudProbeStopsWhenTheGateClosesAndComesBack(t *testing.T) {
	recorded := installNonLoopbackDialGuard(t)

	var allow atomic.Bool
	allow.Store(true)

	hm := NewHealthMonitor("", false, 15*time.Millisecond)
	hm.SetCloudProbeGate(allow.Load)
	if !hm.CloudProbeActive() {
		t.Fatal("CloudProbeActive() = false with gate returning true")
	}

	hm.Start(context.Background())
	defer hm.Stop()

	deadline := time.Now().Add(2 * time.Second)
	for len(recorded()) == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if len(recorded()) == 0 {
		t.Fatal("control failed: open gate never dialed OpenRouter")
	}

	allow.Store(false)
	hm.RefreshCloudProbe()
	if hm.CloudProbeActive() {
		t.Fatal("CloudProbeActive() = true immediately after gate closed + RefreshCloudProbe()")
	}

	time.Sleep(250 * time.Millisecond)
	frozen := len(recorded())
	time.Sleep(300 * time.Millisecond)
	if after := len(recorded()); after != frozen {
		t.Fatalf("cloud probe kept dialing while gate was closed: frozen=%d after=%d", frozen, after)
	}

	allow.Store(true)
	hm.RefreshCloudProbe()
	if !hm.CloudProbeActive() {
		t.Fatal("CloudProbeActive() = false after gate re-opened + RefreshCloudProbe()")
	}

	reopenDeadline := time.Now().Add(2 * time.Second)
	for len(recorded()) <= frozen && time.Now().Before(reopenDeadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if len(recorded()) <= frozen {
		t.Fatalf("cloud probe did not resume dialing after gate re-opened (count=%d)", len(recorded()))
	}
}
