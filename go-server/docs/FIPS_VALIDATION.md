# RigRun FIPS 140-2 Validation Guide

## Overview

RigRun supports FIPS 140-2 validated cryptography through Go's BoringCrypto
experiment. When built with `GOEXPERIMENT=boringcrypto`, all standard library
cryptographic operations are transparently routed through BoringSSL, which holds
FIPS 140-2 validation certificate #4407.

**What the builds this project ships actually do, stated before anything else
(P0-1773).** None of them is a BoringCrypto build. `rigrun-desktop/package.json`
(`build:backend:win`, `build:backend:mac`, `build:backend:linux`) and
`.github/workflows/release.yml:349,352` all run a plain `go build`, and
`.github/workflows/ci.yml:511` says so in its own voice: "Default release
binaries remain non-Boring; this is the opt-in lane." So in the product a user
installs, `isBoringCryptoEnabled()` returns false, `IsFIPSAvailable()` is false,
and the cryptography in use is FIPS-APPROVED (AES-256-GCM, SHA-256) inside a
module that holds no validation certificate. Re-derive it on any binary:
`go tool nm <binary> | grep -c _Cfunc__goboringcrypto_` -- non-zero on the CI
FIPS artifact, **0** on `rigrun-desktop/resources/backend/rigrun-server(.exe)`.
Certificate #4407 is held by Google for BoringSSL; it is not held by this
project, and a build that does not link BoringSSL does not inherit it either.
This posture is **self-assessed**: no third party has assessed it, and
`docs/POAM.md` P-016 tracks the gap.

This document covers the build process, verification steps, and evidence
collection required for FIPS compliance audits.

**Applicable NIST 800-53 controls:** SC-13 (Cryptographic Protection), IA-7
(Cryptographic Module Authentication), SC-8 (Transmission Confidentiality).

---

## Architecture

RigRun's FIPS support is implemented across several files:

| File | Purpose |
|------|---------|
| `internal/security/fips_boring.go` | Build-tagged stub: `isBoringCryptoEnabled()` returns `true` when compiled with `boringcrypto` tag |
| `internal/security/fips_notboring.go` | Default stub: `isBoringCryptoEnabled()` returns `false` without BoringCrypto |
| `internal/security/crypto.go` | `IsFIPSMode()`, `IsFIPSAvailable()`, `SetFIPSMode()`, algorithm registry |
| `internal/security/crypto/fips.go` | `FIPSBuildInfo` struct, `GetFIPSBuildInfo()` runtime detection via Go version string |
| `internal/security/transport.go` | `GetApprovedCipherSuites()` -- FIPS-aware cipher suite selection |
| `scripts/build_fips.sh` | Linux FIPS build script (BoringCrypto) |
| `scripts/build_fips.ps1` | Windows FIPS build script (configuration flags only; true FIPS requires Microsoft Go fork) |

### Detection Flow

```
SetFIPSMode(true)
  -> calls IsFIPSAvailable()
    -> calls isBoringCryptoEnabled()
      -> fips_boring.go returns true   (if built with boringcrypto tag)
      -> fips_notboring.go returns false (default build)
  -> returns error if BoringCrypto not available
  -> sets fipsModeFlag if available

IsFIPSMode()
  -> returns fipsModeFlag (set by config or SetFIPSMode)

GetApprovedCipherSuites()
  -> checks IsFIPSMode()
  -> FIPS mode: returns AES-GCM suites only
  -> Non-FIPS: also includes ChaCha20-Poly1305
```

---

## Build Process

### Standard Build (non-FIPS)

```bash
go build -o rigrun .
```

This produces a binary with standard Go crypto. `IsFIPSAvailable()` will return
`false` and `SetFIPSMode(true)` will return an error.

### FIPS Build (Linux)

**Requirements:**
- Linux operating system (BoringCrypto is Linux-only in upstream Go)
- Go 1.21+ (for `GOEXPERIMENT=boringcrypto`)
- CGO enabled (`CGO_ENABLED=1`)
- C compiler (gcc or clang)

**Using the build script (recommended):**

