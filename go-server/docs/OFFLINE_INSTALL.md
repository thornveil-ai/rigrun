# RigRun Offline (Air-Gapped) Installation Guide

## Overview

This document provides step-by-step procedures for deploying RigRun on SIPR,
air-gapped, or standalone workstations that have no internet connectivity. All
software, models, and configuration files must be staged on a connected (NIPR)
machine, transferred via approved removable media, and installed manually on the
target system.

**Applicable NIST 800-53 controls:** MP-5 (Media Transport), MP-7 (Media Use),
SC-7 (Boundary Protection), SI-7 (Software Integrity), CM-3 (Configuration
Change Control).

---

## Prerequisites

| Item | Requirement |
|------|-------------|
| USB drive | 16 GB minimum, hardware-encrypted per MP-5 |
| Staging machine | Internet-connected (NIPR), Go 1.24+ installed |
| Target workstation | Air-gapped (SIPR or standalone), admin access for initial setup |
| Approved transfer form | DA-4604 or organization-equivalent media transfer authorization |
| Classification | Know the target classification level: `UNCLASSIFIED`, `CUI`, or `SECRET` |

---

## Phase 1: Prepare Offline Bundle (on staging machine)

### 1.1 Download or Build RigRun Binary

**Option A -- Pre-built release binary:**

Download the appropriate binary from the GitHub releases page for the target OS
and architecture:

```
https://github.com/thornveil-ai/rigrun/releases/latest
```

Relevant archives:

| Target OS | Architecture | File |
|-----------|-------------|------|
| Linux x86_64 | amd64 | `rigrun_Linux_x86_64.tar.gz` |
| Linux ARM64 | arm64 | `rigrun_Linux_arm64.tar.gz` |
| Windows x86_64 | amd64 | `rigrun_Windows_x86_64.zip` |
| macOS Apple Silicon | arm64 | `rigrun_Darwin_arm64.tar.gz` |

**Option B -- Build from source:**

```bash
# `cd rigrun-tui` until 2026-08-24: the clone above produces a directory named
# `rigrun`, and the Go module lives in its `go-server/` sub-directory. Copying
# this block verbatim failed on line two.
git clone https://github.com/thornveil-ai/rigrun.git
cd rigrun/go-server

# Standard build
go build -ldflags '-X main.Version=v1.0.0' -o rigrun .

# FIPS build (Linux only -- required for CUI/SECRET)
# See docs/FIPS_VALIDATION.md for details
./scripts/build_fips.sh rigrun-fips
```

**Option C -- Cross-compile all targets:**

```bash
make build-all
# Binaries appear in dist/
```

The Makefile target `build-all` cross-compiles for: `linux/amd64`,
`linux/arm64`, `darwin/amd64`, `darwin/arm64`, `windows/amd64`, `windows/arm64`.

### 1.2 Download Ollama Installer

RigRun requires Ollama as its local LLM runtime. Download the appropriate
installer for the target OS from https://ollama.ai/download:

| Target OS | File |
|-----------|------|
| Linux | `ollama-linux-amd64` (or `ollama-linux-arm64`) |
| Windows | `OllamaSetup.exe` |
| macOS | `Ollama-darwin.zip` |

### 1.3 Download Model Files

On the staging machine with Ollama installed, pull the desired model(s):

```bash
# Recommended model
ollama pull gemma4:e4b

# Or a larger model for better quality
ollama pull gemma4:26b
```

Then locate and copy the model blobs. Ollama stores models in:

| OS | Model storage path |
|----|-------------------|
| Linux | `~/.ollama/models/` |
| macOS | `~/.ollama/models/` |
| Windows | `%USERPROFILE%\.ollama\models\` |

Copy the entire `models/` directory into the offline bundle:

```bash
# Linux/macOS
cp -r ~/.ollama/models/ /path/to/usb/ollama-models/

