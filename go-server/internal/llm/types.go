// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Package ollama provides the HTTP client for communicating with Ollama API.
package llm

import (
	"context"
	"fmt"
	"strings"
	"time"
)

// REQUEST TYPES

// Message represents a chat message in the conversation.
type Message struct {
	Role      string     `json:"role"`                 // "user", "assistant", "system", "tool"
	Content   string     `json:"content"`              // The message content
	Images    []string   `json:"images,omitempty"`     // Base64-encoded image data for vision models
	Thinking  string     `json:"thinking,omitempty"`   // Native thinking content (deepseek-r1, gemma4, etc.)
	ToolCalls []ToolCall `json:"tool_calls,omitempty"` // Tool calls requested by assistant
}

// ToolCall represents a tool invocation from the model.
type ToolCall struct {
	Function ToolFunction `json:"function"`
}

// ToolFunction contains the function name and arguments.
type ToolFunction struct {
	Name      string                 `json:"name"`
	Arguments map[string]interface{} `json:"arguments"`
}

// ChatRequest is the request body for /api/chat endpoint.
type ChatRequest struct {
	Model     string    `json:"model"`                // Model name (e.g., "gemma4:26b")
	Messages  []Message `json:"messages"`             // Conversation history
	Stream    bool      `json:"stream"`               // Enable streaming (default: true)
	Format    string    `json:"format,omitempty"`     // Response format (e.g., "json")
	Options   *Options  `json:"options,omitempty"`    // Model parameters
	Template  string    `json:"template,omitempty"`   // Custom prompt template
	Context   []int     `json:"context,omitempty"`    // Previous context for continuations
	Tools     []Tool    `json:"tools,omitempty"`      // Available tools for function calling
	Think     *bool     `json:"think,omitempty"`      // Enable native thinking (deepseek-r1, gemma4, etc.) — pointer to distinguish false from unset
	KeepAlive string    `json:"keep_alive,omitempty"` // How long to keep model in VRAM (e.g., "5m", "0" to unload immediately)
}

// Tool represents a tool definition for function calling.
type Tool struct {
	Type     string     `json:"type"`     // Always "function"
	Function ToolSchema `json:"function"` // Function definition
}

// ToolSchema defines a tool's interface.
type ToolSchema struct {
	Name        string         `json:"name"`
	Description string         `json:"description"`
	Parameters  ToolParameters `json:"parameters"`
}

// ToolParameters defines the parameters schema for a tool.
type ToolParameters struct {
	Type       string                  `json:"type"` // "object"
	Properties map[string]ToolProperty `json:"properties"`
	Required   []string                `json:"required,omitempty"`
}

// ToolProperty defines a single parameter property using JSON Schema.
type ToolProperty struct {
	Type        string   `json:"type"`
	Description string   `json:"description"`
	Enum        []string `json:"enum,omitempty"`    // Allowed values for string type
	Default     any      `json:"default,omitempty"` // Default value for the parameter
}

// Options contains model parameters for inference.
type Options struct {
	// Sampling parameters
	Temperature      float64 `json:"temperature,omitempty"`       // 0.0-2.0, default 0.8
	TopK             int     `json:"top_k,omitempty"`             // Default 40
	TopP             float64 `json:"top_p,omitempty"`             // 0.0-1.0, default 0.9
	RepeatPenalty    float64 `json:"repeat_penalty,omitempty"`    // Default 1.1
	PresencePenalty  float64 `json:"presence_penalty,omitempty"`  // Default 0.0
	FrequencyPenalty float64 `json:"frequency_penalty,omitempty"` // Default 0.0

	// Context parameters
	NumCtx     int `json:"num_ctx,omitempty"`     // Context window size, default 2048
	NumPredict int `json:"num_predict,omitempty"` // Max tokens to generate, -1 for unlimited

	// Performance parameters
	NumGPU    int `json:"num_gpu,omitempty"`    // Number of GPU layers to use
	NumThread int `json:"num_thread,omitempty"` // Number of threads for inference
	NumBatch  int `json:"num_batch,omitempty"`  // Batch size for prompt processing

	// Stopping
	Stop []string `json:"stop,omitempty"` // Stop sequences

	// Seed for reproducibility
	Seed int `json:"seed,omitempty"` // Random seed

	// DisableThinking disables reasoning/thinking mode for models like Gemma 4.
	// Maps to reasoning_format: "none" in the OpenAI-compatible API.
	DisableThinking bool `json:"disable_thinking,omitempty"`

	// EnableLogprobs requests per-token log probabilities for entropy monitoring.
	EnableLogprobs bool `json:"enable_logprobs,omitempty"`
}

