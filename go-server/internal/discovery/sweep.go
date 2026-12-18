// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package discovery

import (
	"context"
	"fmt"
	"net"
	"sort"
	"sync"
	"time"

	"github.com/thornveil-ai/rigrun/internal/offline"
)

// Port is a port worth asking and what usually answers there. The label is a
// hint for a ledger line, never a claim -- what is actually served is decided
// by the round-trip.
type Port struct {
	Number int    `json:"number"`
	Serves string `json:"serves"`
}

// LocalPorts are the four stacks a person runs on their own machine.
//
// Exactly four, deliberately. A local sweep runs while someone waits, and the
// stacks that install with a one-line command all pick one of these.
var LocalPorts = []Port{
	{11434, "Ollama"},
	{1234, "LM Studio"},
	{8080, "llama.cpp"},
	{8000, "vLLM"},
}

// RemotePorts are the ports a rig uses, which is a wider set.
//
// The consecutive 8081-8091 range is the whole lesson of the failure this
// package exists for: someone serving several models runs several servers on
// adjacent ports, and the three models nobody could find were on 8087, 8088 and
// 8089. A four-port guess found nothing while 96 GB was serving.
var RemotePorts = func() []Port {
	ports := append([]Port{}, LocalPorts...)
	ports = append(ports,
		Port{5000, "text-generation-webui"},
		Port{4000, "LiteLLM"},
		Port{3000, "LocalAI"},
	)
	for p := 8081; p <= 8091; p++ {
		ports = append(ports, Port{p, "vLLM"})
	}
	return ports
}()

// SweepOptions controls a sweep. Every source is independently opt-in: nothing here
// probes anything the caller did not ask for.
type SweepOptions struct {
	// Local sweeps 127.0.0.1 on LocalPorts plus ExtraPorts.
	Local bool
	// Tailscale enumerates tailnet peers and sweeps each on RemotePorts. It
	// touches machines the user owns, which is a sentence the UI says before
	// this is set, not an assumption this code makes.
	Tailscale bool
	// LAN sweeps the local subnets. Default off. It is a scan.
	LAN bool
	// Configured are endpoints the user typed in or used before. Each one
	// always produces a result, refusals included -- a user who configured an
	// address is owed an answer about it.
	Configured []string
	// ExtraPorts are ports the user has configured before, added to the local
	// sweep.
	ExtraPorts []int

	// Prober performs the round-trips. Nil means a default Prober.
	Prober *Prober
	// MaxConcurrency bounds in-flight probes. Zero means defaultConcurrency.
	MaxConcurrency int
	// TailscaleStatus is injectable so a test replays a recorded status instead
	// of executing the CLI. Nil means run the real thing.
	TailscaleStatus func(context.Context) ([]byte, error)
	// LANInterfaces is injectable for tests. Nil means read the real ones.
	LANInterfaces func() ([]net.Addr, error)
	// LANMaxHosts caps how many addresses a LAN sweep will touch. Zero means
	// defaultLANMaxHosts. A subnet larger than this is declined and said so,
	// rather than quietly scanning ten thousand machines.
	LANMaxHosts int
}

const (
	defaultConcurrency   = 32
	defaultLANMaxHosts   = 256
	lanPortsPerHostCap   = 4
	lanDialTimeout       = 400 * time.Millisecond
	loopbackAddr         = "127.0.0.1"
	lanNoInterfacesNote  = "no private IPv4 subnet found on any interface"
	airGappedSweepReason = "Air-gapped is on; RigRun does not probe other machines"
)

func (o SweepOptions) prober() *Prober {
	if o.Prober != nil {
		return o.Prober
	}
	return &Prober{}
}

func (o SweepOptions) concurrency() int {
	if o.MaxConcurrency > 0 {
		return o.MaxConcurrency
	}
	return defaultConcurrency
}