```bash
./scripts/build_fips.sh [output_path]
# Default output: rigrun-fips
```

The script (`scripts/build_fips.sh`) performs the following:
1. Verifies Linux platform
2. Verifies Go 1.21+
3. Builds with `GOEXPERIMENT=boringcrypto CGO_ENABLED=1`
4. Applies build tag `-tags "boringcrypto"`
5. Sets linker flags including `-X main.fipsBuild=true`
6. Verifies BoringCrypto symbols in the output binary

**Manual build command:**

```bash
GOEXPERIMENT=boringcrypto CGO_ENABLED=1 go build \
    -tags "boringcrypto" \
    -ldflags "-X main.version=$(git describe --tags --always) -X main.fipsBuild=true" \
    -o rigrun-fips \
    .
```

### FIPS Build (Windows)

Native Go BoringCrypto is not available on Windows. For Windows FIPS 140-2
compliance, use the Microsoft Go fork with CNG (Cryptography Next Generation)
backend:

1. Install Microsoft Go fork: https://github.com/microsoft/go
2. Build with:
   ```powershell
   GOEXPERIMENT=cngcrypto go build -o rigrun-fips.exe .
   ```

The Windows build script (`scripts/build_fips.ps1`) produces a binary with FIPS
configuration flags set (`-X main.fipsBuild=true`) but does NOT use a validated
cryptographic module unless built with the Microsoft Go fork.

### FIPS Build (macOS)

BoringCrypto is not supported on macOS with upstream Go. Options:
- Cross-compile for Linux from macOS
- Build in a Linux container or VM
- Use a Linux build server

The `GetFIPSBuildInfo()` function in `internal/security/crypto/fips.go` reports
this per platform:
- **Linux:** `FIPSCapable = true`
- **Windows:** `FIPSCapable = false`, recommends Microsoft Go fork
- **macOS:** `FIPSCapable = false`, recommends Linux cross-compile

### Using the Makefile

```bash
make build-fips
```

This target calls `scripts/build_fips.sh` and will fail on non-Linux platforms.

---

## Validation Steps

### Step 1: Build the FIPS Binary

```bash
./scripts/build_fips.sh rigrun-fips
```

Expected output:

```
Building RigRun with FIPS 140-2 (BoringCrypto)...
  Output: rigrun-fips
  Version: v0.3.0
  Go version: go1.24
SUCCESS: BoringCrypto symbols detected
Build complete: rigrun-fips
```

### Step 2: Verify BoringCrypto Symbols

```bash
go tool nm rigrun-fips | grep -i boring
```

Expected output (abbreviated):

```
  T crypto/internal/boring._Cfunc__goboringcrypto_AES_cbc_encrypt
  T crypto/internal/boring._Cfunc__goboringcrypto_AES_ctr128_encrypt
  T crypto/internal/boring._Cfunc__goboringcrypto_AES_set_decrypt_key
  T crypto/internal/boring._Cfunc__goboringcrypto_AES_set_encrypt_key
  T crypto/internal/boring._Cfunc__goboringcrypto_ECDSA_sign
  T crypto/internal/boring._Cfunc__goboringcrypto_ECDSA_verify
  T crypto/internal/boring._Cfunc__goboringcrypto_EVP_AEAD_CTX_open
  T crypto/internal/boring._Cfunc__goboringcrypto_EVP_AEAD_CTX_seal
  T crypto/internal/boring._Cfunc__goboringcrypto_HMAC
  T crypto/internal/boring._Cfunc__goboringcrypto_SHA256
  ...
```

If no boring symbols appear, the binary was NOT built correctly with
BoringCrypto. Verify that `GOEXPERIMENT=boringcrypto` and `CGO_ENABLED=1` were
set during the build.

### Step 3: Verify Go Version String

```bash
./rigrun-fips --version
```

When built with `GOEXPERIMENT=boringcrypto`, the Go version string in the
binary includes `X:boringcrypto`. The `GetFIPSBuildInfo()` function in
`internal/security/crypto/fips.go` checks for this:

```go
info.BoringCryptoDetected = strings.Contains(goVer, "boringcrypto") ||
    strings.Contains(goVer, "X:boringcrypto")
```

### Step 4: Runtime Verification

RigRun checks FIPS status at startup. With the FIPS binary and
`fips_mode = true` in the config:

1. `IsFIPSAvailable()` returns `true` (via `fips_boring.go`)
2. `SetFIPSMode(true)` succeeds (sets `fipsModeFlag`)
3. `GetApprovedCipherSuites()` returns FIPS-only AES-GCM suites
4. Startup logs confirm FIPS mode

If the binary was built WITHOUT BoringCrypto but config has `fips_mode = true`,
`SetFIPSMode(true)` returns an error:

```
FIPS mode cannot be enabled: BoringCrypto not available
(build with CGO_ENABLED=1 GOEXPERIMENT=boringcrypto)
```

### Step 5: Verify Cipher Suite Restriction

In FIPS mode, `GetApprovedCipherSuites()` (in `internal/security/transport.go`)
excludes ChaCha20-Poly1305 and returns only FIPS-approved suites. You can
verify this by checking TLS connections:

```bash
# Test TLS to Ollama (if using TLS)
openssl s_client -connect 127.0.0.1:11434 -tls1_2 2>/dev/null | grep "Cipher is"
```

---

## Approved Cipher Suites

### FIPS Mode (AES-GCM only)

These are the cipher suites returned by `GetApprovedCipherSuites()` when
`IsFIPSMode()` returns `true` (defined in `internal/security/transport.go`):

| Cipher Suite | TLS Version | FIPS Status |
|-------------|-------------|-------------|
| `TLS_ECDHE_RSA_WITH_AES_256_GCM_SHA384` | TLS 1.2 | FIPS-approved |
| `TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256` | TLS 1.2 | FIPS-approved |
| `TLS_ECDHE_ECDSA_WITH_AES_256_GCM_SHA384` | TLS 1.2 | FIPS-approved |
| `TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256` | TLS 1.2 | FIPS-approved |

TLS 1.3 cipher suites are handled by Go's TLS library automatically and use
AES-GCM when BoringCrypto is active.

### Non-FIPS Mode (additional suites)

In non-FIPS mode, the following are also available:

| Cipher Suite | TLS Version | Note |
|-------------|-------------|------|
| `TLS_ECDHE_RSA_WITH_CHACHA20_POLY1305` | TLS 1.2 | Modern, secure, NOT FIPS-approved |
| `TLS_ECDHE_ECDSA_WITH_CHACHA20_POLY1305` | TLS 1.2 | Modern, secure, NOT FIPS-approved |

### Explicitly Blocked Cipher Suites

The following are always blocked regardless of FIPS mode (defined in
`WeakCipherSuites` in `internal/security/transport.go`):

| Cipher Suite | Reason |
|-------------|--------|
| `TLS_RSA_WITH_RC4_128_SHA` | RC4 (weak) |
| `TLS_RSA_WITH_3DES_EDE_CBC_SHA` | 3DES (weak) |
| `TLS_ECDHE_RSA_WITH_3DES_EDE_CBC_SHA` | 3DES (weak) |
| `TLS_ECDHE_ECDSA_WITH_RC4_128_SHA` | RC4 (weak) |
| `TLS_RSA_WITH_AES_128_CBC_SHA` | CBC mode (vulnerable to padding oracle) |
| `TLS_RSA_WITH_AES_256_CBC_SHA` | CBC mode (vulnerable to padding oracle) |
| `TLS_ECDHE_ECDSA_WITH_AES_128_CBC_SHA` | CBC mode (vulnerable to padding oracle) |
| `TLS_ECDHE_ECDSA_WITH_AES_256_CBC_SHA` | CBC mode (vulnerable to padding oracle) |
| `TLS_ECDHE_RSA_WITH_AES_128_CBC_SHA` | CBC mode (vulnerable to padding oracle) |
| `TLS_ECDHE_RSA_WITH_AES_256_CBC_SHA` | CBC mode (vulnerable to padding oracle) |

