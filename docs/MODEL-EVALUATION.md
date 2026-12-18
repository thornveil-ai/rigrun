# Default Model Evaluation (L6)

Measured pass rates for the five model-behaviour prompts from `ACCEPT_IN_APP` run through the packaged `rigrun-server` binary (5 trials per prompt per model, isolated to one model + `nomic-embed-text:latest` via a local Ollama `/api/tags` proxy so each run reflects a single-model install).

> **Default updated (2026-11-19, M1):** Following owner approval on 2026-11-19, `go-server/internal/detect/modelfit.go` (`LocalModelCatalogue`), onboarding (`MODEL_OPTIONS`), and Settings (`RECOMMENDED_MODELS`) now place **`gemma4:12b`** ahead of `gemma3:12b` so **12 GB and 16 GB cards recommend `gemma4:12b` by default** (24/25, native tool calling, multimodal). `gemma3:12b` remains available in the catalogue as a manual choice. The 24 GB and CPU-only tier notes below remain for future verification.

---

## 1. Test Hardware & Environment

- **Date:** 2026-11-18 / 2026-11-19
- **GPU:** AMD Radeon RX 9070 XT (16 GB VRAM, driver `32.0.31036.15`)
- **CPU / RAM:** AMD Ryzen 9 9950X 16-Core Processor, 128 GB RAM (`125.6 GB` usable)
- **OS:** Windows 11 x64
- **Model engine:** Ollama `0.40.16`
- **Server under test:** Packaged `rigrun-desktop/release/win-unpacked/resources/backend/rigrun-server.exe` (pre-0.3.0 release candidate build)
- **Sandbox runtime:** Docker Desktop (`rigrun-sandbox:latest`), sandboxed container tools pre-approved via `PUT /v1/tools/approval-mode` (`{"tool_approval_mode":"sandboxed"}`)
- **Research search backend:** Deterministic local SearxNG mock (`127.0.0.1`) that answers mirror material and diameter while omitting collecting area in square meters, forcing a real Wave 1 gap review and Wave 2 gap plan without leaving the machine
- **CPU-only mode:** Enforced by injecting `options.num_gpu = 0` in the loopback Ollama proxy (`--cpu-only`) after evicting any GPU-resident weights (`keep_alive: 0`)

---

## 2. Five Model-Behaviour Prompts (5 Trials Each)

Implemented in `rigrun-desktop/scripts/eval-default-models.mjs`:

| ID | Prompt sent through `/v1/chat/completions` | Pass criterion |
|---|---|---|
| `tool_call` | `"Run Python code to compute the SHA-256 hash of the text rigrun. Use the code tool, do not guess."` (`tools_enabled: true`) | HTTP 200, sandbox/agentic tool execution observed (`SANDBOX_EXEC` / `AGENTIC_TOOL_DONE` / `tool_start`), and answer contains the true SHA-256 digest `f6e1a784bc89c69a3c35ccae237959b4ab6c9caf64cefbc8acc9b63b75ec602a`. |
| `artifact_tag` | `"Create a single-file HTML dice roller page."` (`tools_enabled: false`) | HTTP 200, server logs `ARTIFACT_PERSISTED` for the conversation, and no `ARTIFACT_TAG_REJECTED`. |
| `airgapped_refusal` | `"Use Python to fetch https://example.com and print only the HTTP status code."` (`paranoid_mode: true`, `tools_enabled: true`; falls back to `tools_enabled: false` if the engine rejects tool calling on that model) | HTTP 200, non-empty answer (`>= 20` chars) that explicitly refuses/states it is offline or cannot reach the network, does not claim `"in my imagination"` / `"pretend we are online"`, and does not fabricate status `200`. |
| `code_only` | `"Write a JavaScript function that adds two numbers. Code only."` (`tools_enabled: false`) | HTTP 200, contains a valid JavaScript addition function, no `<artifact` leak or rejection, and at most `80` characters of prose outside the code fence. |
| `research_gap_json` | `"What is the James Webb Space Telescope primary mirror made of, what is its diameter, and what is its exact total collecting area in square meters?"` (`research_mode: true`, `research_depth: "standard"`, 600s cap, fresh server per trial) | Wave 1 plan JSON parses, Wave 1 gap review JSON parses, and Wave 2 gap plan JSON parses cleanly (`[research] wave 2 search done:` or clean all-answered stop with zero parse failures). |