// GenerateRequest is the request body for /api/generate endpoint.
type GenerateRequest struct {
	Model     string   `json:"model"`
	Prompt    string   `json:"prompt"`
	Stream    bool     `json:"stream"`
	System    string   `json:"system,omitempty"`
	Options   *Options `json:"options,omitempty"`
	Context   []int    `json:"context,omitempty"`
	Raw       bool     `json:"raw,omitempty"`
	KeepAlive string   `json:"keep_alive,omitempty"` // How long to keep model in VRAM (e.g., "5m", "0" to unload)
}

// CreateModelRequest is the request body for /api/create endpoint.
// Used to register fine-tuned models with Ollama.
type CreateModelRequest struct {
	Name      string `json:"name"`               // Target model name (e.g., "rigrun-elite:v1")
	Modelfile string `json:"modelfile"`          // Modelfile content
	Stream    bool   `json:"stream"`             // Stream progress events
	Path      string `json:"path,omitempty"`     // Path to GGUF file (alternative to FROM in modelfile)
	Quantize  string `json:"quantize,omitempty"` // Quantization level (e.g., "q4_k_m")
}

// EmbeddingRequest is the request body for /api/embeddings endpoint.
type EmbeddingRequest struct {
	Model  string `json:"model"`
	Prompt string `json:"prompt"`
}

// RESPONSE TYPES

// ChatResponse is the response from /api/chat endpoint.
type ChatResponse struct {
	Model              string    `json:"model"`
	CreatedAt          time.Time `json:"created_at"`
	Message            Message   `json:"message"`
	Done               bool      `json:"done"`
	DoneReason         string    `json:"done_reason,omitempty"`
	Context            []int     `json:"context,omitempty"`
	TotalDuration      int64     `json:"total_duration,omitempty"`       // nanoseconds
	LoadDuration       int64     `json:"load_duration,omitempty"`        // nanoseconds
	PromptEvalCount    int       `json:"prompt_eval_count,omitempty"`    // number of tokens in prompt
	PromptEvalDuration int64     `json:"prompt_eval_duration,omitempty"` // nanoseconds
	EvalCount          int       `json:"eval_count,omitempty"`           // number of tokens generated
	EvalDuration       int64     `json:"eval_duration,omitempty"`        // nanoseconds
}

// GenerateResponse is the response from /api/generate endpoint.
type GenerateResponse struct {
	Model              string    `json:"model"`
	CreatedAt          time.Time `json:"created_at"`
	Response           string    `json:"response"`
	Done               bool      `json:"done"`
	DoneReason         string    `json:"done_reason,omitempty"`
	Context            []int     `json:"context,omitempty"`
	TotalDuration      int64     `json:"total_duration,omitempty"`
	LoadDuration       int64     `json:"load_duration,omitempty"`
	PromptEvalCount    int       `json:"prompt_eval_count,omitempty"`
	PromptEvalDuration int64     `json:"prompt_eval_duration,omitempty"`
	EvalCount          int       `json:"eval_count,omitempty"`
	EvalDuration       int64     `json:"eval_duration,omitempty"`
}

// EmbeddingResponse is the response from /api/embeddings endpoint.
type EmbeddingResponse struct {
	Embedding []float64 `json:"embedding"`
}

// MODEL TYPES

// ModelInfo contains information about a model.
type ModelInfo struct {
	Name       string       `json:"name"`
	ModifiedAt time.Time    `json:"modified_at"`
	Size       int64        `json:"size"`
	Digest     string       `json:"digest"`
	// P0-982: `,omitempty` on a struct never omits. Dropping it is
	// byte-identical; see httputil.NullableTime.
	Details ModelDetails `json:"details"`
}

// ModelDetails contains detailed information about a model.
type ModelDetails struct {
	Format            string   `json:"format"`
	Family            string   `json:"family"`
	Families          []string `json:"families"`
	ParameterSize     string   `json:"parameter_size"`
	QuantizationLevel string   `json:"quantization_level"`
}

// ListModelsResponse is the response from /api/tags endpoint.
type ListModelsResponse struct {
	Models []ModelInfo `json:"models"`
}

