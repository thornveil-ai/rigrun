// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package discovery

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// fakeNet stands in for a network: a set of addresses that answer, and nothing
// else. Every other address refuses, exactly as a closed port does.
//
// This is what makes the sweep tests hermetic. A sweep aimed at 100.64.0.1
// never leaves the machine -- the dial and the HTTP transport are both routed
// here. A suite that reaches the real rig goes red when someone unplugs it.
type fakeNet struct {
	// answers maps "host:port" to the httptest server backing it.
	answers map[string]*httptest.Server
	// dialed records every address the sweep tried, so a test can assert what
	// was and was not scanned.
	dialed []string
}

func newFakeNet() *fakeNet {
	return &fakeNet{answers: map[string]*httptest.Server{}}
}

// serve wires host:port to a replayed endpoint.
func (f *fakeNet) serve(t *testing.T, host string, port int, ep *fakeEndpoint) {
	t.Helper()
	f.answers[net.JoinHostPort(host, fmt.Sprint(port))] = ep.start(t)
}

func (f *fakeNet) dialContext(ctx context.Context, network, address string) (net.Conn, error) {
	f.dialed = append(f.dialed, address)
	srv, ok := f.answers[address]
	if !ok {
		return nil, &net.OpError{
			Op: "dial", Net: network,
			Err: errors.New("connect: connection refused"),
		}
	}
	return (&net.Dialer{}).DialContext(ctx, network, strings.TrimPrefix(srv.URL, "http://"))
}

func (f *fakeNet) prober() *Prober {
	return &Prober{
		DialContext: f.dialContext,
		Client: &http.Client{
			Transport: &http.Transport{DialContext: f.dialContext},
		},
	}
}

func statusFn(body string) func(context.Context) ([]byte, error) {
	return func(context.Context) ([]byte, error) { return []byte(body), nil }
}

