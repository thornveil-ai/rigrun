# How to Verify Air-Gapped Mode Yourself

RigRun's **Air-gapped mode** (`Settings → Routing → Air-gapped Mode`, or the shield button in the bottom-left sidebar) forces all requests onto local models, stops cloud health probes and auto-update checks, disables Research and Web search, and withholds network and host-executing tools from the agent loop.

Do not take our word for that claim. Below are step-by-step instructions to verify it on your own machine using free built-in or open-source packet-capture tools on **Windows**, **macOS**, and **Linux**, followed by a real Windows capture run and an honest list of what Air-gapped mode does **not** cover.

---

## Step 1: Turn Air-gapped mode on

1. Open RigRun (on macOS, start `./rigrun-server` and configure `"paranoid_mode": true` via `PUT /api/v1/routing/config`, or start with `RIGRUN_OFFLINE=1`).
2. Click **Settings** (gear icon in the bottom-left sidebar) → **Routing**.
3. Switch **Air-gapped Mode** on and wait for the confirmation line:
   `Active -- all cloud tiers are disabled. Only local inference is used.`
4. Close Settings (`Esc`).

---

## Step 2: Start a capture with a free tool

Start your packet or socket capture **after** Air-gapped mode is switched on so you measure the protected state cleanly.

### Windows 10 / 11