# Windows (PowerShell)
Copy-Item -Recurse "$env:USERPROFILE\.ollama\models" E:\ollama-models\
```

### 1.4 Prepare Configuration

Choose the appropriate enterprise configuration profile from the
`deploy/configs/` directory based on the target classification level:

| Classification | Config file | Key settings |
|---------------|-------------|--------------|
| UNCLASSIFIED | `deploy/configs/config-unclassified.toml` | Cloud enabled, FIPS off, MFA optional |
| CUI | `deploy/configs/config-cui.toml` | Cloud restricted, FIPS required, MFA mandatory |
| SECRET | **not shipped** -- see below | Offline enforced, FIPS required, MFA mandatory, paranoid mode |

> **`config-secret.toml` does not exist in this repository** and never has
> (verified 2026-08-24 under P0-51, re-verified 2026-09-14 under P0-340:
> `deploy/configs/` contains `config-unclassified.toml` and `config-cui.toml`
> and nothing else). A SECRET-classification profile is a security posture
> somebody has to own and sign off; the product will not ship one nobody
> has reviewed. Start from `config-cui.toml` and set the air-gapped
> settings shown in Phase 5 below.

Copy the chosen config file into the bundle:

```bash
cp deploy/configs/config-cui.toml /path/to/usb/config.toml
```

**Critical settings for air-gapped deployment** (set these yourself):

```toml
[config.routing]
default_mode = "local"          # Local only
paranoid_mode = true            # Block ALL cloud requests
offline_mode = true             # SC-7: No network except localhost Ollama

[config.local]
ollama_url = "http://127.0.0.1:11434"

[config.cloud]
openrouter_key = ""             # Must remain empty

[config.security]
fips_mode = true                # SC-13: FIPS required for CUI/SECRET
integrity_check_on_startup = true   # SI-7: Verify binary integrity
```

The environment variable `RIGRUN_OFFLINE_MODE=1` can also be set system-wide to
enforce offline mode regardless of config file contents.

### 1.5 Prepare SCCM Deployment Script (Windows targets)

For enterprise Windows deployments, include the SCCM install script:

```
deploy/sccm/Install-Rigrun.ps1
```

This script accepts a `-ConfigLevel` parameter (`unclassified`, `cui`, or
`secret`) and handles binary installation, config profile application, Start
Menu shortcuts, PATH registration, and ACL lockdown for classified profiles.

### 1.6 Generate Checksums

Generate SHA-256 checksums for every file in the bundle. These will be used for
SI-7 integrity verification on the target machine.

```bash
# Linux/macOS
cd /path/to/usb/
find . -type f -exec sha256sum {} \; > CHECKSUMS.sha256

# Windows (PowerShell)
Get-ChildItem -Recurse -File | ForEach-Object {
    $hash = (Get-FileHash $_.FullName -Algorithm SHA256).Hash
    "$hash  $($_.FullName)" | Out-File -Append CHECKSUMS.sha256
}
```

### 1.7 Bundle Directory Structure

The final USB bundle should look like this:

```
rigrun-offline-bundle/
  rigrun              (or rigrun.exe for Windows)
  rigrun-fips         (FIPS build, Linux only)
  config.toml         (selected classification profile)
  CHECKSUMS.sha256    (integrity verification)
  ollama/
    ollama-linux-amd64  (or OllamaSetup.exe)
  ollama-models/
    manifests/
    blobs/
  deploy/
    Install-Rigrun.ps1  (Windows SCCM script)
  README-OFFLINE.txt    (this summary for the installer)
```

---

## Phase 2: Transfer (media handling per MP-5/MP-7)

### 2.1 Media Authorization

1. Complete a removable media transfer authorization form (DA-4604 or
   organization equivalent).
2. Record the USB drive serial number and hardware encryption method.
3. Obtain approval from the Information System Security Officer (ISSO) or
   designated representative.

### 2.2 Scan Media

Before connecting the USB to the target network:

1. Scan the USB drive on a dedicated media scanning workstation.
2. Verify all checksums match (compare `CHECKSUMS.sha256` against actual files).
3. Document the scan results and attach to the transfer authorization.

### 2.3 Chain of Custody

Maintain a chain of custody log for the USB drive including:

- Date/time of each handoff
- Name and signature of each handler
- Purpose of transfer
- Classification level of target system
- USB drive serial number and encryption verification

### 2.4 Transport

Transport the encrypted USB drive in a tamper-evident container appropriate for
the classification level. For SECRET media, use GSA-approved security containers
or authorized courier.

---

## Phase 3: Install on Target

### 3.1 Verify Checksums (SI-7)

Before installing anything, verify all file checksums:

```bash
# Linux/macOS
cd /media/usb/rigrun-offline-bundle/
sha256sum -c CHECKSUMS.sha256