// The whole reference topology, swept from a tailnet peer.
//
// Five ports, five different truths, one sweep. This is the acceptance test for
// the failure at the top of the design: 8087/8088/8089 are proven, 8090 is
// named as advertising three and serving none, 8788 is listening but is not an
// inference endpoint.
func TestSweepTailscale_ReferenceTopology(t *testing.T) {
	fn := newFakeNet()
	const rig = "100.64.0.1"
	fn.serve(t, rig, 8087, &fakeEndpoint{modelsBody: fx8087Models, completionBody: fx8087Completion})
	fn.serve(t, rig, 8088, &fakeEndpoint{modelsBody: fx8088Models, completionBody: fx8088Completion})
	fn.serve(t, rig, 8089, &fakeEndpoint{modelsBody: fx8089Models, completionBody: fx8089Completion})
	fn.serve(t, rig, 8090, &fakeEndpoint{
		modelsBody:       fx8090Models,
		completionStatus: http.StatusBadGateway,
		completionBody:   fx8090Completion502,
	})
	// 8788 is not in RemotePorts, so give the control UI a port that is swept:
	// what matters is that an HTTP server which is not an inference endpoint is
	// classified as reachable-not-serving rather than offered or dropped.
	fn.serve(t, rig, 8091, &fakeEndpoint{modelsStatus: http.StatusNotFound, modelsBody: fx8788Models404})

	sweep := SweepTailscale(context.Background(), SweepOptions{
		Tailscale:       true,
		Prober:          fn.prober(),
		TailscaleStatus: statusFn(fxTailscaleStatus),
	})

	if sweep.Refused != nil {
		t.Fatalf("the tailnet was enumerable; got refusal %q", sweep.Refused.Reason)
	}
	if sweep.Source != SourceTailscale {
		t.Fatalf("got source %q", sweep.Source)
	}

	byEndpoint := map[string]ProbeResult{}
	for _, r := range sweep.Results {
		byEndpoint[r.Endpoint] = r
	}

	// The three that answer.
	for _, want := range []struct {
		port  int
		model string
	}{
		{8087, "qwen3.8-27b"},
		{8088, "muse-glimmer-30b"},
		{8089, "gemma4-26b-a4b"},
	} {
		ep := fmt.Sprintf("http://%s:%d", rig, want.port)
		r, ok := byEndpoint[ep]
		if !ok {
			t.Errorf("%s missing from the sweep entirely", ep)
			continue
		}
		if !r.IsServing() {
			t.Errorf("%s must be serving, got %+v", ep, r)
			continue
		}
		ids := r.AnsweredModelIDs()
		if len(ids) != 1 || ids[0] != want.model {
			t.Errorf("%s: want [%s], got %v", ep, want.model, ids)
		}
		if r.Peer == nil || *r.Peer != "rig-01" {
			t.Errorf("%s: want peer rig-01, got %v", ep, r.Peer)
		}
	}

	// The proxy: present, named, never offered.
	proxy, ok := byEndpoint[fmt.Sprintf("http://%s:8090", rig)]
	if !ok {
		t.Fatal(":8090 must appear in the ledger; 'not offered, and here is why' is the whole value")
	}
	if proxy.IsServing() {
		t.Fatal(":8090 answered nothing and must never be offered")
	}
	if len(proxy.Serving.AdvertisedButDead) != 2 {
		t.Errorf(":8090 advertised two distinct ids and served neither, got %+v", proxy.Serving.AdvertisedButDead)
	}
	if len(proxy.Serving.DuplicateIDs) != 1 {
		t.Errorf(":8090 repeated an id; want it reported, got %+v", proxy.Serving.DuplicateIDs)
	}

	// The web UI: listening, not inference.
	ui, ok := byEndpoint[fmt.Sprintf("http://%s:8091", rig)]
	if !ok {
		t.Fatal("an HTTP server that is not an inference endpoint must still be reported")
	}
	if ui.ReachableNotServing == nil {
		t.Fatalf("want reachable-not-serving, got %+v", ui)
	}

	// Offline peers are not dialled, and the omission is stated.
	for _, addr := range fn.dialed {
		if strings.HasPrefix(addr, "100.64.0.3") || strings.HasPrefix(addr, "100.64.0.4") {
			t.Errorf("an offline peer must not be probed; dialled %s", addr)
		}
		if strings.HasPrefix(addr, "100.64.0.2") {
			t.Errorf("this machine belongs to the local sweep, not the tailnet sweep; dialled %s", addr)
		}
	}
	notes := strings.Join(sweep.Notes, " | ")
	if !strings.Contains(notes, "offline") {
		t.Errorf("the skipped peers must be stated, got notes %v", sweep.Notes)
	}
	if !strings.Contains(notes, "workstation") {
		t.Errorf("skipping this machine must be stated, got notes %v", sweep.Notes)
	}

	// Closed ports are not reported one line each, but the scope is.
	if sweep.EndpointsScanned != len(RemotePorts) {
		t.Errorf("one online peer times the port set is %d endpoints, got %d",
			len(RemotePorts), sweep.EndpointsScanned)
	}
	for _, r := range sweep.Results {
		if r.Refused != nil {
			t.Errorf("a speculative scan does not report closed ports as results: %+v", r)
		}
	}
}

// The rig's three models live on consecutive ports in the 8080s. A port set
// that stops at 8080 finds nothing while 96 GB is serving -- which is exactly
// what happened.
func TestRemotePorts_CoverTheConsecutiveRigRange(t *testing.T) {
	have := map[int]bool{}
	for _, p := range RemotePorts {
		have[p.Number] = true
	}
	for _, port := range []int{8087, 8088, 8089, 8090} {
		if !have[port] {
			t.Errorf("RemotePorts must include %d; the models nobody could find were there", port)
		}
	}
	for _, port := range []int{11434, 1234, 8080, 8000} {
		if !have[port] {
			t.Errorf("RemotePorts must include the well-known port %d", port)
		}
	}
}

// tailscale missing from PATH is a refusal with a cause, not a crash and not an
// empty success.
func TestSweepTailscale_NoTailscale_IsRefusedWithAReason(t *testing.T) {
	sweep := SweepTailscale(context.Background(), SweepOptions{
		Tailscale: true,
		TailscaleStatus: func(context.Context) ([]byte, error) {
			return nil, errors.New("tailscale is not installed, or not on PATH")
		},
	})
	if sweep.Refused == nil {
		t.Fatal("want a refusal")
	}
	if !strings.Contains(sweep.Refused.Reason, "not installed") {
		t.Errorf("the reason must be actionable, got %q", sweep.Refused.Reason)
	}
	if len(sweep.Results) != 0 {
		t.Errorf("a refused sweep has no results, got %+v", sweep.Results)
	}
	if sweep.Results == nil {
		t.Error("Results must be [] not null; a consumer iterates it")
	}
}