// Discover runs every source the caller enabled, in the order a local-first
// product should present them: this machine, then the user's own machines on
// their tailnet, then a LAN scan if they asked for one. Configured endpoints
// come first of all, because the user named those.
//
// Sources the caller did not enable are absent from the result. There is no
// "swept nothing, found nothing" line for a source nobody asked for.
func Discover(ctx context.Context, opts SweepOptions) []SweepResult {
	var out []SweepResult
	if len(opts.Configured) > 0 {
		out = append(out, SweepConfigured(ctx, opts))
	}
	if opts.Local {
		out = append(out, SweepLocal(ctx, opts))
	}
	if opts.Tailscale {
		out = append(out, SweepTailscale(ctx, opts))
	}
	if opts.LAN {
		out = append(out, SweepLAN(ctx, opts))
	}
	return out
}

// target is one host:port to probe, with the peer name to attribute it to.
type target struct {
	host string
	port int
	peer *string
}

func (t target) endpoint() string {
	return "http://" + net.JoinHostPort(t.host, fmt.Sprint(t.port))
}

// SweepConfigured probes exactly what the user configured, and reports every
// one of them including the refusals.
//
// This is the one sweep that keeps refusals. A speculative port scan reporting
// a hundred "connection refused" lines is noise; a configured endpoint that is
// refusing connections is the answer to "why isn't it working".
func SweepConfigured(ctx context.Context, opts SweepOptions) SweepResult {
	res := newSweep(SourceConfigured)
	targets := make([]string, 0, len(opts.Configured))
	seen := map[string]bool{}
	airGapped := offline.IsOfflineMode()
	skippedRemote := 0
	for _, ep := range opts.Configured {
		base, hostPort, err := normalizeEndpoint(ep)
		key := base
		if err != nil {
			key = ep
		}
		if seen[key] {
			continue
		}
		seen[key] = true
		if airGapped && (err == nil && !offline.IsLocalhost(hostPort)) {
			skippedRemote++
			continue
		}
		targets = append(targets, ep)
	}
	if skippedRemote > 0 {
		res.Notes = append(res.Notes, fmt.Sprintf("skipped %d saved host(s): %s", skippedRemote, airGappedSweepReason))
		if len(targets) == 0 {
			res.Refused = &Reason{Reason: airGappedSweepReason}
		}
	}
	res.EndpointsScanned = len(targets)

	results := runParallel(ctx, opts, len(targets), func(i int) ProbeResult {
		return opts.prober().Probe(ctx, targets[i], SourceConfigured, nil)
	})
	res.Results = results
	finishSweep(&res)
	return res
}

// SweepLocal asks this machine what it is serving.
func SweepLocal(ctx context.Context, opts SweepOptions) SweepResult {
	res := newSweep(SourceLocal)

	ports := append([]Port{}, LocalPorts...)
	known := map[int]bool{}
	for _, p := range ports {
		known[p.Number] = true
	}
	for _, extra := range opts.ExtraPorts {
		if extra > 0 && extra < 65536 && !known[extra] {
			known[extra] = true
			ports = append(ports, Port{extra, "previously configured"})
		}
	}

	targets := make([]target, 0, len(ports))
	for _, p := range ports {
		targets = append(targets, target{host: loopbackAddr, port: p.Number})
	}
	res.EndpointsScanned = len(targets)
	res.Results = scanTargets(ctx, opts, targets, SourceLocal)
	finishSweep(&res)
	return res
}

