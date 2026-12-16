<!-- Copyright (c) 2024-2026 Jesse Morgan -->
<!-- SPDX-License-Identifier: AGPL-3.0-or-later -->
<!-- This line read "Copyright (c) 2024-2026 Thornveil LLC. Proprietary." until -->
<!-- 2026-08-26 (FINISH.md P0-123). It was a tracked file in an AGPL repository -->
<!-- asserting the opposite licence, and check-licence.mjs missed it because     -->
<!-- RULE 1 grepped only for the SPDX token, not for the English word.           -->

# PKI/CAC Authentication Integration Guide

## Status: Infrastructure Complete, HTTP Wiring Pending

This document describes the PKI/CAC authentication infrastructure in RigRun,
what is implemented, what is not yet wired, and the steps required to complete
the integration for DoD environments with CAC smart card authentication.

**NIST 800-53 Controls:** IA-2(12) (Personal Identity Verification), SC-17 (PKI Certificates), IA-5(2)(a) (CRL Revocation)

---

## What Exists (Implemented)

### PKIManager (`internal/security/pki.go`, lines 71-94)

The `PKIManager` struct manages PKI certificates and TLS configurations. It is
declared at line 71 and implements NIST 800-53 SC-17.

```go
type PKIManager struct {
    mu                  sync.RWMutex
    pinnedCerts         map[string]string       // hostname -> SHA-256 fingerprint
    trustStore          string                  // custom CA bundle path
    tlsMinVersion       uint16                  // minimum TLS version (default: TLS 1.2)
    tlsMaxVersion       uint16                  // maximum TLS version (default: TLS 1.3)
    certPinningEnabled  bool                    // certificate pinning enforcement
    certValidationCache map[string]*CertStatus  // recent validation cache
    cacheExpiry         time.Duration           // cache TTL (default: 5 min)
}
```

Key methods:

| Method | Line | Purpose |
|--------|------|---------|
| `NewPKIManager()` | 184 | Creates PKIManager with defaults (TLS 1.2-1.3, no pinning) |
| `NewPKIManagerWithConfig(cfg)` | 196 | Creates PKIManager from `PKIManagerConfig` |
| `GetTLSConfig()` | 229 | Returns secure TLS config with FIPS cipher suites |
| `GetTLSConfigForHost(host)` | 253 | Per-host TLS config with pinning verification |
| `ValidateCertificate(host)` | 325 | Validates remote server TLS certificate |
| `PinCertificate(host, fingerprint)` | 421 | Pins a SHA-256 fingerprint to a host |
| `GlobalPKIManager()` | 973 | Singleton accessor |

### PKIConfig (`internal/security/pki.go`, lines 110-137)

The `PKIConfig` struct holds certificate-based authentication settings for
IA-2(12) Personal Identity Verification (CAC/PIV):

```go
type PKIConfig struct {
    Enabled           bool          // enable certificate authentication
    TrustedCACerts    []string      // paths to trusted CA certificate files
    RequireClientCert bool          // reject TLS without valid client cert
    ValidateCRL       bool          // check certificate revocation lists
    CRLURLs           []string      // explicit CRL distribution point URLs
    CRLCacheDuration  time.Duration // CRL cache TTL (default: 1 hour)
    AllowedIssuers    []string      // restrict accepted CA issuers
}
```

### Certificate Validation (`internal/security/pki.go`, lines 578-612)

`ValidateClientCertificate(cert *x509.Certificate, config *PKIConfig) (*CertificateInfo, error)`
performs four-step validation:

1. **Expiration check** (lines 588-594) -- verifies `NotBefore` and `NotAfter`
2. **Trusted CA verification** (lines 597-599) -- calls `verifyAgainstTrustedCAs()` which
   builds a CA pool from `PKIConfig.TrustedCACerts`, verifies the chain with
   `x509.ExtKeyUsageClientAuth`, and optionally checks against `AllowedIssuers`
3. **CRL revocation check** (lines 602-606) -- if `ValidateCRL` is true, calls
   `checkCertificateRevocation()` which fetches CRLs from config URLs or
   certificate distribution points, with in-memory caching