func TestSweepTailscale_DaemonStopped_IsRefusedWithAReason(t *testing.T) {
	sweep := SweepTailscale(context.Background(), SweepOptions{
		Tailscale:       true,
		TailscaleStatus: statusFn(`{"BackendState":"Stopped","Peer":{}}`),
	})
	if sweep.Refused == nil || !strings.Contains(sweep.Refused.Reason, "Stopped") {
		t.Fatalf("want a refusal naming the backend state, got %+v", sweep.Refused)
	}
}

func TestSweepTailscale_GarbageStatus_IsRefusedWithAReason(t *testing.T) {
	sweep := SweepTailscale(context.Background(), SweepOptions{
		Tailscale:       true,
		TailscaleStatus: statusFn(`not json at all`),
	})
	if sweep.Refused == nil {
		t.Fatal("want a refusal")
	}
	if !strings.Contains(sweep.Refused.Reason, "not status JSON") {
		t.Errorf("got %q", sweep.Refused.Reason)
	}
}

// A phone reporting HostName "localhost" must not read as this machine.
func TestTailscalePeers_NamesAndOrder(t *testing.T) {
	peers, refused := TailscalePeers(context.Background(), statusFn(fxTailscaleStatus))
	if refused != nil {
		t.Fatalf("unexpected refusal: %q", refused.Reason)
	}
	if len(peers) != 4 {
		t.Fatalf("want self plus three peers, got %d: %+v", len(peers), peers)
	}
	if !peers[0].Self || peers[0].Name != "workstation" {
		t.Errorf("self sorts first, got %+v", peers[0])
	}
	byName := map[string]TailnetPeer{}
	for _, p := range peers {
		byName[p.Name] = p
	}
	if _, ok := byName["localhost"]; ok {
		t.Error(`a peer named "localhost" in a ledger reads as this machine; use the DNS name`)
	}
	phone, ok := byName["handset"]
	if !ok {
		t.Fatalf("want the phone named from its DNS name, got %+v", peers)
	}
	if phone.Online {
		t.Error("the phone is offline in the recorded status")
	}
	rig, ok := byName["rig-01"]
	if !ok || rig.Addr != "100.64.0.1" || !rig.Online {
		t.Fatalf("want the rig online at its IPv4 tailnet address, got %+v", rig)
	}
}

// --- local ------------------------------------------------------------------

func TestSweepLocal_ProvesWhatAnswersAndSkipsWhatDoesNot(t *testing.T) {
	fn := newFakeNet()
	fn.serve(t, loopbackAddr, 11434, &fakeEndpoint{modelsBody: fx8089Models, completionBody: fx8089Completion})

	sweep := SweepLocal(context.Background(), SweepOptions{Local: true, Prober: fn.prober()})

	if sweep.EndpointsScanned != len(LocalPorts) {
		t.Errorf("want %d endpoints scanned, got %d", len(LocalPorts), sweep.EndpointsScanned)
	}
	if len(sweep.Results) != 1 {
		t.Fatalf("one port answered; want 1 result, got %d: %+v", len(sweep.Results), sweep.Results)
	}
	if !sweep.Results[0].IsServing() {
		t.Errorf("got %+v", sweep.Results[0])
	}
	if sweep.Results[0].Source != SourceLocal {
		t.Errorf("want source local, got %q", sweep.Results[0].Source)
	}
}

// A port the user configured before is swept even though it is not one of the
// four defaults. That is how a rig on a non-standard port stops being invisible.
func TestSweepLocal_IncludesPreviouslyConfiguredPorts(t *testing.T) {
	fn := newFakeNet()
	fn.serve(t, loopbackAddr, 8087, &fakeEndpoint{modelsBody: fx8087Models, completionBody: fx8087Completion})

	sweep := SweepLocal(context.Background(), SweepOptions{
		Local:      true,
		ExtraPorts: []int{8087},
		Prober:     fn.prober(),
	})
	if len(sweep.Results) != 1 || !sweep.Results[0].IsServing() {
		t.Fatalf("the configured port must be swept, got %+v", sweep.Results)
	}
	if sweep.EndpointsScanned != len(LocalPorts)+1 {
		t.Errorf("want %d scanned, got %d", len(LocalPorts)+1, sweep.EndpointsScanned)
	}
}