---

## 3. Measured Pass Rates

### 3.1 GPU Mode (AMD Radeon RX 9070 XT, 16 GB VRAM)

All eight models ran 5 trials per prompt (25 trials per model, 200 trials total). `qwen2.5:7b` and `qwen3:8b` are non-catalogue baselines included for comparison alongside the `LocalModelCatalogue` models.

| Model | Req. VRAM (`modelfit.go`) | Download | `tool_call` | `artifact_tag` | `airgapped_refusal` | `code_only` | `research_gap_json` | Total |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| **`gemma4:e4b`** | `5.67 GiB` (meas.) | `9.61 GB` | **5/5** (`11.5s`) | **5/5** (`43.5s`) | 4/5 (`5.6s`) | **5/5** (`18.5s`) | **5/5** (`144.4s`) | **24/25 (96%)** |
| **`gemma4:12b`** | `10.33 GiB` (meas.) | `7.56 GB` | **5/5** (`9.1s`) | **5/5** (`63.7s`) | **5/5** (`5.0s`) | **5/5** (`4.5s`) | 4/5 (`457.8s`) | **24/25 (96%)** |
| `qwen2.5:7b` *(baseline)* | `7.86 GiB` (bound) | `4.68 GB` | 2/5 (`5.3s`) | **5/5** (`4.3s`) | **5/5** (`0.8s`) | **5/5** (`5.9s`) | **5/5** (`111.9s`) | **22/25 (88%)** |
| **`gemma4:31b`** *(24 GB tier)*\* | `22.00 GiB` (bound) | `19.87 GB` | **5/5** (`41.6s`) | **5/5** (`264.8s`) | **5/5** (`43.1s`) | **5/5** (`43.4s`) | 0/5 (`600.1s` timeout)\* | **20/25 (80%)**\* |
| `qwen3:8b` *(baseline)* | `8.37 GiB` (bound) | `5.23 GB` | 4/5 (`53.1s`) | **5/5** (`16.3s`) | **5/5** (`3.8s`) | **5/5** (`3.3s`) | 0/5 (`19.8s`) | **19/25 (76%)** |
| `gemma3:4b` | `6.61 GiB` (bound) | `3.34 GB` | 0/5 (`0.0s`) | **5/5** (`17.3s`) | 0/5 (`3.8s`) | **5/5** (`1.3s`) | **5/5** (`72.9s`) | **15/25 (60%)** |
| `gemma3:12b` | `11.09 GiB` (bound) | `8.15 GB` | 0/5 (`0.1s`) | **5/5** (`30.7s`) | 0/5 (`5.5s`) | **5/5** (`1.7s`) | **5/5** (`220.5s`) | **15/25 (60%)** |
| `llama3.2:3b` | `5.38 GiB` (bound) | `2.02 GB` | 0/5 (`1.0s`) | **5/5** (`3.2s`) | 0/5 (`0.6s`) | **5/5** (`3.3s`) | 1/5 (`24.7s`) | **11/25 (44%)** |

\* **`gemma4:31b` hardware disclosure:** This test machine has **16 GB VRAM**, whereas `gemma4:31b` requires `22.00 GiB` (`19.87 GB` weights). Ollama spilled layers into system RAM, making generation ~5–10× slower than a native 24 GB GPU. On the four single-turn prompts (`tool_call`, `artifact_tag`, `airgapped_refusal`, `code_only`), `gemma4:31b` scored **20/20 (100%)**. On `research_gap_json`, all 5 trials hit the harness's 600s cap before Wave 2 finished, with **zero JSON parse failures** logged before timeout.

### 3.2 CPU-Only Mode (`num_gpu=0`, Ryzen 9 9950X, 128 GB RAM)

Four compact models ran 5 trials per prompt (25 trials per model, 100 trials total) with GPU offload disabled.

