# Recipe: Add a Model Engine

How to add an inference backend (`lmstudio` at `http://127.0.0.1:1234`, or a custom non-OpenAI HTTP engine) to `go-server/internal/backend/`.

## 1. Declare the `BackendType` constant

Edit `go-server/internal/backend/backend.go`:

```go
const (
	BackendOllama   BackendType = "ollama"
	BackendLlamaCpp BackendType = "llamacpp"
	BackendVLLM     BackendType = "vllm"
	BackendLMStudio BackendType = "lmstudio"
)
```

## 2. Parse the engine type and default URL in `ConfigFromEnv`

Edit `go-server/internal/backend/config.go` inside `ConfigFromEnv()`:

1. Add a `case` to the `RIGRUN_MODEL_BACKEND` switch:
   ```go
   case "lmstudio":
   	cfg.Type = BackendLMStudio
   ```
2. Set its fallback `BaseURL` when `RIGRUN_BACKEND_URL` is unset:
   ```go
   } else if cfg.Type == BackendLMStudio {
   	cfg.BaseURL = "http://127.0.0.1:1234"
   ```
   *(If you introduce any new `RIGRUN_*` environment variable, register it in `go-server/internal/envutil/envvars.go` so `TestEveryServerEnvVarInSourceIsRegistered` passes.)*

## 3. Wire the client in `backend.New`

- **If the engine speaks OpenAI-compatible `/v1/chat/completions` + `/v1/models`:** reuse `NewLlamaCppClient` in `go-server/internal/backend/factory.go`:
  ```go
  case BackendLlamaCpp, BackendVLLM, BackendLMStudio:
  	return NewLlamaCppClient(llamaCfg), nil
  ```
- **If the engine has its own wire protocol:** create `go-server/internal/backend/<engine>_client.go` implementing `FullBackend` (`StreamingBackend` + `ModelManager` from `go-server/internal/backend/backend.go`, translating to/from `go-server/internal/llm/types.go`), compose `security.EgressTransport` on its `http.Client` if it can dial off-host, and return it from its own `case` in `go-server/internal/backend/factory.go`.

## 4. Test the factory and config

Add a test in `go-server/internal/backend/factory_test.go`:

```go
func TestNew_LMStudio(t *testing.T) {
	t.Setenv("RIGRUN_MODEL_BACKEND", "lmstudio")
	cfg := ConfigFromEnv()
	assert.Equal(t, BackendLMStudio, cfg.Type)
	assert.Equal(t, "http://127.0.0.1:1234", cfg.BaseURL)
	b, err := New(cfg)
	require.NoError(t, err)
	require.NotNil(t, b)
}
```

Verify from `go-server/`:

```bash
go test ./internal/backend
```