### TLS Version Requirements

| Setting | Value | Control |
|---------|-------|---------|
| Minimum TLS version | TLS 1.2 (`MinTLSVersion`) | SC-8 |
| Preferred TLS version | TLS 1.3 (`PreferredTLSVersion`) | SC-8 |
| SECRET minimum | **Not shipped.** This row cited `config-secret.toml`, which does not exist anywhere in the repository -- tracked or untracked (verified 2026-08-24, P0-51). Operators who need a 1.3-only posture set `tls_min_version = "TLS1.3"` themselves; `config.Validate` accepts it. | SC-17 |

---

## Algorithms Covered by BoringCrypto

When built with `GOEXPERIMENT=boringcrypto`, the following algorithms are routed
through the FIPS-validated BoringSSL module (documented in
`internal/security/crypto/fips.go`):

| Algorithm | Category | FIPS Standard |
|-----------|----------|---------------|
| AES (ECB, CBC, CTR, GCM) | Symmetric Encryption | FIPS 197 |
| SHA-1, SHA-224, SHA-256, SHA-384, SHA-512 | Hashing | FIPS 180-4 |
| HMAC (with any SHA variant) | Message Authentication | FIPS 198-1 |
| ECDSA (P-224, P-256, P-384, P-521) | Digital Signature | FIPS 186-4 |
| ECDH (P-224, P-256, P-384, P-521) | Key Exchange | SP 800-56A |
| RSA (sign, verify, encrypt, decrypt) | Signature/Encryption | FIPS 186-4 |
| HKDF | Key Derivation | SP 800-56C |
| TLS (key exchange and record layer) | Transport Security | SP 800-52 |

RigRun's approved algorithms are registered in `internal/security/crypto.go`:

```go
// FIPS 140-2/3 Approved Algorithms:
//   - AES-256-GCM (symmetric encryption)
//   - SHA-256, SHA-384, SHA-512 (hashing)
//   - HMAC-SHA-256 (message authentication)
//   - ECDSA P-256/P-384 (signatures)
//   - ECDH P-256/P-384 (key exchange)
//   - RSA-2048+ (signatures, key exchange)
//   - PBKDF2-SHA-256 (key derivation)
```

---

## RigRun FIPS Usage Points

The following RigRun subsystems use cryptographic operations that route through
BoringCrypto in FIPS mode:

| Subsystem | Crypto Operation | File |
|-----------|-----------------|------|
| TLS transport | AES-GCM cipher suites, TLS 1.2/1.3 handshake | `internal/security/transport.go` |
| Audit log HMAC | HMAC-SHA256 integrity protection (AU-9) | `internal/security/audit_hmac_key.go` |
| Baseline signing | HMAC-SHA256 for SI-7 integrity baselines | `internal/security/integrity.go` |
| Boundary policy signing | HMAC-SHA256 for network policy integrity | `internal/security/boundary.go` |
| Data encryption at rest | AES-256-GCM for config, cache, audit logs (SC-13) | `internal/security/encrypt.go` |
| PKI certificate operations | X.509 parsing, verification | `internal/security/pki.go` |
| Key derivation | PBKDF2-SHA256, HKDF | `internal/security/crypto.go` |
| Secure random | crypto/rand for key generation, nonces | `internal/security/sanitize.go`, `internal/security/integrity.go` |

---

## Evidence Checklist for FIPS Audit

Use this checklist when preparing evidence for a FIPS compliance audit or
Assessment and Authorization (A&A) package:

- [ ] **Binary built with GOEXPERIMENT=boringcrypto**
  - Build log showing `GOEXPERIMENT=boringcrypto CGO_ENABLED=1`
  - Build script: `scripts/build_fips.sh`

- [ ] **nm output shows BoringCrypto symbols**
  - Command: `go tool nm rigrun-fips | grep -i boring`
  - Save output to file: `go tool nm rigrun-fips | grep -i boring > fips_symbols.txt`

- [ ] **Runtime logs confirm FIPS mode**
  - Config: `fips_mode = true` in deployed config
  - Startup log entry showing FIPS mode active
  - `IsFIPSAvailable()` returns `true`