// SweepTailscale enumerates the tailnet and probes every online peer.
//
// A peer the daemon reports offline is not dialled: sixty ports on a sleeping
// laptop is a minute spent proving what the daemon already said. Those peers
// are named in Notes so the omission is visible rather than silent.
//
// This machine is skipped even though it is a peer -- it belongs to the local
// sweep, and reporting the same endpoint twice under two sources is how a
// ledger starts lying about how much hardware someone has.
func SweepTailscale(ctx context.Context, opts SweepOptions) SweepResult {
	res := newSweep(SourceTailscale)
	if offline.IsOfflineMode() {
		res.Refused = &Reason{Reason: airGappedSweepReason}
		finishSweep(&res)
		return res
	}

	peers, refused := TailscalePeers(ctx, opts.TailscaleStatus)
	if refused != nil {
		res.Refused = refused
		finishSweep(&res)
		return res
	}

	var targets []target
	var offline []string
	for i := range peers {
		peer := peers[i]
		if peer.Self {
			res.Notes = append(res.Notes, fmt.Sprintf("%s is this machine; swept as local", peer.Name))
			continue
		}
		if !peer.Online {
			offline = append(offline, peer.Name)
			continue
		}
		name := peer.Name
		for _, p := range RemotePorts {
			targets = append(targets, target{host: peer.Addr, port: p.Number, peer: &name})
		}
	}
	if len(offline) > 0 {
		sort.Strings(offline)
		res.Notes = append(res.Notes, fmt.Sprintf("not probed, reported offline by tailscale: %v", offline))
	}
	if len(targets) == 0 && res.Refused == nil {
		res.Refused = &Reason{Reason: "no online tailnet peer to probe"}
	}

	res.EndpointsScanned = len(targets)
	res.Results = scanTargets(ctx, opts, targets, SourceTailscale)
	finishSweep(&res)
	return res
}

// SweepLAN scans the local subnets. It is off unless SweepOptions.LAN is set.
//
// This is a port scan of a network the user may not own alone -- an office, a
// dorm, a coffee shop. It is opt-in, it is capped, and it says how many
// addresses it touched. A subnet bigger than the cap is declined by name rather
// than silently truncated.
func SweepLAN(ctx context.Context, opts SweepOptions) SweepResult {
	res := newSweep(SourceLAN)
	if offline.IsOfflineMode() {
		res.Refused = &Reason{Reason: airGappedSweepReason}
		finishSweep(&res)
		return res
	}
	if !opts.LAN {
		res.Refused = &Reason{Reason: "LAN sweep not enabled; it is a subnet scan and is opt-in"}
		finishSweep(&res)
		return res
	}

	addrsFn := opts.LANInterfaces
	if addrsFn == nil {
		addrsFn = net.InterfaceAddrs
	}
	addrs, err := addrsFn()
	if err != nil {
		res.Refused = &Reason{Reason: "network interfaces could not be listed: " + err.Error()}
		finishSweep(&res)
		return res
	}

	maxHosts := opts.LANMaxHosts
	if maxHosts <= 0 {
		maxHosts = defaultLANMaxHosts
	}

	hosts, notes := lanHosts(addrs, maxHosts)
	res.Notes = append(res.Notes, notes...)
	if len(hosts) == 0 {
		res.Refused = &Reason{Reason: lanNoInterfacesNote}
		finishSweep(&res)
		return res
	}

	// A LAN sweep multiplies hosts by ports, so it uses a narrower port set
	// than a tailnet peer: a rig on your tailnet is worth eighteen probes, two
	// hundred strangers' printers are not.
	ports := RemotePorts
	if len(ports) > lanPortsPerHostCap {
		ports = ports[:lanPortsPerHostCap]
	}

	targets := make([]target, 0, len(hosts)*len(ports))
	for _, h := range hosts {
		host := h
		for _, p := range ports {
			targets = append(targets, target{host: host, port: p.Number})
		}
	}
	res.EndpointsScanned = len(targets)

	// A short dial timeout: on a LAN an unreachable address is unreachable now,
	// and 254 addresses at three seconds each is a sweep nobody waits for.
	lanOpts := opts
	base := opts.prober()
	lanOpts.Prober = &Prober{
		Client:      base.Client,
		DialContext: base.DialContext,
		now:         base.now,
	}
	if lanOpts.Prober.DialContext == nil {
		lanOpts.Prober.DialContext = (&net.Dialer{Timeout: lanDialTimeout}).DialContext
	}
	res.Results = scanTargets(ctx, lanOpts, targets, SourceLAN)
	finishSweep(&res)
	return res
}

