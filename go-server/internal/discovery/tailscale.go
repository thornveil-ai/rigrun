// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package discovery

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os/exec"
	"runtime"
	"sort"
	"strings"
	"time"
)

// The tailnet sweep is the missing capability.
//
// A user with a rig on their tailnet has no path today: RigRun scans localhost,
// finds a 3.3 GB model, and steers them to it while a 96 GB card serves three
// models four milliseconds away. That machine is theirs -- their hardware,
// their weights, their network. Reaching it is local-first, not cloud.
//
// It is also a sweep of other people's machines, which is why it is opt-in and
// says what it will do before doing it.

// tailscaleStatusTimeout bounds the CLI call. `tailscale status` talks to a
// local daemon; if it has not answered in this long the daemon is wedged.
const tailscaleStatusTimeout = 10 * time.Second

// TailnetPeer is one machine on the tailnet, reduced to what a sweep needs.
type TailnetPeer struct {
	// Name is the hostname a person would recognise.
	Name string `json:"name"`
	// Addr is the tailnet IPv4 address.
	Addr string `json:"addr"`
	// Online is what the daemon reports. An offline peer is not probed; a
	// sweep that dials sixty ports on a sleeping laptop wastes a minute to
	// learn what the daemon already said.
	Online bool `json:"online"`
	// Self marks this machine. It is swept as "local", not as a tailnet peer,
	// so that a result is not reported twice under two sources.
	Self bool `json:"self"`
}

type tsPeerJSON struct {
	HostName     string   `json:"HostName"`
	DNSName      string   `json:"DNSName"`
	TailscaleIPs []string `json:"TailscaleIPs"`
	Online       bool     `json:"Online"`
	OS           string   `json:"OS"`
}

type tsStatusJSON struct {
	BackendState string                 `json:"BackendState"`
	Self         *tsPeerJSON            `json:"Self"`
	Peer         map[string]*tsPeerJSON `json:"Peer"`
}

// TailscalePeers runs `tailscale status --json` and reduces it to peers.
//
// statusFn is injectable so tests replay a recorded status instead of executing
// anything. Nil means run the real CLI.
//
// Returns a *Reason, not an error, when the tailnet cannot be enumerated: this
// is a refusal with a cause the user can act on ("tailscale is not installed"),
// and it is reported rather than swallowed. It is never a crash and never an
// empty success.
func TailscalePeers(ctx context.Context, statusFn func(context.Context) ([]byte, error)) ([]TailnetPeer, *Reason) {
	if statusFn == nil {
		statusFn = runTailscaleStatus
	}
	raw, err := statusFn(ctx)
	if err != nil {
		return nil, &Reason{Reason: err.Error()}
	}

	var st tsStatusJSON
	if jsonErr := json.Unmarshal(raw, &st); jsonErr != nil {
		return nil, &Reason{Reason: "tailscale status --json returned something that is not status JSON: " + snippet(raw)}
	}
	if st.BackendState != "" && st.BackendState != "Running" {
		return nil, &Reason{Reason: fmt.Sprintf("tailscale is installed but not running (backend state: %s)", st.BackendState)}
	}

	var peers []TailnetPeer
	if st.Self != nil {
		if p, ok := reducePeer(st.Self); ok {
			p.Self = true
			peers = append(peers, p)
		}
	}
	for _, raw := range st.Peer {
		if p, ok := reducePeer(raw); ok {
			peers = append(peers, p)
		}
	}
	if len(peers) == 0 {
		return nil, &Reason{Reason: "tailscale is running but reports no peers with a tailnet address"}
	}

	// Deterministic order so a ledger does not reshuffle between runs.
	sort.Slice(peers, func(i, j int) bool {
		if peers[i].Self != peers[j].Self {
			return peers[i].Self
		}
		if peers[i].Name != peers[j].Name {
			return peers[i].Name < peers[j].Name
		}
		return peers[i].Addr < peers[j].Addr
	})
	return peers, nil
}

func reducePeer(p *tsPeerJSON) (TailnetPeer, bool) {
	addr := ""
	for _, ip := range p.TailscaleIPs {
		if parsed := net.ParseIP(strings.TrimSpace(ip)); parsed != nil && parsed.To4() != nil {
			addr = parsed.String()
			break
		}
	}
	if addr == "" {
		return TailnetPeer{}, false
	}
	return TailnetPeer{Name: peerName(p), Addr: addr, Online: p.Online}, true
}

// peerName prefers HostName, except when HostName is the useless default.
//
// A phone on the tailnet reports HostName "localhost", which in a ledger line
// reads as this machine and is actively misleading. The DNS name always carries
// the real one.
func peerName(p *tsPeerJSON) string {
	host := strings.TrimSpace(p.HostName)
	if host != "" && !strings.EqualFold(host, "localhost") {
		return host
	}
	dns := strings.TrimSuffix(strings.TrimSpace(p.DNSName), ".")
	if dns == "" {
		return host
	}
	if i := strings.Index(dns, "."); i > 0 {
		return dns[:i]
	}
	return dns
}

// runTailscaleStatus shells out to the CLI.
//
// LookPath first, then the standard install locations, because the Windows and
// macOS installers both put the binary somewhere that is not on a shell PATH by
// default and "tailscale is not installed" is a wrong answer that sends a user
// to reinstall something they already have. Each candidate is still proven by
// executing it -- an existing file that does not run is not a discovery.
func runTailscaleStatus(ctx context.Context) ([]byte, error) {
	bin, err := tailscaleBinary()
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, tailscaleStatusTimeout)
	defer cancel()

	out, err := exec.CommandContext(ctx, bin, "status", "--json").Output()
	if err != nil {
		if ctx.Err() == context.DeadlineExceeded {
			return nil, fmt.Errorf("tailscale status did not answer within %s", tailscaleStatusTimeout)
		}
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			msg := collapseSpace(string(exitErr.Stderr))
			if msg == "" {
				msg = fmt.Sprintf("exit status %d", exitErr.ExitCode())
			}
			return nil, fmt.Errorf("tailscale status failed: %s", truncate(msg, reasonSnippetMax))
		}
		return nil, fmt.Errorf("tailscale status could not be run: %v", err)
	}
	return out, nil
}

func tailscaleBinary() (string, error) {
	if p, err := exec.LookPath("tailscale"); err == nil {
		return p, nil
	}
	for _, candidate := range tailscaleInstallPaths() {
		if p, err := exec.LookPath(candidate); err == nil {
			return p, nil
		}
	}
	return "", errors.New("tailscale is not installed, or not on PATH")
}

func tailscaleInstallPaths() []string {
	switch runtime.GOOS {
	case "windows":
		return []string{
			`C:\Program Files\Tailscale\tailscale.exe`,
			`C:\Program Files (x86)\Tailscale\tailscale.exe`,
		}
	case "darwin":
		return []string{
			"/Applications/Tailscale.app/Contents/MacOS/Tailscale",
			"/usr/local/bin/tailscale",
			"/opt/homebrew/bin/tailscale",
		}
	default:
		return []string{"/usr/bin/tailscale", "/usr/local/bin/tailscale"}
	}
}