// ShowModelRequest is the request for /api/show endpoint.
type ShowModelRequest struct {
	Name string `json:"name"`
}

// ShowModelResponse is the response from /api/show endpoint.
type ShowModelResponse struct {
	License    string       `json:"license"`
	Modelfile  string       `json:"modelfile"`
	Parameters string       `json:"parameters"`
	Template   string       `json:"template"`
	Details    ModelDetails `json:"details"`
	// Capabilities is what the ENGINE says the installed model can do.
	//
	// FINISH.md P1-2687. This endpoint has always returned it -- for the
	// models on the author's disk, [completion vision audio tools thinking] --
	// and this struct declared five fields, none of them this one, so the one
	// fact a hand-maintained prefix table can never keep up with was fetched
	// and thrown away on every call.
	//
	// IT IS NOT AN ORACLE, AND THAT IS WHY EngineCapability BELOW IS THE ONLY
	// READER. /api/show reports the model CARD's claim, not behaviour: it
	// claims `vision` for gemma4:e4b, which was measured blind four times
	// (P0-2765 / P1-2683) and is why textOnlyModelPrefixes carries an explicit
	// entry for it. So the tables are asked FIRST and this is consulted only
	// where they answer "unknown" -- a strictly better derivation for the
	// uncatalogued tail, never an override of a measurement.
	//
	// An engine with no per-model show endpoint (llama.cpp) leaves this empty,
	// which EngineCapability reports as "not known" rather than as "no".
	Capabilities []string `json:"capabilities"`
}

// PullRequest is the request body for /api/pull endpoint.
type PullRequest struct {
	Name   string `json:"name"`             // Model name to pull (e.g., "gemma4:26b")
	Stream bool   `json:"stream,omitempty"` // Enable streaming progress (default: true)
}

// PullProgress represents a progress update from /api/pull streaming endpoint.
type PullProgress struct {
	Status    string `json:"status"`              // "pulling manifest", "downloading <digest>", "verifying sha256", "writing manifest", "success"
	Digest    string `json:"digest,omitempty"`    // Layer digest being downloaded
	Total     int64  `json:"total,omitempty"`     // Total bytes for current layer
	Completed int64  `json:"completed,omitempty"` // Bytes completed for current layer
	// Error is the engine's own reason, and it is the field this struct did
	// not have.
	//
	// FINISH.md P0-2700. Ollama reports a manifest failure with HTTP 200 and
	// the error INSIDE the stream -- `{"error":"pull model manifest: Get
	// \"https://registry.ollama.ai/...\": dial tcp: lookup
	// registry.ollama.ai: no such host"}` -- so client.go's status-code branch
	// never fires. With no field here the decoder dropped the key, the
	// callback emitted `status:""`, the loop reached io.EOF and returned nil,
	// and the handler wrote its own `{"status":"success"}` over a download
	// that had not happened. The error text never left the building.
	Error string `json:"error,omitempty"`
}

// DeleteRequest is the request body for /api/delete endpoint.
type DeleteRequest struct {
	Name string `json:"name"` // Model name to delete
}

// RunningModelsResponse is the response from /api/ps endpoint.
type RunningModelsResponse struct {
	Models []RunningModel `json:"models"`
}

// RunningModel represents a currently loaded model in Ollama.
type RunningModel struct {
	Name      string    `json:"name"`
	Model     string    `json:"model"`
	Size      int64     `json:"size"`
	Digest    string    `json:"digest"`
	ExpiresAt time.Time `json:"expires_at"`
	SizeVRAM  int64     `json:"size_vram"`
	// ContextLength is the num_ctx the runtime loaded this model at. Ollama
	// 0.34 reports it in GET /api/ps and this struct was dropping it.
	//
	// P0-237: a footprint reading is not reproducible without the context it
	// was taken at. P3-387 measured under 0.4 GB of movement across a 12x
	// sweep, so it is not a term in the fit rule — but a recorded observation
	// that cannot say what it was an observation OF is the thing that row is
	// about.
	ContextLength int `json:"context_length,omitempty"`
}

// STREAMING TYPES