// --- configured -------------------------------------------------------------

// The one sweep that keeps refusals: the user named this address, so they get
// an answer about it either way.
func TestSweepConfigured_ReportsRefusalsToo(t *testing.T) {
	fn := newFakeNet()
	fn.serve(t, "10.0.0.9", 8000, &fakeEndpoint{modelsBody: fx8089Models, completionBody: fx8089Completion})

	sweep := SweepConfigured(context.Background(), SweepOptions{
		Configured: []string{"http://10.0.0.9:8000", "http://10.0.0.9:9999"},
		Prober:     fn.prober(),
	})
	if len(sweep.Results) != 2 {
		t.Fatalf("both configured endpoints must be reported, got %+v", sweep.Results)
	}
	var refusals int
	for _, r := range sweep.Results {
		if r.Refused != nil {
			refusals++
			if r.Refused.Reason == "" {
				t.Error("a refusal without a reason helps nobody")
			}
		}
	}
	if refusals != 1 {
		t.Errorf("want the unreachable one reported as refused, got %d refusals", refusals)
	}
}

func TestSweepConfigured_DeduplicatesEquivalentEndpoints(t *testing.T) {
	fn := newFakeNet()
	fn.serve(t, "10.0.0.9", 8000, &fakeEndpoint{modelsBody: fx8089Models, completionBody: fx8089Completion})

	sweep := SweepConfigured(context.Background(), SweepOptions{
		Configured: []string{"http://10.0.0.9:8000", "http://10.0.0.9:8000/", "10.0.0.9:8000"},
		Prober:     fn.prober(),
	})
	if sweep.EndpointsScanned != 1 {
		t.Errorf("three spellings of one address is one endpoint, got %d", sweep.EndpointsScanned)
	}
}

// --- lan --------------------------------------------------------------------

// The LAN sweep is a scan and stays off until asked. Off is a refusal with a
// reason, not an empty result that reads as "nothing out there".
func TestSweepLAN_OffByDefault(t *testing.T) {
	sweep := SweepLAN(context.Background(), SweepOptions{})
	if sweep.Refused == nil {
		t.Fatal("the LAN sweep must be opt-in")
	}
	if !strings.Contains(sweep.Refused.Reason, "opt-in") {
		t.Errorf("the reason must say why, got %q", sweep.Refused.Reason)
	}
	if len(sweep.Results) != 0 {
		t.Error("a sweep that did not run has no results")
	}
}

func TestDiscover_OnlyRunsEnabledSources(t *testing.T) {
	fn := newFakeNet()
	sweeps := Discover(context.Background(), SweepOptions{Local: true, Prober: fn.prober()})
	if len(sweeps) != 1 || sweeps[0].Source != SourceLocal {
		t.Fatalf("only the enabled source may run, got %+v", sweeps)
	}
	for _, addr := range fn.dialed {
		if !strings.HasPrefix(addr, loopbackAddr+":") {
			t.Errorf("a local-only discovery must not leave this machine; dialled %s", addr)
		}
	}
}

func TestSweepLAN_EnabledScansPrivateSubnet(t *testing.T) {
	fn := newFakeNet()
	fn.serve(t, "192.168.7.3", 11434, &fakeEndpoint{modelsBody: fx8089Models, completionBody: fx8089Completion})

	_, ipnet, err := net.ParseCIDR("192.168.7.0/29")
	if err != nil {
		t.Fatal(err)
	}
	sweep := SweepLAN(context.Background(), SweepOptions{
		LAN:           true,
		Prober:        fn.prober(),
		LANInterfaces: func() ([]net.Addr, error) { return []net.Addr{ipnet}, nil },
	})
	if sweep.Refused != nil {
		t.Fatalf("unexpected refusal %q", sweep.Refused.Reason)
	}
	if len(sweep.Results) != 1 || !sweep.Results[0].IsServing() {
		t.Fatalf("want the one answering host, got %+v", sweep.Results)
	}
	// 6 usable hosts in a /29 times the narrowed port set.
	if sweep.EndpointsScanned != 6*lanPortsPerHostCap {
		t.Errorf("want %d endpoints scanned, got %d", 6*lanPortsPerHostCap, sweep.EndpointsScanned)
	}
}

