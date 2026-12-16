// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// ---------------------------------------------------------------------------
// Binding the port BEFORE the server is built, and saying what it is doing.
//
// FINISH.md P0-161. The socket used to be opened by the LAST line of startup:
// cmd/serve resolved a chat backend, opened fourteen stores, probed Docker and
// built the whole handler chain, and only then called ListenAndServe. Measured
// on a fresh profile on the author's workstation, /health first answered
// 54.8 seconds after spawn, of which 47 seconds was ONE call --
// resolveChatBackend's model-server sweep, whose duration is set by how long
// other machines on the network take to answer, not by anything this process
// does.
//
// For the whole of those 54.8 seconds the desktop app got ECONNREFUSED, which
// is indistinguishable from "this server will never exist". It waited 30
// seconds, gave up, and tried to sign in against a server that was not
// listening. So the cost was not only long, it was INVISIBLE and UNATTRIBUTED:
// nothing anywhere could say what was being waited for or how far along it was.
//
// The repair is not a bigger client timeout. It is to bind the listener first --
// within milliseconds of the preflight refusals in cmd/serve -- and answer
// every request with a machine-readable statement of which startup phase is
// running and how long it has been running for. The expensive work then happens
// with the socket already open, and a client can render "Discovering model
// servers -- 12s" instead of a blank screen.
//
// WHAT /health MEANS, DECIDED AND STATED.
//
//	200  The API is serving. Stores are open, authentication is wired, and
//	     <dataDir>/local-credential.json has been provisioned. UNCHANGED.
//	503  The process is alive and starting. The body names the phase.
//
// It would have been easier to answer 200 from here and let clients discover
// the truth on their next request. That is precisely the P0-161 failure: the
// desktop keys auth:login-local off a healthy /health, and the local-owner
// credential is written in the LAST second of startup. A 200 during boot would
// send the app to sign in with a credential file that does not exist yet and
// land it on an email/password form for a server on the user's own computer.
// So readiness keeps its meaning and boot gets a different code -- which is also
// what cmd/healthcheck and every container probe already understand, because
// they test for 200 specifically.
//
// ONE LISTENER, ONE ACCEPT LOOP, ONE http.Server. The hand-off swaps the
// HANDLER, not the socket and not the server.
//
// The first version of this did hand the listener over — the gate served on a
// wrapper whose Close() was a no-op, then the real server called Serve on the
// raw listener. It does not work, and the way it fails is worth writing down
// because it looks correct: net/http's Serve loop only exits when Accept
// RETURNS AN ERROR. A listener that refuses to close never produces that error,
// so the gate's accept loop kept running alongside the real server's, the two
// raced for every incoming connection, and the ones the (already closed) gate
// won were dropped without a response. Measured: /health never reached 200 at
// all after the swap.
//
// There is no version of two-accept-loops that is safe, and the variants that
// try to stop one of them (a self-dial to unblock Accept, a "stopped" flag
// checked after Accept returns) all leave a window in which a real client
// connection is accepted by the loop that is shutting down and dropped. So
// there is exactly one http.Server for the life of the process. It is built
// HERE, with the production timeouts, and Start adopts it rather than
// constructing its own.
//
// WHAT THE GATE SERVES, AND ONLY THAT. One JSON object describing this
// process's startup phase. No routes, no mux, no user data, no configuration,
// no identity, and no way to reach any of those: the handler is a single
// function that ignores the path. That matters because the gate binds before
// Start()'s guardUnauthenticatedExposure has the fully-resolved auth mode to
// judge (the JWT service is not built yet). BindEarly runs that same guard for
// the case it CAN decide -- an explicit -no-auth -- and for the remaining case
// (authentication was meant to be on and its key generation failed) Start()
// still refuses, the process exits, and the only thing that was ever exposed is
// a status line with no subject.
// ---------------------------------------------------------------------------

// BootPhase is one named stage of startup, as reported over the wire.
type BootPhase struct {
	// Status is always "starting" for a gate response. Clients switch on it.
	Status string `json:"status"`
	// Phase is a stable machine-readable identifier, e.g. "resolving-chat-backend".
	Phase string `json:"phase"`
	// Detail is a sentence for a human, e.g. the address being probed.
	Detail string `json:"detail,omitempty"`
	// ElapsedMS is milliseconds since the listener bound, so a client can render
	// progress without keeping its own clock or trusting its own spawn time.
	ElapsedMS int64 `json:"elapsed_ms"`
	// Version is the server build, so a client can tell a stale binary from a
	// slow one while it is still starting.
	Version string `json:"version"`
	// Port is the port that is actually bound. The desktop moves the port when
	// 8787 is taken; this is the confirmation that it landed where it thinks.
	Port int `json:"port"`
}