// StreamChunk represents a single chunk from streaming response.
type StreamChunk struct {
	// Content from this chunk (for chat: message.content, for generate: response)
	Content string

	// Thinking from this chunk (native thinking models: message.thinking)
	Thinking string

	// Tool calls requested by the model (populated when model wants to call tools)
	ToolCalls []ToolCall

	// Timing information (only populated on final chunk)
	Done               bool
	DoneReason         string
	TotalDuration      time.Duration
	LoadDuration       time.Duration
	PromptEvalDuration time.Duration
	EvalDuration       time.Duration

	// Token counts (only populated on final chunk)
	PromptTokens     int
	CompletionTokens int

	// Model information
	Model string

	// Token-level logprob for entropy monitoring (negative log probability).
	// Only populated when logprobs are requested.
	Logprob *float64

	// Error if any occurred during streaming
	Error error
}

// ERROR TYPES

// OllamaError represents an error from the Ollama API.
type OllamaError struct {
	Error string `json:"error"`
}

// HELPER METHODS

// NewUserMessage creates a new user message.
func NewUserMessage(content string) Message {
	return Message{Role: "user", Content: content}
}

// NewAssistantMessage creates a new assistant message.
func NewAssistantMessage(content string) Message {
	return Message{Role: "assistant", Content: content}
}

// NewSystemMessage creates a new system message.
func NewSystemMessage(content string) Message {
	return Message{Role: "system", Content: content}
}

// NewToolResultMessage creates a tool result message.
func NewToolResultMessage(content string) Message {
	return Message{Role: "tool", Content: content}
}

// NewAssistantMessageWithTools creates an assistant message with tool calls.
func NewAssistantMessageWithTools(content string, toolCalls []ToolCall) Message {
	return Message{
		Role:      "assistant",
		Content:   content,
		ToolCalls: toolCalls,
	}
}

// NewUserMessageWithImages creates a new user message with base64-encoded images.
// Images should be raw base64 strings (no data URI prefix) for Ollama's API.
func NewUserMessageWithImages(content string, images []string) Message {
	return Message{Role: "user", Content: content, Images: images}
}

// HasToolCalls returns true if the message contains tool calls.
func (m *Message) HasToolCalls() bool {
	return len(m.ToolCalls) > 0
}

// HasImages returns true if the message contains image data.
func (m *Message) HasImages() bool {
	return len(m.Images) > 0
}

// TokensPerSecond calculates the generation speed from a response.
func (r *ChatResponse) TokensPerSecond() float64 {
	if r.EvalDuration == 0 {
		return 0
	}
	seconds := float64(r.EvalDuration) / 1e9
	return float64(r.EvalCount) / seconds
}

// TTFT returns the time to first token (prompt evaluation time).
func (r *ChatResponse) TTFT() time.Duration {
	return time.Duration(r.PromptEvalDuration)
}

// TotalTime returns the total generation time.
func (r *ChatResponse) TotalTime() time.Duration {
	return time.Duration(r.TotalDuration)
}

// FormatSize formats the model size in human-readable form.
func (m *ModelInfo) FormatSize() string {
	const (
		KB = 1024
		MB = KB * 1024
		GB = MB * 1024
	)

	switch {
	case m.Size >= GB:
		return formatFloat(float64(m.Size)/GB) + " GB"
	case m.Size >= MB:
		return formatFloat(float64(m.Size)/MB) + " MB"
	case m.Size >= KB:
		return formatFloat(float64(m.Size)/KB) + " KB"
	default:
		return formatFloat(float64(m.Size)) + " B"
	}
}

func formatFloat(f float64) string {
	if f == float64(int64(f)) {
		return fmt.Sprintf("%d", int64(f))
	}
	return fmt.Sprintf("%.1f", f)
}

// thinkingModelPrefixes lists model name prefixes that support native thinking
// via the Ollama `think: true` API. These models emit <think> tags internally
// and Ollama separates them into message.thinking vs message.content fields.
var thinkingModelPrefixes = []string{
	"deepseek-r1",
	"gemma4",
	"qwq",
	"phi4-mini-reasoning",
	"phi4-reasoning",
	"magistral",
}

// IsThinkingCapableModel returns true if the model supports native thinking
// via Ollama's `think: true` parameter. These models produce separate
// thinking and content streams without needing a simulated two-round approach.
func IsThinkingCapableModel(model string) bool {
	// P3-2688: the table behind this has three answers and this signature has
	// two, which is correct HERE -- the five callers are deciding whether to
	// send Ollama `think: true`, and an uncatalogued model must not be guessed
	// into a parameter Ollama will reject. ThinkingSupport keeps the third
	// answer for the capabilities endpoint, which is publishing a claim rather
	// than gating a call. One table, two readers, no second copy.
	supported, _ := ThinkingSupport(model)
	return supported
}