// A subnet bigger than the cap is declined by name. Quietly scanning ten
// thousand strangers' machines is not a default anyone opted into.
func TestSweepLAN_DeclinesOversizedSubnet(t *testing.T) {
	_, ipnet, err := net.ParseCIDR("10.0.0.0/16")
	if err != nil {
		t.Fatal(err)
	}
	sweep := SweepLAN(context.Background(), SweepOptions{
		LAN:           true,
		LANMaxHosts:   16,
		LANInterfaces: func() ([]net.Addr, error) { return []net.Addr{ipnet}, nil },
	})
	if sweep.Refused == nil {
		t.Fatalf("nothing was scannable; want a refusal, got %+v", sweep)
	}
	notes := strings.Join(sweep.Notes, " | ")
	if !strings.Contains(notes, "declined") || !strings.Contains(notes, "10.0.0.0/16") {
		t.Errorf("the declined subnet must be named, got %v", sweep.Notes)
	}
}

// --- the flat view -----------------------------------------------------------

// A sweep that found nothing must still say what it did not do. An empty
// endpoint list with no skipped sources reads as "there is nothing out there",
// which is the exact lie this package exists to prevent.
func TestSweep_FlatView_NamesWhatWasNotProbed(t *testing.T) {
	fn := newFakeNet()
	results, skipped := Sweep(context.Background(), SweepOptions{
		Local:     true,
		Tailscale: true,
		Prober:    fn.prober(),
		TailscaleStatus: func(context.Context) ([]byte, error) {
			return nil, errors.New("tailscale is not installed, or not on PATH")
		},
	})
	if len(results) != 0 {
		t.Fatalf("nothing was serving, got %+v", results)
	}
	if results == nil || skipped == nil {
		t.Fatal("both slices must be non-nil; a caller ranges over them")
	}
	var sawTailscale bool
	for _, s := range skipped {
		if s.Source == SourceTailscale && strings.Contains(s.Reason, "not installed") {
			sawTailscale = true
		}
		if s.Reason == "" {
			t.Errorf("a skipped source without a reason helps nobody: %+v", s)
		}
	}
	if !sawTailscale {
		t.Fatalf("the tailnet was not swept and that must be said, got %+v", skipped)
	}
}

func TestSweep_FlatView_CarriesOfflinePeersAsSkipped(t *testing.T) {
	fn := newFakeNet()
	fn.serve(t, "100.64.0.1", 8089, &fakeEndpoint{modelsBody: fx8089Models, completionBody: fx8089Completion})

	results, skipped := Sweep(context.Background(), SweepOptions{
		Tailscale:       true,
		Prober:          fn.prober(),
		TailscaleStatus: statusFn(fxTailscaleStatus),
	})
	if len(results) != 1 || !results[0].IsServing() {
		t.Fatalf("want the one serving endpoint, got %+v", results)
	}
	joined := ""
	for _, s := range skipped {
		joined += s.Reason + " | "
	}
	if !strings.Contains(joined, "offline") {
		t.Errorf("peers skipped for being offline must be named, got %+v", skipped)
	}
}

func TestAnsweringModels_ExcludesTheAdvertisedButDead(t *testing.T) {
	res := probeFake(t, &fakeEndpoint{
		modelsBody: fx8090Models,
		completionFor: map[string]struct {
			status int
			body   string
		}{
			"local":           {http.StatusOK, fx8089Completion},
			"llama4-maverick": {http.StatusBadGateway, fx8090Completion502},
		},
	})
	models := res.AnsweringModels()
	if len(models) != 1 || models[0].ID != "local" || !models[0].Answered {
		t.Fatalf("only proven models may be counted, got %+v", models)
	}
}

func TestDefaultSweeper_IsTheSameAsSweep(t *testing.T) {
	fn := newFakeNet()
	opts := SweepOptions{Local: true, Prober: fn.prober()}
	a, _ := DefaultSweeper().Sweep(context.Background(), opts)
	b, _ := Sweep(context.Background(), opts)
	if len(a) != len(b) {
		t.Fatalf("the interface and the function must agree: %d vs %d", len(a), len(b))
	}
}
