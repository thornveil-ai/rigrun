# RigRun Performance Baselines

## Methodology
- Go `testing.B` with `-benchmem`
- Measured on GitHub Actions ubuntu-latest (2-core, 7GB RAM)
- Thresholds set at 2-5x predicted to account for CI variability

## Baselines

| Benchmark | Predicted | Threshold | Rationale |
|-----------|-----------|-----------|-----------|
| RouterClassification | 200us | 1ms | String matching + map lookup, 5x margin |
| AuditEventWrite | 2-5ms | 10ms | JSON marshal + file append + fsync (AU-5), 2-5x margin |
| SecretRedaction | 20us | 100us | Regex replacement, 5x margin |
| SessionCheck | 2us | 10us | Map lookup + time comparison, 5x margin |
| CacheHit | 10us | 50us | Map lookup, 5x margin |
| CacheMiss | 20us | 100us | Map lookup + miss path, 5x margin |
| HMACCompute | 50us | 200us | SHA-256 HMAC, 4x margin |
| TLSCipherValidation | 1us | 5us | String comparison, 5x margin |

## Running Benchmarks
```bash
go test -bench=. -benchmem ./internal/benchmark/
```

## CI Enforcement
Benchmarks run in the `performance` job in `.github/workflows/ci.yml`.
Threshold breaches cause job failure via `b.Fatalf()`.