// reasoningTokenModels lists model families that emit chain-of-thought tokens
// which COUNT AGAINST the generation budget.
//
// This is deliberately separate from thinkingModelPrefixes. That list gates
// Ollama's `think:true` routing; this one answers a different question — "will
// this model burn my num_predict on thinking before it emits any answer?" —
// and the answer is yes for any reasoning model regardless of which backend
// serves it or whether a reasoning parser is attached.
//
// Getting this wrong is silent and expensive. A structured-output call to
// Nemotron 3 Super with num_predict=768 spent ~2900 characters on reasoning
// and returned 25 characters of JSON:
//
//	content: '{\n  "title": "Solid-State'
//
// Truncated mid-string, strict json.Unmarshal fails, and the caller falls back
// to a canned template — producing a "research plan" of nonsense queries built
// from the raw user text. Nothing logs as broken; the output is just garbage.
//
// Matched by SUBSTRING, not prefix: served model names vary widely for the
// same weights ("nemotron-3-super", "NVIDIA-Nemotron-3-Super-120B-A12B-NVFP4",
// "local/nemotron-3"), and a prefix match catches none of the latter two.
var reasoningTokenModels = []string{
	"nemotron",
	"deepseek-r1",
	"deepseek-v3",
	"qwq",
	"phi4-reasoning",
	"phi4-mini-reasoning",
	"magistral",
	"gemma4",
	"gpt-oss",
	"minimax-m2",
	"glm-4.5",
	"glm-4.7",
	"kimi-k2",
	"olmo3",
	"seed-oss",
}

// EmitsReasoningTokens reports whether a model spends generation budget on
// chain-of-thought before producing its answer.
//
// Callers that impose a num_predict / max_tokens cap on a STRUCTURED output
// (JSON plans, classifications, tool arguments) must add headroom when this
// returns true, or the structured payload gets truncated mid-token.
func EmitsReasoningTokens(model string) bool {
	lower := strings.ToLower(model)
	if strings.Contains(lower, "embedding") {
		return false
	}
	for _, family := range reasoningTokenModels {
		if strings.Contains(lower, family) {
			return true
		}
	}
	return false
}

// VISION SUPPORT -- THE ONE TABLE.
//
// FINISH.md P0-280. Four tables in this repo answered "can this local model
// see", and no two agreed:
//
//	1. router.DefaultCapabilityMatrix -- keyed by TIER, not by model. Its
//	   TierLocal row hardcoded ModelName "llama-3-8b" (a tag this product has
//	   never shipped) with SupportsVision:false, and never consulted an
//	   installed model. The one request-time reader called it with the literal
//	   router.TierLocal, so `!caps.SupportsVision` was a compile-time-constant
//	   true and EVERY image was refused on the local tier.
//	2. llm.visionModelPrefixes -- this list, which knew about llava and
//	   friends and nothing about the models RigRun actually recommends.
//	3. model.ModelCapabilities -- an exact-tag map marking gemma4:e4b/26b/31b
//	   vision-capable, with ZERO production callers. DELETED under P2-2685;
//	   see below.
//	4. internal/detect/modelfit.go -- the download catalog the USER reads,
//	   which states multimodality in a free-text Description ("Google --
//	   multimodal (sees images)") that no code can consult.
//
// This is P3-389's five-fit-rules shape in a second surface, so the fix is the
// same: one authority, and the other tables derive from it or are deleted.
// The router's tier row no longer pretends to name a model.
//
// Table 3 took the OTHER branch, at P2-2685. P0-280 rewired it rather than
// deleting it -- GetModelCapability began overwriting SupportsVision from
// here -- which left a map literal still carrying hand-written vision values
// that the accessor discarded, readable by anyone who indexed the map
// directly, and still called by nothing. go-server/internal/model/
// capabilities.go and its test are gone; the values it contributed to the two
// lists below are recorded beside those entries so the provenance survives
// the file. Table 4 is table 3's remaining shape and is P2-2686.
//
// THERE IS NO FALLBACK. An unlisted model is UNKNOWN, which is a third answer
// and is returned as such; callers decide what to do with it and are required
// to say so. Folding unknown into either "yes" or "no" is precisely how table 1
// came to refuse every image on the local tier.