4. **Info extraction** (line 609) -- calls `extractCertificateInfo()` to populate
   `CertificateInfo`

### CertificateInfo with EDIPI Extraction (`internal/security/pki.go`, lines 141-181)

The `CertificateInfo` struct captures all relevant certificate fields:

```go
type CertificateInfo struct {
    Subject            string    // certificate subject DN
    Issuer             string    // certificate issuer DN
    SerialNumber       string    // certificate serial number
    NotBefore          time.Time // validity start
    NotAfter           time.Time // validity end
    Fingerprint        string    // SHA-256 fingerprint
    EDIPI              string    // DoD ID (10-digit EDI Personal Identifier)
    Email              string    // email from cert or SAN
    CommonName         string    // CN field
    Organization       string    // O field
    OrganizationalUnit string    // OU field
    DNSNames           []string  // Subject Alternative Names
}
```

EDIPI extraction (`extractEDIPI()`, lines 843-865) searches for a 10-digit
number in:
1. The certificate Common Name (CN)
2. The email address local part (e.g., `1234567890.last@mil`)

This is a best-effort extraction that covers the most common DoD CAC certificate
formats. Production deployments may need to extend this to parse specific OID
extensions used by DISA.

### TLS Config for Client Auth (`internal/security/pki.go`, lines 886-926)

`GetTLSConfigForClientAuth(config *PKIConfig) (*tls.Config, error)` returns a
server-side TLS configuration that requests client certificates:

- Sets `ClientAuth` to `tls.RequireAndVerifyClientCert` (if `RequireClientCert`
  is true) or `tls.VerifyClientCertIfGiven` (if false)
- Builds a `ClientCAs` certificate pool from `TrustedCACerts`
- Uses FIPS-approved cipher suites via `FIPSApprovedCipherSuites()`
- Enforces TLS 1.2 minimum, TLS 1.3 maximum
- Supports both PEM and DER certificate formats

### AuthManager Certificate Authentication (`internal/security/auth.go`, lines 562-658)

`AuthenticateCertificate(cert *x509.Certificate) (*AuthSession, error)` on the
`AuthManager` struct:

1. Checks that `pkiConfig` is non-nil and enabled (line 572)
2. Calls `ValidateClientCertificate()` for full validation (line 577)
3. Derives a `userID` from the EDIPI if available, otherwise from the
   certificate fingerprint prefix (lines 600-603)
4. Creates an `AuthSession` with `AuthMethod: AuthMethodCertificate` (line 619)
5. Populates session `Metadata` with `cert_subject`, `cert_issuer`,
   `cert_fingerprint`, `edipi`, and `email` (lines 626-634)
6. Stores the session in the session map (lines 637-638)
7. Records login in `LoginHistory` for AC-9 compliance (lines 641-649)
8. Logs the event to the audit trail (lines 651-655)

The `AuthMethodCertificate` constant is declared at line 70 of `auth.go`:
```go
AuthMethodCertificate AuthMethod = "certificate"
```

The `AuthSession` struct (line 172) includes a `CertificateInfo` field
(line 199) that is populated only when `AuthMethod` is `AuthMethodCertificate`.

### CRL Revocation Checking (`internal/security/pki.go`, lines 687-804)

`checkCertificateRevocation()` (line 687) implements CRL-based revocation
checking per NIST 800-53 IA-5(2)(a):

- Retrieves CRL URLs from `PKIConfig.CRLURLs` or certificate
  `CRLDistributionPoints` extension (lines 689-693)
- Fetches CRLs via HTTP/HTTPS or `file://` URLs (lines 753-778)
- Parses PEM or DER encoded CRL data (lines 781-790)
- Compares certificate serial numbers against revoked entries (lines 711-714)
- Caches downloaded CRLs in memory with configurable TTL (lines 793-801)

### PKI Status Endpoint (`internal/server/admin_handlers.go`, line 430)

A GET endpoint at `/v1/admin/security/pki` exists (registered at `server.go`
line 660) but currently returns hardcoded placeholder values:

```go
func (s *Server) handleGetPkiStatus(w http.ResponseWriter, r *http.Request) {
    s.writeJSON(w, http.StatusOK, PkiStatus{
        Enabled:    false,
        CertValid:  false,
        TLSVersion: "TLS 1.3",   // illustrative only -- the real response reports
                                 // the version negotiated on the caller's own
                                 // connection, and "none (plaintext HTTP)" when
                                 // there was no handshake (P0-51)
    })
}
```

---

## What Is NOT Wired

### HTTP Server Listener

The server currently uses plain HTTP. In `internal/server/server.go`, the
`Start()` method (line 3633) creates an `http.Server` at line 3677 and calls
`s.server.ListenAndServe()` at line 3697:

```go
s.server = &http.Server{
    Addr:         addr,
    Handler:      handler,
    ReadTimeout:  30 * time.Second,
    WriteTimeout: 0,          // disabled for SSE/streaming
    IdleTimeout:  120 * time.Second,
}
// ...
return s.server.ListenAndServe()
```

No TLS listener is configured. The server does not request or verify client
certificates. The `GetTLSConfigForClientAuth()` method exists but is never
called by the server startup path.

### Certificate Extraction Middleware

No HTTP middleware exists to extract `r.TLS.PeerCertificates[0]` from incoming
requests and pass it to `AuthManager.AuthenticateCertificate()`.

The current `AuthMiddleware` (`middleware.go`, line 131) only supports Bearer
token authentication. It checks the `Authorization` header for a `Bearer`
prefix and validates the token using constant-time comparison. There is no
code path that inspects `r.TLS` for client certificate data.

The middleware chain in `Start()` (lines 3663-3670) is:

```go
handler := Chain(
    RecoveryMiddleware(),
    CORSMiddleware(corsConfig),
    SecurityHeadersMiddleware(),
    MaxBodyMiddleware(MaxRequestBodySize),
    LoggingMiddleware(log.Default()),
    RateLimitMiddleware(s.rateLimiter),
)(s.router)
```

Followed by optional Bearer auth at line 3674:

```go
if s.auth != nil && s.auth.Enabled {
    handler = AuthMiddleware(s.auth)(handler)
}
```

A new `CertAuthMiddleware` would need to be inserted into this chain.

### Configuration Section

No `[security.pki]` section exists in `config.toml` for PKI settings. The
`PKIConfig` struct has TOML tags (`toml:"enabled"`, `toml:"trusted_ca_certs"`,
etc.) but there is no config file parsing that populates it. The
`WithPKIConfig()` functional option exists (`auth.go`, line 377) but is not
called during server initialization.

### OCSP Stapling

Only CRL-based revocation checking is implemented. OCSP (Online Certificate
Status Protocol) is not supported. For production DoD environments, OCSP
provides faster real-time revocation checking compared to CRL polling.

---

## Gap Analysis

| Component | Status | What's Needed |
|-----------|--------|---------------|
| PKIManager | **Implemented** | -- |
| Certificate validation (4-step) | **Implemented** | -- |
| EDIPI extraction from DoD certs | **Implemented** | -- |
| TLS config generation (`GetTLSConfigForClientAuth`) | **Implemented** | -- |
| Session creation from cert (`AuthenticateCertificate`) | **Implemented** | -- |
| CRL revocation checking with caching | **Implemented** | -- |
| Certificate pinning (SC-17) | **Implemented** | -- |
| PKI status endpoint (`/v1/admin/security/pki`) | **Stub** | Wire to real PKIManager state |
| **TLS server listener** | **Missing** | Switch `ListenAndServe()` to `ListenAndServeTLS()` or `tls.NewListener()` |
| **Cert extraction middleware** | **Missing** | New middleware: extract `r.TLS.PeerCertificates[0]` -> validate -> create session |
| **Config file section** | **Missing** | Add `[security.pki]` to `config.toml` with CA paths, cert requirement, CRL URLs |
| **DoD CA bundle** | **Missing** | Obtain DISA PKI CA bundle for DoD cert chain validation |
| **OCSP checking** | **Missing** | Add OCSP stapling or online check for real-time revocation |
| **Test CAC cards** | **Missing** | Need test PIV/CAC cards or DISA test PKI for end-to-end validation |

