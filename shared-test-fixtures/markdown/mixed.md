# RigRun Technical Overview

## Introduction

RigRun is a cross-platform AI assistant for **oil and gas drilling engineers**. It provides real-time calculations, well monitoring, and intelligent recommendations powered by large language models[^cite:1].

> RigRun aims to reduce non-productive time (NPT) by 15-25% through proactive hazard identification and automated calculation verification[^cite:2].

## Architecture Overview

The system consists of three main components:

1. **Backend** (Go)
   - REST API with streaming SSE support
   - PostgreSQL for persistence
   - Redis for caching and rate limiting
2. **Desktop Client** (TypeScript/Electron)
   - Full markdown rendering
   - LaTeX math support
   - Offline-capable with local encryption
3. **Mobile Client** (Flutter/Dart)
   - iOS and Android
   - Push notifications for well alerts
   - Biometric authentication

### Platform Support Matrix

| Platform | Min Version | Status    | Notes                    |
|----------|-------------|-----------|--------------------------|
| macOS    | 13.0        | Stable    | Universal binary         |
| Windows  | 10 22H2     | Stable    | x64 and arm64            |
| Linux    | Ubuntu 22.04| Beta      | AppImage distribution    |
| iOS      | 16.0        | Stable    | App Store approved       |
| Android  | API 26      | Stable    | Play Store approved      |

## Key Calculations

### Hydrostatic Pressure

The fundamental pressure equation: $P = 0.052 \times MW \times TVD$

Where:
- $P$ = pressure in psi
- $MW$ = mud weight in ppg
- $TVD$ = true vertical depth in feet

### Equivalent Circulating Density

$$ECD = MW + \frac{\Delta P_{annular}}{0.052 \times TVD}$$

### Kick Tolerance

$$KT = \frac{(P_{frac} - P_{hydro})}{0.052 \times D_{shoe}} \times \frac{V_{annulus}}{V_{kick}}$$

## API Example

<thinking>
The user wants to see how the API works. I should show a complete request/response cycle with the SendMessage endpoint.
</thinking>

### Sending a Message

```typescript
const response = await fetch("https://api.rigrun.com/v1/messages", {
  method: "POST",
  headers: {
    "Content-Type": "application/json",
    "Authorization": `Bearer ${apiKey}`,
  },
  body: JSON.stringify({
    conversation_id: "conv_abc123",
    content: "What is the hydrostatic pressure at 10,000 ft with 12.5 ppg mud?",
    stream: true,
  }),
});
```

### Tool Usage in Response

```tool:web_search
{"query": "hydrostatic pressure calculation 12.5 ppg 10000 ft", "results": [{"title": "Drilling Calculations", "url": "https://example.com/drilling-calc", "snippet": "P = 0.052 * 12.5 * 10000 = 6,500 psi"}]}
```

The calculation confirms: $P = 0.052 \times 12.5 \times 10{,}000 = 6{,}500 \text{ psi}$

## Security

### Encryption at Rest

All conversation data is encrypted using AES-256-GCM:

- [x] PBKDF2 key derivation (600,000 iterations)
- [x] Random 12-byte IV per encryption
- [x] Random 32-byte salt per key derivation
- [x] 16-byte authentication tag
- [ ] Hardware security module integration (planned)

### Data Flow

```
User Input --> [TLS 1.3] --> API Gateway --> [mTLS] --> Backend
                                                         |
                                                    [AES-256-GCM]
                                                         |
                                                    PostgreSQL
```

## Error Handling

The API uses [RFC 7807](https://tools.ietf.org/html/rfc7807) problem details:

```json
{
  "type": "https://api.rigrun.com/errors/rate-limited",
  "title": "Rate Limited",
  "status": 429,
  "detail": "You have exceeded the rate limit of 60 requests per minute.",
  "instance": "/v1/messages",
  "retryAfter": 23
}
```

## Performance Metrics

| Metric               | Target    | Actual    |
|----------------------|-----------|-----------|
| P50 latency (TTFB)  | < 200ms   | 145ms     |
| P99 latency (TTFB)  | < 800ms   | 620ms     |
| Token throughput     | > 80 t/s  | 95 t/s    |
| Uptime               | 99.9%     | 99.95%    |

## References

Further reading on the technologies used:

- [CommonMark Spec](https://spec.commonmark.org/) for markdown parsing
- [KaTeX](https://katex.org/) for LaTeX rendering
- ![Architecture Diagram](https://docs.rigrun.com/img/architecture.png "System Architecture")

[^cite:1]: RigRun Technical Whitepaper, 2025. https://docs.rigrun.com/whitepaper
[^cite:2]: NPT Reduction Study, Society of Petroleum Engineers, 2024. https://example.com/spe-paper

---

*Last updated: 2025-12-15*