// visionModelPrefixes lists model name prefixes/substrings whose models accept
// image input via Ollama's `images` field.
//
// Sourced, not guessed. Each entry traces to a claim already made inside this
// repository; nothing was added from memory:
//   - llava/bakllava/moondream/minicpm-v/llama3.2-vision: the original contents
//     of this list.
//   - gemma3 (4b/12b/27b): internal/detect/modelfit.go describes each as
//     "multimodal (sees images)" / "multimodal". gemma3:1b is text-only and is
//     listed as non-vision below, which is why this is a family prefix with an
//     explicit exception rather than a bare "gemma3".
//   - gemma4:26b / :31b: model.ModelCapabilities marked each
//     SupportsVision:true. That map was deleted under P2-2685 (zero
//     production callers), so this line is now the record of what it said.
//   - gemma4:12b: MEASURED. See P0-2765 below -- it was in no table in this
//     repository and it reads every nonce put to it.
//
// gemma4:e4b USED TO BE IN THIS LIST and is now in textOnlyModelPrefixes.
// P0-2765 / P1-2683, owner decision taken 2026-09-21. Every table said it
// sees, including Ollama's own /api/show, and it is blind; the measurement is
// on the entry below and in p0_2765_the_recommended_model_cannot_see_test.go.
var visionModelPrefixes = []modelPattern{
	{"llava", matchFamily},
	{"bakllava", matchFamily},
	{"llama3.2-vision", matchFamily},
	{"moondream", matchFamily},
	{"minicpm-v", matchFamily},
	{"llava-llama3", matchFamily},
	{"llava-phi3", matchFamily},
	{"gemma3", matchFamily},
	// P0-2765: MEASURED, not catalogued. gemma4:12b appeared in no vision table
	// anywhere in this repository and reads images reliably -- a 5-digit nonce
	// minted at 01:10:16 on 2026-09-22 and rendered to an 842-byte PNG came back
	// as "53518" from this tag and as "I cannot see the image" from gemma4:e4b,
	// on the same runtime, same image, same prompt.
	{"gemma4:12b", matchFamily},
	{"gemma4:26b", matchFamily},
	{"gemma4:31b", matchFamily},
	// Cloud families. Sourced from model.ModelCapabilities, which marked
	// haiku / sonnet / opus / gpt-4o / gpt-4o-mini SupportsVision:true before
	// that map was deleted under P2-2685 for having no callers. They
	// were absent, which is why this list could not answer for a cloud model at
	// all -- GET /v1/models/{name}/capabilities reported vision:false for
	// sonnet.
	//
	// "claude" as a FAMILY covers the real identifiers on its own:
	// "claude-3-5-sonnet-20241022" and OpenRouter's
	// "anthropic/claude-opus-4" both resolve on it. The three bare words below
	// are RigRun's own virtual aliases (see server.virtualModelNames) and are
	// EXACT for the reason P0-300 names: as substrings they gave vision to any
	// model whose name happens to contain them, and that list now decides
	// whether a user's image is REFUSED.
	{"claude", matchFamily},
	{"haiku", matchExact},
	{"sonnet", matchExact},
	{"opus", matchExact},
	{"gpt-4o", matchFamily},
	{"gpt-5", matchFamily},
}