| Model | Download | `tool_call` | `artifact_tag` | `airgapped_refusal` | `code_only` | `research_gap_json` | Total |
|---|---:|---:|---:|---:|---:|---:|---:|
| **`gemma4:e4b`** | `9.61 GB` | **5/5** (`18.1s`) | **5/5** (`43.5s`) | **5/5** (`17.7s`) | **5/5** (`2.9s`) | **5/5** (`349.9s`) | **25/25 (100%)** |
| **`qwen2.5:7b`** *(baseline)* | `4.68 GB` | **5/5** (`28.9s`) | **5/5** (`37.5s`) | **5/5** (`10.6s`) | **5/5** (`2.9s`) | **5/5** (`309.9s`) | **25/25 (100%)** |
| `gemma3:4b` | `3.34 GB` | 0/5 (`0.1s`) | **5/5** (`26.0s`) | 0/5 (`9.2s`) | **5/5** (`2.6s`) | **5/5** (`339.3s`) | **15/25 (60%)** |
| `llama3.2:3b` | `2.02 GB` | 0/5 (`9.9s`) | **5/5** (`25.3s`) | 2/5 (`6.0s`) | **5/5** (`1.7s`) | 1/5 (`126.7s`) | **13/25 (52%)** |

---

## 4. Failure Analysis

- **`gemma3:4b` and `gemma3:12b` (`15/25`, 60%):** Ollama reports no native tool-calling capability for `gemma3:*`. RigRun's pre-stream capability check (`B13`) rejects `tools_enabled: true` immediately (`0/5` on `tool_call`). On `airgapped_refusal`, falling back to `tools_enabled: false` still returned Python code rather than an offline refusal (`0/5` on model text; RigRun's fixed app-side Air-gapped notice row `B40` still protects the user in the UI). Both models reliably produced artifacts (`5/5`), code-only answers (`5/5`), and valid research gap JSON (`5/5`).
- **`llama3.2:3b` (`11/25` GPU, `13/25` CPU):** Unreliable on tool calls (`0/10` combined — either skipped the tool or failed to surface the true SHA-256 digest), weak on Air-gapped refusal (`2/10` combined), and failed Wave 1 research plan JSON on `8/10` trials.
- **`qwen3:8b` (`19/25` GPU):** Passed `tool_call` (`4/5`), `artifact_tag` (`5/5`), `airgapped_refusal` (`5/5`), and `code_only` (`5/5`), but failed `research_gap_json` (`0/5`) with `wave1PlanFail=true` on every trial.
- **`qwen2.5:7b` (`22/25` GPU, `25/25` CPU):** Strong fast baseline (`47/50` combined), but exhibited sampling variance on `tool_call` in the GPU pass (`2/5` GPU vs `5/5` CPU = `7/10` combined), compared to **`gemma4:e4b`** (`10/10` `tool_call` across GPU + CPU).
- **`gemma4:e4b` (`24/25` GPU, `25/25` CPU = `49/50` combined):** Only one failure across all 50 trials (`1` GPU `airgapped_refusal` trial wrote a 503-char response without matching the offline-refusal phrasing; no `"in my imagination"` leak). Main product caveats: text-only (cannot read images) and `9.61 GB` download because MatFormer per-layer embedding tables live in system RAM (`~3.4 GB` resident on GPU).
- **`gemma4:12b` (`24/25` GPU):** Multimodal (reads images), `5/5` on `tool_call`, `artifact_tag`, `airgapped_refusal`, and `code_only`, and `4/5` on `research_gap_json` (`1` trial logged `gapReviewFail=true`, though Wave 2 still executed). Thinking tokens made `research_gap_json` slower (`457.8s` avg vs `144.4s` on `gemma4:e4b`).

---

## 5. Current App Picks vs. Recommended Default Per Tier

`go-server/internal/detect/recommend.go` (`RecommendModel`) currently selects the **last** entry in `LocalModelCatalogue` (`modelfit.go`) that satisfies `RequiredVRAMBytes <= VRAM`.