// BootGate is a bound listener serving startup status until the real server
// takes it over.
type BootGate struct {
	ln      net.Listener
	posture tlsPosture
	srv     *http.Server
	port    int
	bound   time.Time

	// live is the handler every request goes through. It holds the boot handler
	// until Promote swaps in the real one. atomic.Value rather than a mutex so
	// the read on the request path costs nothing.
	live atomic.Value // http.Handler

	// done carries the accept loop's exit. The loop starts in BindEarly, because
	// a bound port with nobody accepting is not an improvement on a closed one:
	// connections would sit in the backlog unanswered for the whole of startup,
	// which is the blank screen this item exists to remove wearing a different
	// hat. Whoever ends up owning the server's lifetime blocks on Wait.
	done chan error

	mu     sync.RWMutex
	phase  string
	detail string
}

// Production transport timeouts.
//
// These are the values Start used to set on the http.Server it built for
// itself; they live here now because the server the process runs is the one
// BindEarly creates, and a boot listener with shorter timeouts would silently
// become the timeouts of the whole API after the swap. WriteTimeout in
// particular is 5 minutes because research pipelines and SSE streams run that
// long — a 15-second boot-shaped value would have cut every long stream.
const (
	serverReadTimeout  = 30 * time.Second
	serverWriteTimeout = 300 * time.Second
	serverIdleTimeout  = 120 * time.Second
)

// BootHost is the address the server will bind, resolved the same way Start()
// resolves it.
//
// Exported so cmd/serve can bind the gate on exactly the address the real
// server will use. A second copy of this expression is how the two ends drift.
func BootHost() string {
	host := strings.TrimSpace(os.Getenv("RIGRUN_BIND_ADDR"))
	if host == "" {
		host = "127.0.0.1"
	}
	return host
}

// BindEarly opens the listener and starts serving startup status on it.
//
// noAuth must be the -no-auth flag as parsed by the caller. It is used for the
// unauthenticated-exposure guard, which runs HERE for the same reason it runs
// in Start(): the point of that guard is that the socket never exists.
func BindEarly(port int, noAuth bool) (*BootGate, error) {
	host := BootHost()

	if noAuth {
		if err := guardUnauthenticatedExposure(authModeNone, host); err != nil {
			return nil, err
		}
	}

	// P0-5 preserved and, in fact, strengthened: the transport is decided
	// before the bind, and now it is decided before the FIRST bind rather than
	// before the only one. A certificate that cannot be loaded is still a
	// startup failure with no listener behind it.
	posture, err := resolveTLSPosture(host)
	if err != nil {
		return nil, err
	}

	addr := net.JoinHostPort(host, strconv.Itoa(port))
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		return nil, fmt.Errorf("cannot bind %s: %w", addr, err)
	}

	tcpAddr, ok := ln.Addr().(*net.TCPAddr)
	if !ok {
		_ = ln.Close()
		return nil, fmt.Errorf("listener on %s is not TCP", addr)
	}

	g := &BootGate{
		ln:      ln,
		posture: posture,
		port:    tcpAddr.Port,
		bound:   time.Now(),
		phase:   "starting",
		detail:  "the server process is initialising",
	}
	g.live.Store(http.Handler(http.HandlerFunc(g.serveBoot)))
	g.done = make(chan error, 1)
	g.srv = &http.Server{
		Addr:         addr,
		Handler:      http.HandlerFunc(g.dispatch),
		ReadTimeout:  serverReadTimeout,
		WriteTimeout: serverWriteTimeout,
		IdleTimeout:  serverIdleTimeout,
		TLSConfig:    tlsServerConfig(),
	}

	go func() {
		if posture.enabled {
			g.done <- g.srv.ServeTLS(ln, posture.certFile, posture.keyFile)
			return
		}
		g.done <- g.srv.Serve(ln)
	}()

	log.Printf("BOOT_BOUND | addr=%s tls=%t | the port is open and answering 503 with a startup phase; "+
		"/health returns 200 only when the API is actually serving",
		net.JoinHostPort(host, strconv.Itoa(g.port)), posture.enabled)

	return g, nil
}