# Windows (PowerShell)
$checksums = Get-Content CHECKSUMS.sha256
foreach ($line in $checksums) {
    $parts = $line -split "  "
    $expected = $parts[0]
    $file = $parts[1]
    $actual = (Get-FileHash $file -Algorithm SHA256).Hash
    if ($expected -eq $actual) {
        Write-Host "OK: $file" -ForegroundColor Green
    } else {
        Write-Host "MISMATCH: $file" -ForegroundColor Red
        Write-Host "  Expected: $expected"
        Write-Host "  Actual:   $actual"
    }
}
```

If ANY checksum fails, STOP. Do not proceed with installation. Report the
discrepancy to the ISSO.

### 3.2 Install Ollama

**Linux:**

```bash
# Copy binary
sudo cp ollama/ollama-linux-amd64 /usr/local/bin/ollama
sudo chmod +x /usr/local/bin/ollama

# Create systemd service (optional)
sudo useradd -r -s /bin/false ollama
sudo tee /etc/systemd/system/ollama.service > /dev/null <<EOF
[Unit]
Description=Ollama LLM Runtime
After=network.target

[Service]
Type=simple
User=ollama
ExecStart=/usr/local/bin/ollama serve
Restart=always
RestartSec=5
Environment="OLLAMA_HOST=127.0.0.1:11434"

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now ollama
```

**Windows:**

Run `OllamaSetup.exe` with default settings. Ollama will install as a
background service.

### 3.3 Install Model Files

Copy the pre-downloaded model blobs to the Ollama models directory:

```bash
# Linux/macOS
cp -r ollama-models/* ~/.ollama/models/

# Windows (PowerShell)
Copy-Item -Recurse ollama-models\* "$env:USERPROFILE\.ollama\models\"
```

Verify the model is available:

```bash
ollama list
# Should show: gemma4:e4b (or whichever model was bundled)
```

### 3.4 Install RigRun Binary

**Linux (manual):**

```bash
# Use FIPS binary for CUI/SECRET
sudo cp rigrun-fips /usr/local/bin/rigrun
sudo chmod +x /usr/local/bin/rigrun

# Create config directories
sudo mkdir -p /etc/rigrun
mkdir -p ~/.rigrun/{sessions,logs,costs,benchmarks}
```

**Linux (system-wide config):**

```bash
# Deploy admin-locked config (users cannot override locked fields)
sudo cp config.toml /etc/rigrun/config.toml
sudo chmod 644 /etc/rigrun/config.toml
```

**Windows (SCCM/manual):**

```powershell
# Via SCCM script (recommended for enterprise):
.\Install-Rigrun.ps1 -ConfigLevel secret -SourceDir E:\rigrun-offline-bundle

# Or manually:
New-Item -ItemType Directory -Force "C:\Program Files\RigRun"
Copy-Item rigrun.exe "C:\Program Files\RigRun\rigrun.exe"
New-Item -ItemType Directory -Force "$env:PROGRAMDATA\rigrun"
Copy-Item config.toml "$env:PROGRAMDATA\rigrun\config.toml"
```

The SCCM install script (`deploy/sccm/Install-Rigrun.ps1`) handles:
- Binary installation to `C:\Program Files\RigRun`
- Config profile deployment to `%PROGRAMDATA%\rigrun\config.toml`
- Start Menu shortcut creation
- Add/Remove Programs registration
- System PATH update
- Restrictive ACLs for CUI/SECRET profiles (Administrators + SYSTEM full
  control, Users read-only)

### 3.5 Set Environment Variables

For additional offline enforcement, set these environment variables system-wide:

```bash
# Linux: /etc/environment or /etc/profile.d/rigrun.sh
export RIGRUN_OFFLINE_MODE=1
export RIGRUN_PARANOID_MODE=1

# Windows (PowerShell, as admin):
[Environment]::SetEnvironmentVariable("RIGRUN_OFFLINE_MODE", "1", "Machine")
[Environment]::SetEnvironmentVariable("RIGRUN_PARANOID_MODE", "1", "Machine")
```

---

## Phase 4: Validate

### 4.1 Verify Checksums and Integrity

Run the built-in diagnostics:

```bash
rigrun doctor
rigrun --version
```

### 4.2 Verify FIPS Mode (CUI/SECRET only)

```bash
# Check for BoringCrypto symbols (Linux FIPS build)
go tool nm $(which rigrun) | grep -i boring

# At runtime, RigRun logs FIPS status at startup
# Check ~/.rigrun/logs/ for FIPS confirmation
```

See `docs/FIPS_VALIDATION.md` for the full FIPS validation procedure.

### 4.3 Verify Offline Mode

1. Confirm no outbound network connections:
   ```bash
   # Linux: Monitor for outbound connections
   ss -tnp | grep rigrun
   # Should show ONLY 127.0.0.1:11434 (Ollama)
   ```

2. Verify cloud routing is blocked:
   ```bash
   rigrun
   # Type a query and confirm it routes to local model only
   # The routing indicator should show "local" not "cloud"
   ```

3. Verify boundary protection in config:
   ```bash
   # Confirm offline_mode and paranoid_mode are active
   grep -E "offline_mode|paranoid_mode" /etc/rigrun/config.toml
   # Expected: offline_mode = true, paranoid_mode = true
   ```

### 4.4 Verify Classification Banner

For CUI/SECRET deployments, confirm the AC-8 consent banner appears at startup.
The SECRET config sets:

```toml
banner_enabled = true
classification = "SECRET"
consent_required = true
```

RigRun will display the IL5 consent banner (`StateConsent` in the TUI state
machine) and require acknowledgment before proceeding to `StateWelcome`.

### 4.5 Verify Session Lock

Confirm AC-11 session lock activates after the configured timeout (15 minutes
for IL5):

```toml
session_timeout_secs = 900
session_lock_enabled = true
```

---

## Phase 5: Configure for SIPR

### 5.1 Disable All Cloud Routing

There is no shipped SECRET config (see Phase 2). Build one from
`config-cui.toml` by adding the admin-locked fields below, which users
cannot override:

```toml
admin_lock_fields = [
    "routing.paranoid_mode",
    "routing.offline_mode",
    "routing.default_mode",
    "cloud.openrouter_key",
]

[config.routing]
default_mode = "local"
paranoid_mode = true
offline_mode = true

[config.cloud]
openrouter_key = ""
```

The `admin_lock_fields` array prevents user-level config files
(`~/.rigrun/config.toml`) -- and environment variables -- from overriding
these security-critical settings.

**How it is enforced, and how to check it.** `config.Load` reads the system
config first (layer 3), then the user's file, then the environment, then fills
in any missing values from the built-in defaults, and only then restores every
field named in `admin_lock_fields` to the system value. Because the restore
runs LAST, none of those layers can win.

"LAST" was not literally true until P0-520. The restore ran before the
built-in defaults were filled in, so a field an administrator locked to an
empty string or a zero -- `spillage_action = ""`, `auto_max_cost = 0`,
`max_login_attempts = 0` -- was silently replaced by the default. Measured: 26
of the 39 settings that have a non-zero default behaved that way, and locking
them made no difference to a single one. Neither profile in `deploy/configs/`
was affected, because the only zero values they write are booleans and
booleans are never defaulted. If you are running a build older than P0-520,
treat a lock on a zero or empty value as not enforced.

A value the build cannot honour is now REFUSED rather than replaced. A locked
`session_timeout_secs = 600` used to load as 1800 -- six times the policy, at
the loosest end of the AC-12 band, with nothing logged; it now stops the server
with `security.session_timeout_secs: must be at least 900 seconds (15 min) per
IL5 AC-12 compliance, got 600`.

**A lock changes what a zero MEANS, and that is deliberate.** An unlocked
setting is a preference the built-in defaults may complete, so
`ttl_hours = 0` in an unlocked profile still loads as the default 24 -- zero
is indistinguishable from "not mentioned" once the file has been decoded. A
LOCKED setting is a statement of an exact value, so `ttl_hours = 0` under a
lock loads as 0. If you need a zero or an empty string to be in force, lock it.

An entry in `admin_lock_fields` naming a setting this build does not have
enforces nothing. That is not fatal -- a profile written for another version of
RigRun must still start -- but it is now printed at startup as
`SYSTEM_CONFIG_UNKNOWN_LOCK`, alongside `SYSTEM_CONFIG_UNKNOWN_KEY` for a
setting in the file itself.

This was NOT true before 2026-09-14. `admin_lock_fields` was documented here
and in `ARCHITECTURE.md`, shipped in two profiles, and read by no code at
all: an administrator who deployed a profile got none of the enforcement
this paragraph describes. FINISH.md P0-340 wired it. If you are running a
build older than that, treat these locks as advisory.

A system config that exists and cannot be parsed now stops the server
rather than being skipped, so a typo in an administrator's file cannot
silently return the machine to user control.

### 5.2 Configure Spillage Detection

For SECRET environments, spillage detection is mandatory:

```toml
spillage_detection = true
spillage_action = "block"       # Block and alert on classification markers
```

RigRun's spillage module (`internal/security/spillage.go`) scans prompts and
responses for classification markers. If a spillage event is detected, the
`DataSanitizer` can execute the IR-9 spillage response procedure
(`SpillageResponse()`), which securely deletes caches, sessions, conversations,
and temp files using the DoD 5220.22-M 3-pass overwrite standard
(`internal/security/sanitize.go`).

### 5.3 Audit Configuration

Ensure audit controls are active (all set in the SECRET config):

```toml
audit_enabled = true
halt_on_audit_failure = true    # AU-5: Halt on audit failure
encrypt_audit = true            # Audit logs encrypted for SECRET
```

Audit logs are stored at `~/.rigrun/audit.log`. HMAC integrity protection covers records written on or after 2026-08-23; earlier records carry no marker
(AU-9). The `IntegrityManager` (`internal/security/integrity.go`) signs
baselines with HMAC-SHA256 and verifies them on load to detect tampering.

### 5.4 Firewall Rules (Defense in Depth)

Even with RigRun's built-in boundary protection (`internal/security/boundary.go`)
that enforces SC-7 default-deny egress filtering, configure host-level firewall
rules as defense in depth:

```bash
# Linux (iptables) - Allow only loopback
iptables -A OUTPUT -o lo -j ACCEPT
iptables -A OUTPUT -d 127.0.0.1 -p tcp --dport 11434 -j ACCEPT
iptables -A OUTPUT -j DROP

# Windows (PowerShell, as admin)
New-NetFirewallRule -DisplayName "RigRun Ollama Only" `
    -Direction Outbound -Program "C:\Program Files\RigRun\rigrun.exe" `
    -RemoteAddress 127.0.0.1 -RemotePort 11434 -Action Allow
New-NetFirewallRule -DisplayName "RigRun Block All" `
    -Direction Outbound -Program "C:\Program Files\RigRun\rigrun.exe" `
    -Action Block
```

---

## Post-Installation Checklist

- [ ] All file checksums verified (SI-7)
- [ ] Ollama installed and running on localhost:11434
- [ ] Model loaded and listed in `ollama list`
- [ ] RigRun binary installed and in PATH
- [ ] Correct classification config deployed (`/etc/rigrun/config.toml` or `%PROGRAMDATA%\rigrun\config.toml`)
- [ ] FIPS binary used for CUI/SECRET (Linux: BoringCrypto symbols verified)
- [ ] `RIGRUN_OFFLINE_MODE=1` set system-wide
- [ ] `RIGRUN_PARANOID_MODE=1` set system-wide
- [ ] `rigrun doctor` passes all checks
- [ ] Classification banner displays correctly
- [ ] Session lock activates at 15 minutes
- [ ] No outbound network connections except localhost:11434
- [ ] Host firewall rules applied (defense in depth)
- [ ] USB drive returned to secure storage or sanitized per MP-6
- [ ] Transfer authorization form filed
- [ ] Chain of custody log completed

---

## Troubleshooting

### Ollama not responding

```bash
# Check if Ollama is running
systemctl status ollama          # Linux
Get-Service OllamaService        # Windows

# Start manually
ollama serve

# Verify endpoint
curl http://127.0.0.1:11434/api/tags
```

### Model not found after copying blobs

Ensure the entire `models/` directory structure was preserved, including both
`manifests/` and `blobs/` subdirectories. Run `ollama list` to verify.

### FIPS mode not activating

FIPS mode requires a binary built with `GOEXPERIMENT=boringcrypto` on Linux.
The standard build and Windows builds do not include BoringCrypto. See
`docs/FIPS_VALIDATION.md` for build instructions and verification.

If `SetFIPSMode(true)` returns an error, the binary was not built with
BoringCrypto. Rebuild using `scripts/build_fips.sh`.

### Config locked fields being ignored

Admin-locked fields are only enforced when the system-wide config is deployed to
`/etc/rigrun/config.toml` (Linux) or `%PROGRAMDATA%\rigrun\config.toml`
(Windows). User-level config at `~/.rigrun/config.toml` is lower priority in
the cascade: Defaults -> `/etc/rigrun/config.toml` -> `~/.rigrun/config.toml`
-> environment variables.

---

**Document Classification:** UNCLASSIFIED
**Last Updated:** 2026-01-31
**Author:** Thornveil LLC
**Applicable To:** RigRun TUI v0.3.0+