---

## Integration Steps for DoD Team

### Step 1: Add TLS Listener

In `internal/server/server.go`, modify `Server.Start()` (line 3633) to support
TLS when PKI is configured:

```go
// In Start(), after building the http.Server at line 3677:

if s.pkiConfig != nil && s.pkiConfig.Enabled {
    // Get TLS config for client certificate authentication
    pkiMgr := security.GlobalPKIManager()
    tlsConfig, err := pkiMgr.GetTLSConfigForClientAuth(s.pkiConfig)
    if err != nil {
        return fmt.Errorf("failed to create TLS config: %w", err)
    }

    // Set server certificate (required for TLS)
    tlsConfig.Certificates = []tls.Certificate{serverCert}

    s.server.TLSConfig = tlsConfig

    log.Printf("SERVER_START_TLS | addr=%s version=%s client_auth=%v",
        addr, Version, s.pkiConfig.RequireClientCert)
    return s.server.ListenAndServeTLS("", "") // certs from TLSConfig
} else {
    log.Printf("SERVER_START | addr=%s version=%s", addr, Version)
    return s.server.ListenAndServe()
}
```

The `Server` struct will also need a `pkiConfig *security.PKIConfig` field and
corresponding functional option.

### Step 2: Create Certificate Auth Middleware

Add a new middleware function in `internal/server/middleware.go`:

```go
// CertAuthMiddleware returns HTTP middleware that authenticates requests
// using client certificates from the TLS connection.
//
// This implements IA-2(12): Personal Identity Verification (CAC/PIV).
// It extracts the peer certificate from the TLS connection state and
// delegates to AuthManager.AuthenticateCertificate() for validation.
func CertAuthMiddleware(authMgr *security.AuthManager) func(http.Handler) http.Handler {
    return func(next http.Handler) http.Handler {
        return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
            // Check if TLS connection has peer certificates
            if r.TLS == nil || len(r.TLS.PeerCertificates) == 0 {
                // No client certificate -- fall through to other auth methods
                // or reject if RequireClientCert is true
                next.ServeHTTP(w, r)
                return
            }

            // Extract the leaf client certificate
            clientCert := r.TLS.PeerCertificates[0]

            // Authenticate using the certificate
            session, err := authMgr.AuthenticateCertificate(clientCert)
            if err != nil {
                log.Printf("CERT_AUTH_DENIED | error=%v", err)
                http.Error(w, "Certificate authentication failed", http.StatusUnauthorized)
                return
            }

            // Add session to request context
            ctx := context.WithValue(r.Context(), "auth_session", session)
            next.ServeHTTP(w, r.WithContext(ctx))
        })
    }
}
```

Then add it to the middleware chain in `Start()`:

```go
if s.pkiConfig != nil && s.pkiConfig.Enabled {
    handler = CertAuthMiddleware(s.authManager)(handler)
}
```

### Step 3: Add Configuration

Add a `[security.pki]` section to `config.toml`:

```toml
[security.pki]
# Enable CAC/PKI certificate authentication (IA-2(12))
enabled = true

# Paths to trusted CA certificate files (PEM or DER format)
# For DoD: use the DISA PKI CA bundle
trusted_ca_certs = [
    "/etc/rigrun/pki/DoD_Root_CA_3.pem",
    "/etc/rigrun/pki/DoD_Root_CA_4.pem",
    "/etc/rigrun/pki/DoD_Root_CA_5.pem",
    "/etc/rigrun/pki/DoD_ID_CA-59.pem",
    "/etc/rigrun/pki/DoD_ID_CA-62.pem",
    "/etc/rigrun/pki/DoD_ID_CA-63.pem",
    "/etc/rigrun/pki/DoD_ID_CA-64.pem",
    "/etc/rigrun/pki/DoD_ID_CA-65.pem",
]

# Require client certificate for all TLS connections
require_client_cert = true

# Enable CRL revocation checking (required for IL5)
validate_crl = true

# Explicit CRL URLs (optional -- falls back to certificate CRL extensions)
crl_urls = []

# CRL cache duration (default: 1 hour)
crl_cache_duration = "1h"

# Restrict accepted certificate issuers (optional)
# If empty, any certificate from trusted_ca_certs is accepted
allowed_issuers = [
    "DOD ID CA-59",
    "DOD ID CA-62",
    "DOD ID CA-63",
    "DOD ID CA-64",
    "DOD ID CA-65",
]
```

