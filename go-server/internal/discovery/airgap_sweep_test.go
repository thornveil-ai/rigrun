// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package discovery

import (
	"context"
	"errors"
	"net"
	"strings"
	"sync"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/offline"
)

func TestAirgap_NoSweepLeavesThisPCWhileTheSwitchIsOn(t *testing.T) {
	prev := offline.IsOfflineMode()
	offline.SetOfflineMode(true)
	t.Cleanup(func() { offline.SetOfflineMode(prev) })

	ctx := context.Background()

	lanCalled := 0
	lanRes := SweepLAN(ctx, SweepOptions{
		LAN: true,
		LANInterfaces: func() ([]net.Addr, error) {
			lanCalled++
			return nil, errors.New("fake interface error")
		},
	})
	if lanRes.Refused == nil || !strings.Contains(lanRes.Refused.Reason, "Air-gapped") {
		t.Fatalf("SweepLAN Refused = %#v, want Air-gapped refusal", lanRes.Refused)
	}
	if lanRes.EndpointsScanned != 0 || lanCalled != 0 {
		t.Fatalf("SweepLAN scanned=%d lanCalled=%d, want 0 and 0", lanRes.EndpointsScanned, lanCalled)
	}

	tsCalled := 0
	tsRes := SweepTailscale(ctx, SweepOptions{
		Tailscale: true,
		TailscaleStatus: func(context.Context) ([]byte, error) {
			tsCalled++
			return nil, errors.New("fake tailscale error")
		},
	})
	if tsRes.Refused == nil || !strings.Contains(tsRes.Refused.Reason, "Air-gapped") {
		t.Fatalf("SweepTailscale Refused = %#v, want Air-gapped refusal", tsRes.Refused)
	}
	if tsRes.EndpointsScanned != 0 || tsCalled != 0 {
		t.Fatalf("SweepTailscale scanned=%d tsCalled=%d, want 0 and 0", tsRes.EndpointsScanned, tsCalled)
	}

	var mu sync.Mutex
	var dialled []string
	cfgRes := SweepConfigured(ctx, SweepOptions{
		Configured: []string{
			"http://127.0.0.1:19999",
			"http://192.0.2.10:8080",
			"https://api.example.com:8443",
		},
		Prober: &Prober{
			DialContext: func(_ context.Context, _, address string) (net.Conn, error) {
				mu.Lock()
				dialled = append(dialled, address)
				mu.Unlock()
				return nil, errors.New("connection refused in test")
			},
		},
	})
	if len(dialled) != 1 || dialled[0] != "127.0.0.1:19999" {
		t.Fatalf("SweepConfigured dialled %v, want only [127.0.0.1:19999]", dialled)
	}
	joinedNotes := strings.Join(cfgRes.Notes, " | ")
	if !strings.Contains(joinedNotes, "2") || !strings.Contains(joinedNotes, "Air-gapped") {
		t.Fatalf("SweepConfigured Notes = %v, want skipped count (2) and Air-gapped explanation", cfgRes.Notes)
	}
}