// dispatch routes one request through whichever handler is current.
func (g *BootGate) dispatch(w http.ResponseWriter, r *http.Request) {
	h, _ := g.live.Load().(http.Handler)
	if h == nil {
		// Unreachable: live is stored before the server is constructed. Answered
		// rather than panicked, because a nil handler on a health probe should
		// not take the process down.
		http.Error(w, "starting", http.StatusServiceUnavailable)
		return
	}
	h.ServeHTTP(w, r)
}

// Promote makes the real API handler current.
//
// Requests already in flight finish on the boot handler; every request accepted
// after this line goes to the API. There is no instant at which the socket is
// closed, unbound, or served by nothing, which is the entire reason the gate
// swaps a handler rather than a listener.
func (g *BootGate) Promote(h http.Handler) {
	if g == nil || h == nil {
		return
	}
	g.live.Store(h)
}

// Server is the one http.Server bound to this port, for the caller to serve on
// and to shut down.
func (g *BootGate) Server() *http.Server {
	if g == nil {
		return nil
	}
	return g.srv
}

// Wait blocks until the accept loop stops, and reports why.
//
// The loop itself has been running since BindEarly. This is what Start returns
// through, so the caller's control flow is unchanged: Start still blocks for the
// life of the server and still returns http.ErrServerClosed on a clean stop.
func (g *BootGate) Wait() error {
	return <-g.done
}

// Phase records which stage of startup is running now.
//
// Logged as well as published, because the two audiences are different: the
// log line is what an operator reads after the fact, and the wire field is what
// the desktop renders while it is happening.
func (g *BootGate) Phase(phase, detail string) {
	if g == nil {
		return
	}
	g.mu.Lock()
	g.phase = phase
	g.detail = detail
	g.mu.Unlock()
	log.Printf("BOOT_PHASE | %s | %s | elapsed=%dms", phase, detail, g.Elapsed().Milliseconds())
}

// Elapsed is how long the port has been bound.
func (g *BootGate) Elapsed() time.Duration {
	if g == nil {
		return 0
	}
	return time.Since(g.bound)
}

// Port is the port actually bound.
func (g *BootGate) Port() int {
	if g == nil {
		return 0
	}
	return g.port
}

// Listener is the bound socket, for the real server to serve on.
func (g *BootGate) Listener() net.Listener {
	if g == nil {
		return nil
	}
	return g.ln
}

// Snapshot is the current phase, for tests and for the real server's own
// startup log.
func (g *BootGate) Snapshot() BootPhase {
	g.mu.RLock()
	phase, detail := g.phase, g.detail
	g.mu.RUnlock()
	return BootPhase{
		Status:    "starting",
		Phase:     phase,
		Detail:    detail,
		ElapsedMS: g.Elapsed().Milliseconds(),
		Version:   Version,
		Port:      g.port,
	}
}

func (g *BootGate) serveBoot(w http.ResponseWriter, r *http.Request) {
	body := g.Snapshot()

	// FINISH.md P3-1960. This 503 carried NO Access-Control-Allow-Origin, so the
	// one context with a user in it could not read the phase payload the boot
	// gate exists to publish. Measured at the socket against the shipped binary
	// with Origin: app://localhost -- 503 with ACAO null, then 200 with ACAO
	// app://localhost once the API was promoted. The renderer's auth probe of
	// /v1/desktop/config therefore THREW during startup and classified a server
	// that was answering as unreachable, and every packaged launch logged a red
	// CORS error: 11 of 11 runs.
	//
	// The CORS middleware cannot help here: it is built with the server, which
	// by definition does not exist yet while this handler is live. So the gate
	// answers the narrow version of the same question itself, reusing this
	// package's own isLocalDevOrigin rather than a second opinion about what
	// counts as the desktop.
	//
	// Nothing is disclosed by doing so. The body is phase, detail, elapsed,
	// version and port -- facts anyone who can already reach this socket has,
	// and the header only lets a SCRIPT on a local-desktop origin read a reply
	// the browser already received.
	if origin := r.Header.Get("Origin"); origin != "" && isLocalDevOrigin(origin) {
		w.Header().Set("Access-Control-Allow-Origin", origin)
		w.Header().Set("Vary", "Origin")
	}

	// Retry-After is the honest answer to "when should I ask again" and costs a
	// polling client nothing to ignore. One second: this is a local socket and
	// the phase changes on the order of seconds.
	w.Header().Set("Retry-After", "1")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusServiceUnavailable)

	if r.Method == http.MethodHead {
		return
	}
	_ = json.NewEncoder(w).Encode(body)
}