Also add server certificate configuration:

```toml
[security.tls]
# Server certificate and key for TLS listener
cert_file = "/etc/rigrun/tls/server.crt"
key_file = "/etc/rigrun/tls/server.key"
```

### Step 4: Obtain DoD CA Bundle

The DoD PKI CA bundle is required for validating CAC certificates. Obtain it from:

1. **DISA PKE**: https://public.cyber.mil/pki-pke/pkipke-document-library/
   - Download "DoD PKI CA Certificate Bundles (PKCS#7)"
   - Extract individual CA certificates in PEM format
2. **DISA IASE**: The Interoperability Root CA and DoD Root CA 3/4/5 certificates
3. **milConnect**: CAC holders can download from https://milconnect.dmdc.osd.mil/

Place the extracted PEM files in `/etc/rigrun/pki/` (or the path configured in
`config.toml`).

**Important:** The DoD CA bundle must be kept up to date. DISA issues new
intermediate CAs periodically. Set up a process to update the bundle when new
CAs are published.

### Step 5: Test with CAC Cards

End-to-end testing requires:

1. **Test PIV/CAC cards** from DISA's Test PKI infrastructure
   - Request test cards via: https://public.cyber.mil/pki-pke/
   - Test cards have certificates signed by DoD Test Root CAs (not production)
2. **Card reader** (USB CCID-compliant smart card reader)
3. **Browser configuration**:
   - Chrome/Edge: automatically detect CAC via OS middleware
   - Firefox: requires PKCS#11 module configuration (e.g., `opensc-pkcs11.so`)
4. **Test procedure**:
   - Configure RigRun with DoD Test CA bundle (not production CAs)
   - Insert test CAC into reader
   - Navigate to RigRun URL via HTTPS
   - Browser should prompt for certificate selection
   - Verify `CertificateInfo.EDIPI` is extracted correctly
   - Verify session is created with `AuthMethodCertificate`
   - Verify audit log contains certificate metadata

For development without physical CAC cards, generate test certificates:

```bash
# Generate test CA
openssl req -x509 -newkey rsa:4096 -keyout test-ca.key -out test-ca.pem \
    -days 365 -nodes -subj "/C=US/O=Test DoD/CN=Test DoD Root CA"

# Generate test client cert with EDIPI-style CN
openssl req -newkey rsa:2048 -keyout test-client.key -out test-client.csr \
    -nodes -subj "/C=US/O=U.S. Government/OU=DoD/CN=LAST.FIRST.M.1234567890"

openssl x509 -req -in test-client.csr -CA test-ca.pem -CAkey test-ca.key \
    -CAcreateserial -out test-client.pem -days 365

# Generate PKCS#12 for browser import
openssl pkcs12 -export -out test-client.p12 \
    -inkey test-client.key -in test-client.pem -certfile test-ca.pem
```

### Step 6: Add OCSP

OCSP provides real-time certificate revocation checking, complementing CRL:

1. **OCSP Stapling** (server-side, preferred):
   - The TLS server periodically fetches OCSP responses from the CA
   - Responses are stapled to the TLS handshake
   - No additional client-side latency
   - Add to `GetTLSConfigForClientAuth()`:
     ```go
     tlsConfig.GetCertificate = func(info *tls.ClientHelloInfo) (*tls.Certificate, error) {
         // Fetch and cache OCSP response for server cert
         // ...
     }
     ```