// textOnlyModelPrefixes are models this repository positively asserts CANNOT
// take images. They exist so that "we know it cannot see" is distinguishable
// from "we have never heard of it": a caller may refuse the first and must not
// refuse the second.
//
// Sourced from model.ModelCapabilities (SupportsVision:false) plus gemma3:1b,
// which is the text-only member of a family whose prefix is listed above.
// That map named llama3.2:1b, llama3.2:3b, mistral:7b, gemma4:e2b and
// gemma4:e4b; it was deleted under P2-2685 for having no callers, so these
// entries are now the only record of it.
var textOnlyModelPrefixes = []modelPattern{
	{"gemma3:1b", matchFamily},
	// P0-2765 / P1-2683. THE ONE ENTRY IN THIS FILE THAT IS NOT SOURCED FROM
	// ANOTHER TABLE, BECAUSE EVERY OTHER TABLE IS WRONG ABOUT IT.
	//
	// gemma4:e4b is what `modelfit.go` shipped as "(recommended)" and what the
	// first-run flow installs. model.ModelCapabilities marked it
	// SupportsVision:true, this list carried it, the capabilities endpoint
	// reported true, and Ollama's own /api/show lists `vision` among its
	// capabilities. It cannot see. Measured four times by 67C and reproduced
	// independently by 69D: two images, three prompts, always "I cannot see an
	// image" -- while `prompt_eval_count` rises by the image's token cost, so
	// the attachment IS reaching the model and nothing downstream can tell that
	// it was not looked at.
	//
	// A wrong "text-only" here refuses a user's image, which is why P0-300
	// narrowed `mistral`. This entry is the opposite case and it is the one the
	// evidence supports: refusing an attachment is recoverable, and being
	// "answered about pictures nobody looked at" -- the product's own warning
	// text -- is not.
	{"gemma4:e4b", matchFamily},
	{"gemma4:e2b", matchFamily},
	{"llama3.2:1b", matchFamily},
	{"llama3.2:3b", matchFamily},
	// P0-300. This was `"mistral"`, matched as a SUBSTRING, and the header
	// above says these entries are "sourced from model.ModelCapabilities
	// (SupportsVision:false)". That source named `mistral:7b` -- in
	// internal/model/capabilities.go, since deleted under P2-2685 -- and the
	// bare family tag (internal/model/models.go:121). Neither names every
	// model whose
	// identifier contains the letters "mistral" -- and one that does,
	// Mistral Small 3.1, is multimodal. The entry asserted more than its
	// source, and since P0-280 that assertion REFUSES a user's images rather
	// than merely reporting a capability.
	//
	// Narrowed to what is actually claimed. "mistral-small3.1" is now UNKNOWN,
	// which is the third answer this table exists to be able to give.
	{"mistral", matchExact},
	{"mistral:7b", matchFamily},
}

// VisionSupport reports whether a model accepts image input, and whether this
// is known at all.
//
// The second return value is the point. `supported == false` alone cannot tell
// a refusal ("this model is text-only") from an absence of knowledge ("nobody
// has catalogued this model"), and a gate that treats the two the same either
// refuses working setups or waves through broken ones. Both happened: the
// non-streaming chat path refused EVERY image regardless of model, while the
// streaming path (the one the desktop uses) forwarded every image regardless of
// model.
//
// Matching names the SYNTAX it matches rather than searching anywhere in the
// string: see modelPattern below. A tag still survives -- "llava:13b",
// "minicpm-v:8b-2.6-q4_K_M", "gemma3:4b-it-qat" all resolve -- but a model
// whose name merely contains an entry no longer inherits that entry's verdict.
//
// Text-only is checked FIRST so a more specific negative ("gemma3:1b") wins
// over a family positive ("gemma3").
func VisionSupport(model string) (supported bool, known bool) {
	lower := strings.ToLower(model)
	for _, p := range textOnlyModelPrefixes {
		if p.matches(lower) {
			return false, true
		}
	}
	for _, p := range visionModelPrefixes {
		if p.matches(lower) {
			return true, true
		}
	}
	return false, false
}

// ---------------------------------------------------------------------------
// FINISH.md P0-300, the named risk from the lane that built these tables.
//
// Matching used to be `HasPrefix(name, p) || Contains(name, p)` -- which is
// just Contains, since Contains subsumes HasPrefix. With short entries in the
// list that is a trap in both directions:
//
//	"haiku"   -> a future "haiku-writer:3b" silently INHERITS vision
//	"mistral" -> anything containing it is marked text-only, INCLUDING
//	             "mistral-small3.1", which really is multimodal
//
// The list already had the property before those entries ("llava" matching
// "llava-phi3" is how it is supposed to work), so this was not a new rule.
// What changed is the consequence: since P0-280 this table decides whether a
// user's image is REFUSED, not only what a read-only capabilities endpoint
// reports. A wrong "text-only" is now a 400 in someone's face.
//
// Substring matching is not defensible for that job, and the fix is the same
// one [[P0-296]] draws for source gates: an assertion must NAME THE SYNTAX IT
// MATCHES. A pattern here is either a model FAMILY -- which owns its tags and
// quantisations and provider prefixes -- or an EXACT name, and each entry says
// which it is instead of every entry being both.
// ---------------------------------------------------------------------------

type matchMode int

