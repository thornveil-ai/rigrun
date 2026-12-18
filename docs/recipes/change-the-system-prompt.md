# Recipe: Change the System Prompt

How to edit the assistant's identity and behavioral rules across model sizes without breaking small-model token budgets or skill/artifact injection.

## 1. Edit the four prompt branches in `go-server/internal/server/server.go`

RigRun selects a system prompt by model size and reasoning capability inside `go-server/internal/server/server.go`:

1. **`reasoningSystemPrompt(effort string)`** (`server.go`, around line 2645): used when `llm.EmitsReasoningTokens(model)` is true (thinking models).
2. **`injectIdentityForModel` — `sizeB >= 1 && sizeB <= 3`** (`server.go`, around line 2712): ultra-compact prompt for 1B–3B local models.
   - **Important:** `TestInjectIdentityForModel_SmallModelMinimalPrompt` in `go-server/internal/server/skills_injection_test.go` enforces `len(prompt) < 500` characters on this branch so tiny context windows are not swamped.
3. **`injectIdentityForModel` — `sizeB >= 4 && sizeB <= 8`** (`server.go`, around line 2726): medium local models (such as `gemma3:4b` and `qwen2.5:7b`).
4. **`injectIdentityForModel` — `default`** (`server.go`, around line 2762): models above 8B (`gemma3:12b`, `gemma4:*`, and cloud models).

Keep the general-assistant opening sentence ahead of optional file skills (`injectSkillSystemPrompt` in `go-server/internal/server/server.go`), and keep Air-gapped tool rules in `GenerateToolSystemPromptWithAirGap` (`go-server/internal/tools/ollama.go`).

## 2. Update or add prompt assertions

Edit `go-server/internal/server/skills_injection_test.go` (for identity and skills ordering) or `go-server/internal/tools/ollama_test.go` (for tool-loop instructions) if you change identity strings such as `"RigRun"` or `"Thornveil LLC"` that existing unit tests assert on.

## 3. Verify and rebuild the server binary

From `go-server/`:

```bash
go test ./internal/server -run "TestInjectIdentity|TestIdentityAndSkills"
```

Then rebuild the bundled backend from `rigrun-desktop/` so the desktop app picks up the new prompt:

```bash
npm run build:backend:win   # or build:backend:mac / build:backend:linux
```