- [ ] **TLS connections use only approved cipher suites**
  - `GetApprovedCipherSuites()` returns AES-GCM only in FIPS mode
  - ChaCha20-Poly1305 excluded
  - All CBC and RC4 suites blocked

- [ ] **HMAC operations use BoringCrypto SHA-256**
  - Audit log HMAC: `internal/security/audit_hmac_key.go`
  - Baseline HMAC: `internal/security/integrity.go`
  - Policy HMAC: `internal/security/boundary.go`

- [ ] **Encryption at rest uses AES-256-GCM**
  - Config encryption: `encrypt_config = true`
  - Cache encryption: `encrypt_cache = true`
  - Audit encryption: `encrypt_audit = true` (SECRET only)

- [ ] **Build reproducibility**
  - Go version recorded (Go 1.24+)
  - Source commit hash recorded (`git rev-parse HEAD`)
  - Build flags documented

- [ ] **Platform verification**
  - `GetFIPSBuildInfo()` output captured
  - `BoringCryptoDetected: true`
  - `FIPSCapable: true`
  - `Platform: linux/amd64` (or `linux/arm64`)

---

## Known Limitations

### Platform Restrictions

- **BoringCrypto is Linux-only** in upstream Go. Windows and macOS builds
  do not include FIPS-validated cryptography unless using the Microsoft Go
  fork (Windows) or cross-compiling for Linux.

- **CGO required.** BoringCrypto links against a C library (BoringSSL) and
  requires `CGO_ENABLED=1`. This means the binary is dynamically linked
  against libc and cannot be statically compiled with musl in FIPS mode.

### Binary Size

FIPS builds are larger than standard builds because they include the BoringSSL
library. Expect approximately 10-15 MB increase in binary size.

### Performance

BoringCrypto performance is comparable to standard Go crypto for most
operations. AES-GCM performance may differ slightly depending on hardware
acceleration support (AES-NI).

### ChaCha20-Poly1305 Not Available

In FIPS mode, ChaCha20-Poly1305 cipher suites are excluded from TLS
negotiations. This is by design -- ChaCha20-Poly1305 is not a FIPS-approved
algorithm. On hardware with AES-NI support (most modern x86_64 processors),
AES-GCM performs well and this is not a practical limitation.

### Configuration vs. Validation

Setting `fips_mode = true` in the config does NOT make a non-FIPS binary
compliant. The binary MUST be built with BoringCrypto. If `fips_mode = true`
is set but the binary lacks BoringCrypto, `SetFIPSMode(true)` will return an
error and RigRun will log a warning. This prevents false compliance claims.

### Windows FIPS

The Windows build script (`scripts/build_fips.ps1`) explicitly warns:

> Native BoringCrypto is not available on Windows. Building with FIPS flags
> for configuration purposes only. For true FIPS validation on Windows, use
> Microsoft Go fork.

For Windows IL5/FIPS compliance, the Microsoft Go fork with CNG backend is
required: https://github.com/microsoft/go

---

## Quick Reference

```bash
# Build FIPS binary (Linux)
./scripts/build_fips.sh

# Build FIPS binary (Makefile)
make build-fips

# Verify BoringCrypto symbols
go tool nm rigrun-fips | grep -i boring

# Check FIPS build info at runtime (Go code)
info := crypto.GetFIPSBuildInfo()
fmt.Printf("FIPS Capable: %v\n", info.FIPSCapable)
fmt.Printf("BoringCrypto: %v\n", info.BoringCryptoDetected)

# Check FIPS mode status (Go code)
available := security.IsFIPSAvailable()
active := security.IsFIPSMode()

# Deploy with FIPS config
cp deploy/configs/config-secret.toml /etc/rigrun/config.toml
# config-secret.toml sets: fips_mode = true
# config-cui.toml sets:    fips_mode = true
```

---

**Document Classification:** UNCLASSIFIED
**Last Updated:** 2026-01-31
**Author:** Thornveil LLC
**Applicable To:** RigRun TUI v0.3.0+