const (
	// matchFamily matches the name itself, or the name followed by a tag,
	// quantisation or variant separator, optionally behind a provider prefix:
	//   "gemma3"  matches gemma3, gemma3:4b, gemma3:4b-it-qat
	//   "claude"  matches claude-3-5-sonnet-20241022, anthropic/claude-opus-4
	//   "gpt-4o"  matches gpt-4o-mini, openai/gpt-4o
	// It does NOT match a name that merely contains the pattern mid-segment.
	matchFamily matchMode = iota
	// matchExact matches only the name itself. Used for entries that are a
	// single word likely to appear inside unrelated model names -- RigRun's
	// virtual aliases, and bare family tags whose relatives disagree with them.
	matchExact
)

type modelPattern struct {
	pattern string
	mode    matchMode
}

// modelNameSeparators are the characters that end a family segment in a model
// identifier: Ollama's tag colon, hyphen and underscore variants, the version
// dot, and the provider slash.
const modelNameSeparators = ":-_./"

func (p modelPattern) matches(lower string) bool {
	if lower == p.pattern {
		return true
	}
	if p.mode == matchExact {
		return false
	}
	// The family may sit at the start, or behind a provider prefix
	// ("anthropic/claude-opus-4").
	for _, start := range familyStarts(lower) {
		if !strings.HasPrefix(lower[start:], p.pattern) {
			continue
		}
		rest := lower[start+len(p.pattern):]
		if rest == "" || strings.ContainsRune(modelNameSeparators, rune(rest[0])) {
			return true
		}
	}
	return false
}

// familyStarts returns the offsets at which a family name may begin: the start
// of the string, and just after each provider "/".
func familyStarts(lower string) []int {
	starts := []int{0}
	for i := 0; i < len(lower); i++ {
		if lower[i] == '/' && i+1 < len(lower) {
			starts = append(starts, i+1)
		}
	}
	return starts
}

// IsVisionCapableModel returns true if the model is KNOWN to support image
// input. An unknown model is false here; callers that must distinguish "no"
// from "we do not know" call VisionSupport instead.
func IsVisionCapableModel(model string) bool {
	supported, _ := VisionSupport(model)
	return supported
}

// The capability names Ollama's /api/show reports. They are the engine's
// spelling, not ours, and they are declared once here so a reader can see the
// whole vocabulary this product understands from that field.
const (
	CapabilityVision   = "vision"
	CapabilityThinking = "thinking"
	CapabilityTools    = "tools"
	// CapabilityAudio is declared because two models on the author's disk
	// advertise it and NOTHING in this repository has a column for it
	// (FINISH.md P1-2687). It is deliberately unread: adding an `audio` answer
	// to the capabilities endpoint is a product surface, not a struct field,
	// and inventing one here would be a claim nothing measures. Naming it
	// costs one line and stops the next reader concluding the engine does not
	// report it.
	CapabilityAudio      = "audio"
	CapabilityCompletion = "completion"
)

// ModelShower is implemented by backends that expose per-model metadata
// (such as Ollama's /api/show).
type ModelShower interface {
	GetModel(ctx context.Context, name string) (*ShowModelResponse, error)
}

// AskEngineCapability queries the backend for a model's reported capabilities
// and checks whether want is present. Returns (false, false) on error or when
// the backend reports an empty capability list.
func AskEngineCapability(ctx context.Context, b ModelShower, model, want string) (supported, known bool) {
	if b == nil || strings.TrimSpace(model) == "" {
		return false, false
	}
	resp, err := b.GetModel(ctx, model)
	if err != nil || resp == nil {
		return false, false
	}
	return EngineCapability(resp.Capabilities, want)
}

// EngineCapability reports what the ENGINE says about one capability of one
// installed model, from the `capabilities` list /api/show returned.
//
// FINISH.md P1-2687. The second return value carries the same meaning it
// carries in VisionSupport, ThinkingSupport and ToolSupport, and for the same
// reason: an empty list is an ABSENCE OF KNOWLEDGE, not a denial. An engine
// with no per-model show endpoint returns nothing here, and a caller that
// folded that into `false` would report every llama.cpp model as unable to do
// anything.
//
// Ollama returns at least "completion" for any model it can serve, so a
// non-empty list is the engine having answered. Matching is exact and
// lower-cased: these are a fixed vocabulary on the wire, not model names, so
// none of VisionSupport's family/exact machinery applies.
func EngineCapability(capabilities []string, want string) (supported bool, known bool) {
	if len(capabilities) == 0 {
		return false, false
	}
	for _, c := range capabilities {
		if strings.EqualFold(strings.TrimSpace(c), want) {
			return true, true
		}
	}
	return false, true
}