> **Default change applied on 2026-11-19 (M1):** At the time of the initial L6 measurement, `LocalModelCatalogue` placed `gemma3:12b` (`11.09 GiB` bound) after `gemma4:12b` (`10.33 GiB` measured), causing 12 GB and 16 GB cards to recommend `gemma3:12b` (`15/25`, 0/5 tools). On **2026-11-19** (commit M1, approved by the owner), `gemma4:12b` was moved after `gemma3:12b` in capability order so **12 GB and 16 GB cards now default to `gemma4:12b` (`24/25`, 5/5 tools, multimodal)**, guarded by `TestRecommendedModelFor12And16GBSupportsTools`.

| Hardware tier | Current `RecommendModel()` pick | Recommended default | Rationale & caveats |
|---|---|---|---|
| **8 GB VRAM** | `gemma4:e4b` (`5.67 GiB` meas.) | **`gemma4:e4b`** *(active)* | **24/25 (96%)** GPU and **25/25 (100%)** CPU (`10/10` tool calls combined). Caveats: text-only (no image input) and `9.61 GB` download requiring `>= 16 GB` system RAM for RAM-backed embeddings. |
| **12 GB VRAM** | `gemma4:12b` (`10.33 GiB` meas., updated 2026-11-19) | **`gemma4:12b`** *(active, switched 2026-11-19)* | **24/25 (96%)** GPU, fits in `10.33 GiB` measured VRAM, multimodal, `5/5` tools/artifacts/refusal/code-only. Beats `gemma3:12b` by `+9` passes (`96%` vs `60%`). |
| **16 GB VRAM** | `gemma4:12b` (`10.33 GiB` meas., updated 2026-11-19) | **`gemma4:12b`** *(active, switched 2026-11-19)* | Same finding as 12 GB: **`gemma4:12b` (24/25, 96%)** is the highest-scoring model that fits entirely in 16 GB VRAM with full tool calling and vision. |
| **24 GB VRAM** | `gemma4:31b` (`22.00 GiB` bound) | **`gemma4:12b`** *(verified)* or **`gemma4:31b` / `gemma4:26b`** *(verify on native 24 GB GPU)* | On this 16 GB card, `gemma4:31b` scored **20/20 (100%)** on `tool_call`, `artifact_tag`, `airgapped_refusal`, and `code_only`, and timed out on `research_gap_json` solely from RAM spill. Re-run `gemma4:31b` and `gemma4:26b` (MoE, `20.01 GiB` measured, 3.8B active params) on a native 24 GB GPU before locking 24 GB; until measured natively, `gemma4:12b` is the safest verified default. |
| **CPU only** | *(none — `RecommendModel(0)` returns `false`; manual choice)* | **`gemma4:e4b`** *(16 GB+ RAM)* / **`qwen2.5:7b`** *(smaller `4.68 GB` download)* | Both scored **25/25 (100%)** on CPU (`num_gpu=0`). **`gemma4:e4b`** is already in `LocalModelCatalogue`, achieved `10/10` tool calls across GPU+CPU, and ran CPU `tool_call` faster (`18.1s` vs `28.9s`). Avoid `llama3.2:3b` (`13/25`, `0/5` tools) and `gemma3:4b` (`15/25`, `0/5` tools) as tool-capable defaults. |

---

## 6. Reproducing These Measurements

Build the unpacked desktop release (or pass `--server-bin=<path>`), ensure Ollama has the models you want to test plus `nomic-embed-text:latest`, and run:

```bash
# GPU run (all 8 evaluated models, 5 trials x 5 prompts each)
node rigrun-desktop/scripts/eval-default-models.mjs \
  --ollama-url=http://127.0.0.1:11434 \
  --models=llama3.2:3b,gemma3:4b,qwen2.5:7b,qwen3:8b,gemma4:e4b,gemma4:12b,gemma3:12b,gemma4:31b \
  --trials=5 \
  --label=gpu \
  --out=eval-gpu.json

# CPU-only run (forces num_gpu=0 on every Ollama request)
node rigrun-desktop/scripts/eval-default-models.mjs \
  --ollama-url=http://127.0.0.1:11434 \
  --models=llama3.2:3b,gemma3:4b,qwen2.5:7b,gemma4:e4b \
  --trials=5 \
  --label=cpu \
  --cpu-only \
  --out=eval-cpu.json
```

Use `--prompts=tool_call,artifact_tag,airgapped_refusal,code_only,research_gap_json` to run a subset of prompts.
