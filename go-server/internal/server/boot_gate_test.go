// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// ---------------------------------------------------------------------------
// The boot gate, on its own, without a Server around it.
//
// FINISH.md P0-161. Three properties, and the third is the one that caught a
// real defect in the first implementation of this file:
//
//  1. The port answers IMMEDIATELY, with 503 and a named phase. Before this
//     existed the socket was opened by the last line of startup and a client
//     got ECONNREFUSED for the whole of it.
//  2. /health does not say 200 until the real handler is promoted. A 200 during
//     boot is the P0-161 failure itself: the desktop signs in the moment /health
//     is healthy, and the credential it signs in with is written last.
//  3. NOT ONE REQUEST IS DROPPED ACROSS THE PROMOTION. The first version handed
//     the LISTENER over instead of swapping the handler, which left two accept
//     loops racing on one socket; the connections the retiring loop won were
//     closed without a response, and /health never reached 200 at all. This test
//     hammers the port from four goroutines while the swap happens and fails on
//     any transport error or any status that is neither 503 nor 200.
// ---------------------------------------------------------------------------

func freeLoopbackPort(t *testing.T) int {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("reserving a port: %v", err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	_ = ln.Close()
	return port
}

func TestBootGateAnswersBeforeTheServerExists(t *testing.T) {
	gate, err := BindEarly(freeLoopbackPort(t), false)
	if err != nil {
		t.Fatalf("BindEarly: %v", err)
	}
	t.Cleanup(func() { _ = gate.Server().Close() })

	base := fmt.Sprintf("http://127.0.0.1:%d", gate.Port())

	gate.Phase("resolving-chat-backend", "looking for a model server that answers")

	resp, err := http.Get(base + "/health")
	if err != nil {
		t.Fatalf("the port was bound but nothing answered /health: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()

	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("a starting server answered /health with %d.\n"+
			"200 means 'the API is serving, the local credential exists'; a starting server "+
			"has neither, and a client that believes it does will try to sign in with a file "+
			"that has not been written yet.", resp.StatusCode)
	}

	var body BootPhase
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		t.Fatalf("the boot response is not the JSON a client can read: %v", err)
	}
	if body.Status != "starting" {
		t.Fatalf("boot status = %q, want %q", body.Status, "starting")
	}
	if body.Phase != "resolving-chat-backend" {
		t.Fatalf("boot phase = %q, want the phase that was set", body.Phase)
	}
	if body.Detail == "" {
		t.Fatal("the boot response names no detail, so a user is told a server is starting and not what it is doing")
	}
	if body.Port != gate.Port() {
		t.Fatalf("boot response reports port %d, bound %d", body.Port, gate.Port())
	}
}

func TestBootGatePromotionDropsNoRequest(t *testing.T) {
	gate, err := BindEarly(freeLoopbackPort(t), false)
	if err != nil {
		t.Fatalf("BindEarly: %v", err)
	}
	t.Cleanup(func() { _ = gate.Server().Close() })

	base := fmt.Sprintf("http://127.0.0.1:%d", gate.Port())

	var (
		stop      atomic.Bool
		wg        sync.WaitGroup
		mu        sync.Mutex
		failures  []string
		saw503    atomic.Bool
		saw200    atomic.Bool
		attempted atomic.Int64
	)

	// A dedicated client per goroutine, keep-alives ON: that is what the
	// desktop's health poll looks like, and a connection reused across the
	// promotion is exactly what a handler swap must survive.
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			client := &http.Client{Timeout: 5 * time.Second}
			for !stop.Load() {
				attempted.Add(1)
				resp, err := client.Get(base + "/health")
				if err != nil {
					mu.Lock()
					failures = append(failures, err.Error())
					mu.Unlock()
					return
				}
				code := resp.StatusCode
				_ = resp.Body.Close()
				switch code {
				case http.StatusServiceUnavailable:
					saw503.Store(true)
				case http.StatusOK:
					saw200.Store(true)
				default:
					mu.Lock()
					failures = append(failures, fmt.Sprintf("unexpected status %d", code))
					mu.Unlock()
					return
				}
			}
		}()
	}

	// Let the pollers establish themselves against the boot handler, then swap.
	time.Sleep(150 * time.Millisecond)
	gate.Promote(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"status":"ok"}`))
	}))
	time.Sleep(150 * time.Millisecond)
	stop.Store(true)
	wg.Wait()

	if len(failures) > 0 {
		t.Fatalf("%d request(s) failed across the promotion, out of %d attempted.\n"+
			"A client polling this port must see 503 then 200 and never a broken connection: "+
			"a transport error is what makes it conclude the server died.\nFirst failures: %v",
			len(failures), attempted.Load(), failures[:min(len(failures), 3)])
	}
	if !saw503.Load() {
		t.Fatal("no 503 was ever observed, so the boot phase is not being served")
	}
	if !saw200.Load() {
		t.Fatal("no 200 was ever observed, so promotion did not take effect")
	}
}