You can use either **Windows Packet Monitor (`pktmon`)** + **PowerShell `Get-NetTCPConnection`** (built into Windows 10/11, no download needed) or **[Wireshark](https://www.wireshark.org/)** (free, GPL-2.0, GUI).

- **Built-in `pktmon` + PowerShell (Administrator PowerShell):**
  ```powershell
  # 1. Start kernel packet capture across all adapters
  pktmon start --capture --pkt-size 128 --file-name .\rigrun-airgap.etl

  # 2. In a second PowerShell window, log every TCP/UDP socket owned by RigRun or rigrun-server every 200 ms
  while ($true) {
    $p = Get-Process -Name 'RigRun','rigrun-server' -ErrorAction SilentlyContinue
    if ($p) {
      Get-NetTCPConnection -OwningProcess $p.Id -ErrorAction SilentlyContinue |
        Select-Object OwningProcess, LocalAddress, LocalPort, RemoteAddress, RemotePort, State |
        Export-Csv -Append -NoTypeInformation .\rigrun-sockets.csv
    }
    Start-Sleep -Milliseconds 200
  }
  ```
- **Wireshark (GUI alternative):** Select your active Ethernet/Wi-Fi interface, start capture, and apply the display filter `!(ip.addr == 127.0.0.1) && !(ipv6.addr == ::1)`.

### macOS

RigRun ships the Go backend server (`rigrun-server`) on macOS. Use built-in **`tcpdump`** and **`lsof`** (or **Wireshark**):

```bash
# Capture any non-loopback IPv4/IPv6 packet on the primary interface (e.g. en0):
sudo tcpdump -n -i en0 'not host 127.0.0.1 and not host ::1' -w rigrun-airgap.pcap

# In a second terminal, watch open sockets owned by rigrun-server once per second:
while true; do lsof -n -P -i -a -c rigrun-server; sleep 1; done
```

### Linux

Use built-in **`tcpdump`** and **`ss`** (or **Wireshark**):

```bash
# Capture non-loopback packets across all interfaces:
sudo tcpdump -n -i any 'not host 127.0.0.1 and not net 127.0.0.0/8 and not host ::1' -w rigrun-airgap.pcap

# In a second terminal, poll every TCP/UDP socket owned by RigRun or rigrun-server:
watch -n 0.5 'ss -tupna | grep -E "rigrun|RigRun"'
```

---

## Step 3: Exercise Chat, Tools, and Research

With the capture running, try each surface in order:

1. **Chat:** Send a normal prompt, e.g. `In one short sentence, what is 17 * 23?` Confirm a local reply streams back (`391`).
2. **Research:** Click the **`+`** button in the composer. Confirm **Research** and **Web search** are both disabled and labelled `Blocked — air-gapped mode`. (On macOS or via `curl`, send an authenticated `POST /v1/research` request directly to `127.0.0.1:<port>` and confirm the server refuses it.)
3. **Tools:** In the **`+`** menu, turn **Tools** on and send:
   `Fetch https://example.com and print the HTTP status code.`
   Confirm no network fetch occurs and the chat displays the fixed notice row:
   `This computer is offline by choice (Air-gapped mode). Network tools were not offered.`

---

## Step 4: Stop and read the capture

- **Windows (`pktmon` + PowerShell):**
  ```powershell
  # Stop Ctrl+C in the PowerShell socket sampler, then stop pktmon:
  pktmon stop
  pktmon etl2txt .\rigrun-airgap.etl --out .\rigrun-airgap.txt --brief

  # Check whether any RigRun or rigrun-server socket touched a non-loopback address:
  Import-Csv .\rigrun-sockets.csv | Where-Object {
    $_.RemoteAddress -notin @('127.0.0.1','0.0.0.0','::','::1') -or
    $_.LocalAddress  -notin @('127.0.0.1','0.0.0.0','::','::1')
  }

  # Check pktmon IP lines referencing your RigRun backend port or Ollama (11434):
  Select-String -Path .\rigrun-airgap.txt -Pattern "ip:.*\.(8787|11434)\b"
  ```
  Both checks should show **only `127.0.0.1` / `::1` loopback endpoints** and **zero** external IPs.
- **macOS / Linux (`tcpdump` / `lsof` / `ss`):**
  Stop `tcpdump` (`Ctrl+C`) and inspect `lsof` / `ss`: `rigrun-server` should hold sockets only on `127.0.0.1` (to the UI and local Ollama on `127.0.0.1:11434`). Note that `tcpdump -i en0` / `-i any` captures *other* apps running on your OS (browser tabs, OS time sync), which is why pairing `tcpdump` with per-process `lsof` / `ss` / `Get-NetTCPConnection -OwningProcess` isolates RigRun's own sockets unambiguously.

---

## Step 5: Read the audit log

RigRun writes two local records you can inspect directly on disk:

1. **Tamper-evident security audit log (`~/.rigrun/audit.log` and `~/.rigrun/audit_chain.json`):**
   - Windows: `%USERPROFILE%\.rigrun\audit.log`
   - macOS / Linux: `~/.rigrun/audit.log`
   Every security lifecycle record ends with `CHAIN=<64-hex-sha256>` linking into `audit_chain.json` (`"hash_scheme": "line-hmac-v1"`), where each entry's `previous_hash` equals the preceding entry's `chain_hash`.
   - On a **standalone server** install (where `~/.rigrun/.audit_hmac_key` is stored on disk), verify cryptographic integrity from `go-server/` with:
     ```bash
     ./rigrun audit verify-integrity
     ```
   - On a **desktop app** install, Electron stores the audit HMAC key inside the OS keychain / Windows DPAPI (`secure-preferences.json`) rather than writing `~/.rigrun/.audit_hmac_key` in plaintext on disk; you can inspect `audit.log` and `audit_chain.json` directly to confirm unbroken `previous_hash → chain_hash` linkage.
2. **Operational & routing log (`%APPDATA%\RigRun\logs\main.log` on Windows, `~/.config/RigRun/logs/main.log` on Linux):**
   Search for `SC-7`, `AUDIT`, and `AGENTIC_TOOLS` to verify that Air-gapped mode blocked external fetches, forced `tier=Local`, and withheld `WebSearch`, `WebFetch`, `Bash`, and `CodeInterpreter` from the model's tool list.

---

## Real Windows 11 capture result (measured 18 Nov 2026)

Run against packaged `RigRun.exe` (`win-unpacked`, backend port `63722`, local Ollama `127.0.0.1:11434` serving `gemma3:4b` and `qwen2.5:7b`) on Windows 11 x64 across all three steps (Chat `17 * 23`, Research menu check, and Tools `Fetch https://example.com`).

### 1. Per-process TCP/UDP socket table (`306` samples at 200 ms intervals)

```text
Total socket samples: 306
Non-loopback socket samples: 0

Count Name
----- ----
   76 RigRun, TCP, Bound, 0.0.0.0, 0.0.0.0
   96 RigRun, TCP, Established, 127.0.0.1, 127.0.0.1
   20 RigRun, TCP, Listen, 127.0.0.1, 0.0.0.0
   88 rigrun-server, TCP, Established, 127.0.0.1, 127.0.0.1
   10 rigrun-server, TCP, Listen, 127.0.0.1, 0.0.0.0
   10 rigrun-server, TCP, FinWait2, 127.0.0.1, 127.0.0.1
    6 rigrun-server, TCP, Bound, 0.0.0.0, 0.0.0.0
```

### 2. `pktmon` packet capture (`rigrun-airgap.etl` → `rigrun-airgap.txt`, ports `63722` & `11434`)

```text
pktmon IP lines with port .63722 or .11434: 20 (all 20 loopback 127.0.0.1 -> 127.0.0.1)
Drop: ip: 127.0.0.1.59015 > 127.0.0.1.11434: tcp 0
Drop: ip: 127.0.0.1.58928 > 127.0.0.1.63722: tcp 0
Drop: ip: 127.0.0.1.60354 > 127.0.0.1.63722: tcp 0
Drop: ip: 127.0.0.1.60355 > 127.0.0.1.63722: tcp 0
Drop: ip: 127.0.0.1.53710 > 127.0.0.1.11434: tcp 0
```

### 3. UI & tool outcomes observed during the capture

- **Chat (`In one short sentence, what is 17 * 23?`):** Answered locally (`391`).
- **Research (`+` menu):** `aria-disabled="true"`, labelled `Research — Blocked — air-gapped mode`.
- **Tools (`Fetch https://example.com and print the HTTP status code.`):** Zero outbound connections; UI rendered the fixed notice `This computer is offline by choice (Air-gapped mode). Network tools were not offered.`

### 4. Audit trail (`~/.rigrun/audit.log`, `audit_chain.json`, and `logs/main.log`)

`~/.rigrun/audit.log`:
```text
2026-11-18 17:00:30 | SERVER_STARTUP |  | -system- |  |  |  |  | SUCCESS | {"port":"63722","port_source":"flag"} | CHAIN=0642cb8a21132ef24c0585914e2e77d4954e7c9424a9e6ba4f33d25b9676f289
2026-11-18 17:00:32 | AUTH_ATTEMPT | hash:<SAMPLE_HASH> | - |  |  |  |  | SUCCESS | {"success":"true"} | CHAIN=71b168e0aaa949a6f75efb766de9ba9aaef141b764ad7fb63a9256874682e56b
2026-11-18 17:00:32 | SESSION_START | sess_4645b569b76ff435e8081571e5b26164 | - |  |  |  |  | SUCCESS | {"details":"timeout=30m0s","source":"session_manager"} | CHAIN=de47c8e535f4a5c4a98846b1f2aefd0ab4faad79fdd4f58e087f631d4a2a5813
2026-11-18 17:00:38 | ENCRYPTION_INIT |  | - |  |  |  |  | SUCCESS | {"algorithm":"AES-256-GCM","key_derivation":"PBKDF2-SHA-256"} | CHAIN=b82d28827510f83a13186fab73f8702b235a5639da9e235b6b45352beec9cd5e
2026-11-18 17:00:57 | SERVER_SHUTDOWN |  | -system- |  |  |  |  | SUCCESS | {"reason":"parent_closed_stdin"} | CHAIN=3ef268e06086b9bf2f5aacd4c3e30c19e6ae71213dcc6fa97fbc60c80293016a
```

`%APPDATA%\RigRun\logs\main.log` Air-gapped enforcement lines:
```text
SC-7 | air_gapped_mode=true | cloud routing, web search and every external fetch BLOCKED
[AUDIT] paranoid_mode_toggle | user=acb8cff1-1c1e-43b1-9a6b-7ff650a81c4c paranoid=true
ROUTE_V2 | tier=Local model=Ollama Local ... reason="Paranoid mode blocks all cloud routing" constraints=[paranoid mode enabled]
AGENTIC_TOOLS | count=7 tools=[Read Edit Grep BuildStatus BuildReadFile Write Glob] model=qwen2.5:7b
```

---

## What Air-gapped mode does NOT cover

Air-gapped mode is an application-level policy inside RigRun and its bundled Go server, not an operating-system firewall or physical air gap. Be aware of its exact boundaries:

1. **Before you turn it on:** First-run setup can download Ollama and local models if they are not already installed, and packaged desktop builds check GitHub Releases for updates when Air-gapped mode is **off** (unless automatic update checks are turned off in `Settings → Backend` or via `RIGRUN_UPDATER_DISABLED=1`). Switch Air-gapped mode **on** (or disconnect the machine's network) before working with sensitive material.
2. **Your model engine's own configuration:** RigRun talks to Ollama / llama.cpp / vLLM on `127.0.0.1` by default. If you manually configured `RIGRUN_BACKEND_URL` (or `Settings → Backend`) to point at a LAN or tailnet server, or if you run `ollama pull` yourself in a terminal, Ollama itself is a separate program outside RigRun's process.
3. **External links you click:** If a document or model reply contains an `https://` URL and you click it, your operating system opens that URL in your default web browser outside RigRun.
4. **Operating-system and third-party background traffic:** Windows SmartScreen (when first launching an unsigned installer), Docker Desktop's own telemetry/updater, GPU drivers, and your OS continue to use the network unless you disable Wi-Fi / Ethernet or apply OS firewall rules.
5. **Transport-level process-wide socket interception (`SC-7`):** RigRun enforces Air-gapped mode at each subsystem gate (router, tool filter, `--network none` container policy, offline URL validator, updater, model downloader, and discovery sweep) rather than via a single kernel or Go `http.DefaultTransport` hook; see [ARCHITECTURE.md](../ARCHITECTURE.md) for the outbound census test (`TestEgressCensus_WhichClientsReachTheEnforcementPoint`) that checks those paths.