// lanHosts expands every private IPv4 /24 the machine sits on into addresses.
func lanHosts(addrs []net.Addr, maxHosts int) (hosts []string, notes []string) {
	seen := map[string]bool{}
	for _, a := range addrs {
		ipnet, ok := a.(*net.IPNet)
		if !ok {
			continue
		}
		ip4 := ipnet.IP.To4()
		if ip4 == nil || !ip4.IsPrivate() || ip4.IsLoopback() {
			continue
		}
		ones, bits := ipnet.Mask.Size()
		if bits != 32 {
			continue
		}
		size := int64(1) << uint(32-ones)
		if size-2 > int64(maxHosts) {
			notes = append(notes, fmt.Sprintf(
				"declined %s: %d addresses is more than the %d-address cap",
				ipnet.String(), size-2, maxHosts))
			continue
		}
		base := ip4.Mask(ipnet.Mask)
		for i := 1; int64(i) < size-1; i++ {
			h := make(net.IP, 4)
			copy(h, base)
			h[3] += byte(i & 0xff)
			h[2] += byte((i >> 8) & 0xff)
			s := h.String()
			if seen[s] {
				continue
			}
			seen[s] = true
			hosts = append(hosts, s)
		}
	}
	sort.Strings(hosts)
	return hosts, notes
}

// scanTargets probes speculative addresses and keeps what answered.
//
// Refusals are dropped here and only here. A scan of eighteen ports across six
// peers produces a hundred closed ports; a ledger listing every one of them
// buries the three that matter. SweepResult.EndpointsScanned records the scope
// so the omission is stated, and SweepConfigured -- where the user named the
// address -- does not use this path and keeps its refusals.
func scanTargets(ctx context.Context, opts SweepOptions, targets []target, source Source) []ProbeResult {
	all := runParallel(ctx, opts, len(targets), func(i int) ProbeResult {
		t := targets[i]
		return opts.prober().Probe(ctx, t.endpoint(), source, t.peer)
	})
	kept := make([]ProbeResult, 0, len(all))
	for _, r := range all {
		if r.Refused != nil {
			continue
		}
		kept = append(kept, r)
	}
	return kept
}

// runParallel probes n targets with bounded concurrency and returns the results
// in input order, so a ledger is stable between runs.
func runParallel(ctx context.Context, opts SweepOptions, n int, probe func(i int) ProbeResult) []ProbeResult {
	out := make([]ProbeResult, n)
	if n == 0 {
		return []ProbeResult{}
	}
	sem := make(chan struct{}, opts.concurrency())
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		if ctx.Err() != nil {
			break
		}
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			out[i] = probe(i)
		}(i)
	}
	wg.Wait()

	// A cancelled context leaves zero-value entries. They are dropped rather
	// than reported as endpoints with no result: a probe that never ran is not
	// evidence of anything.
	kept := make([]ProbeResult, 0, n)
	for _, r := range out {
		if r.Endpoint == "" {
			continue
		}
		kept = append(kept, r)
	}
	return kept
}

func newSweep(source Source) SweepResult {
	return SweepResult{
		Source:    source,
		StartedAt: time.Now().UTC(),
		Results:   []ProbeResult{},
		Notes:     []string{},
	}
}

func finishSweep(res *SweepResult) {
	res.DurationMS = time.Since(res.StartedAt).Milliseconds()
	if res.DurationMS < 0 {
		res.DurationMS = 0
	}
	res.StartedAt = res.StartedAt.Truncate(time.Second)
	if res.Results == nil {
		res.Results = []ProbeResult{}
	}
	if res.Notes == nil {
		res.Notes = []string{}
	}
	// Left in the order the targets were built: peers sorted by name, ports in
	// catalogue order. That is already deterministic, and it groups a rig's
	// consecutive ports together the way the ledger reads them.
}