2. **OCSP Online Check** (for client certs):
   - After extracting the client certificate, query the OCSP responder
   - OCSP responder URL is in the certificate's Authority Information Access
     (AIA) extension
   - Use `golang.org/x/crypto/ocsp` package:
     ```go
     import "golang.org/x/crypto/ocsp"

     func checkOCSP(cert, issuer *x509.Certificate) error {
         ocspURL := cert.OCSPServer[0]
         req, _ := ocsp.CreateRequest(cert, issuer, nil)
         resp, _ := http.Post(ocspURL, "application/ocsp-request", bytes.NewReader(req))
         ocspResp, _ := ocsp.ParseResponse(resp.Body, issuer)
         if ocspResp.Status == ocsp.Revoked {
             return ErrCertRevoked
         }
         return nil
     }
     ```

3. **Fallback strategy**: Check OCSP first; if the responder is unavailable,
   fall back to CRL checking. This provides both real-time checking and
   resilience against OCSP outages.

---

## Architecture Diagram

```
CAC Card --> Browser/OS --> TLS Client Hello with Client Cert
                               |
                               v
                    Go TLS Listener (GetTLSConfigForClientAuth)
                    [tls.RequireAndVerifyClientCert]
                    [FIPS-approved cipher suites only]
                    [TLS 1.2 minimum, TLS 1.3 maximum]
                               |
                               v
                    CertAuthMiddleware (NEW -- Step 2)
                    extracts r.TLS.PeerCertificates[0]
                               |
                               v
                    AuthManager.AuthenticateCertificate(cert)
                    [auth.go line 567]
                               |
                               v
                    ValidateClientCertificate(cert, config)
                    [pki.go line 578]
                       |    |    |    |
                       v    v    v    v
                    Expiry Chain  CRL  Extract
                    Check  Check Check Info
                               |
                               v
                    CertificateInfo with EDIPI extracted
                    [pki.go line 141]
                               |
                               v
                    AuthSession created (AuthMethodCertificate)
                    [auth.go line 614]
                    Session metadata: subject, issuer, fingerprint, EDIPI
                               |
                               v
                    Bearer token returned to client
                    (subsequent requests use token, not cert)
```

---

## File Reference

| File | Key Structures | Lines |
|------|---------------|-------|
| `internal/security/pki.go` | `PKIManager`, `PKIConfig`, `CertificateInfo` | 71, 110, 141 |
| `internal/security/pki.go` | `ValidateClientCertificate()` | 578 |
| `internal/security/pki.go` | `GetTLSConfigForClientAuth()` | 886 |
| `internal/security/pki.go` | `extractEDIPI()` | 843 |
| `internal/security/pki.go` | `checkCertificateRevocation()` | 687 |
| `internal/security/pki.go` | `fetchCRL()` | 739 |
| `internal/security/auth.go` | `AuthManager`, `AuthSession` | 271, 172 |
| `internal/security/auth.go` | `AuthenticateCertificate()` | 567 |
| `internal/security/auth.go` | `AuthMethodCertificate` | 70 |
| `internal/security/auth.go` | `WithPKIConfig()` | 377 |
| `internal/server/server.go` | `Server.Start()` | 3633 |
| `internal/server/server.go` | `http.Server` / `ListenAndServe()` | 3677, 3697 |
| `internal/server/middleware.go` | `AuthMiddleware()` | 131 |
| `internal/server/middleware.go` | `Chain()` | 725 |
| `internal/server/admin_handlers.go` | `handleGetPkiStatus()` | 430 |

---

## Related NIST 800-53 Controls

| Control | Title | Implementation |
|---------|-------|----------------|
| IA-2 | Identification and Authentication | `AuthManager` in `auth.go` |
| IA-2(1) | MFA for Network Access | TOTP via `VerifyMFA()` |
| IA-2(12) | Personal Identity Verification | `AuthenticateCertificate()`, `PKIConfig` |
| IA-5(2)(a) | PKI-Based Authentication | `ValidateClientCertificate()`, CRL checking |
| SC-17 | PKI Certificates | `PKIManager`, cert pinning, TLS config |
| SC-23 | Session Authenticity | `AuthSession` with cert metadata |
| AU-3 | Content of Audit Records | Audit logging in `AuthenticateCertificate()` |
| AC-9 | Previous Logon Notification | `LoginHistory` recording in cert auth flow |
