// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package backend

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/thornveil-ai/rigrun/internal/llm"
)

// Compile-time interface checks.
var (
	_ FullBackend = (*LlamaCppClient)(nil)
)

// LlamaCppConfig holds configuration specific to the llama.cpp server backend.
type LlamaCppConfig struct {
	// BaseURL is the llama.cpp server URL (default: http://127.0.0.1:8080).
	BaseURL string

	// DefaultModel is the model name to use when none is specified.
	// For llama.cpp, this is typically the filename stem of the loaded GGUF.
	DefaultModel string

	// Timeout for non-streaming requests.
	Timeout time.Duration

	// StreamTimeout for establishing streaming connections.
	StreamTimeout time.Duration

	// MaxRetries for transient failures.
	MaxRetries int

	// RetryDelay between retries.
	RetryDelay time.Duration

	// ModelsDir is the directory containing GGUF model files.
	ModelsDir string

	// MaxModels is the maximum number of concurrently loaded models.
	MaxModels int
}

// LlamaCppClient is an HTTP client for the llama.cpp server's
// OpenAI-compatible API. It translates between OpenAI response format
// and ollama.* types so consumers see the same interface.
type LlamaCppClient struct {
	config     LlamaCppConfig
	httpClient *http.Client
	model      string
	mu         sync.RWMutex
}

// NewLlamaCppClient creates a new llama.cpp server client.
func NewLlamaCppClient(cfg LlamaCppConfig) *LlamaCppClient {
	if cfg.BaseURL == "" {
		cfg.BaseURL = "http://127.0.0.1:8080"
	}
	if cfg.Timeout == 0 {
		cfg.Timeout = 30 * time.Second
	}
	if cfg.StreamTimeout == 0 {
		cfg.StreamTimeout = 5 * time.Second
	}
	if cfg.MaxRetries == 0 {
		cfg.MaxRetries = 3
	}
	if cfg.RetryDelay == 0 {
		cfg.RetryDelay = 1 * time.Second
	}
	if cfg.DefaultModel == "" {
		cfg.DefaultModel = "default"
	}

	return &LlamaCppClient{
		config: cfg,
		httpClient: &http.Client{
			Timeout: cfg.Timeout,
		},
		model: cfg.DefaultModel,
	}
}

// InferenceBackend

func (c *LlamaCppClient) Type() BackendType {
	return BackendLlamaCpp
}

// HealthCheck asks whether the server this client is pointed at is serving.
//
// FINISH.md P0-1636. THIS USED TO ASK ONE QUESTION AND REPORT ITS ANSWER AS
// THE SERVER'S LIVENESS, and the question was one the server is not obliged to
// answer.
//
// `GET /health` is a llama.cpp and vLLM extension. It is no part of the
// OpenAI-compatible contract this client speaks, and this client is pointed at
// whatever `adoptChatBackend` found -- including, on the overwhelmingly common
// desktop configuration, the user's own Ollama. Measured against a live Ollama
// on 2026-09-20:
//
//	GET /health     -> 404
//	GET /           -> 200
//	GET /api/tags   -> 200
//	GET /v1/models  -> 200
//
// So this returned `unexpected status: 404 Not Found` for a server that was
// up, listing four models and answering chat, and /health published that as
// `ollama_status: "unavailable"` with a top-level `degraded` on a response
// whose very next field said `chat_backend: {state: "adopted"}`. One handler,
// two answers.
//
// THE SECOND PROBE IS NOT A FALLBACK, AND THE DIFFERENCE IS LOAD-BEARING.
// A fallback would be: ask an easier question when the first one says no. That
// would convert a REPORTED FAILURE into a pass, which is the exact defect this
// effort refuses. What happens here is narrower:
//
//   - a transport error is DOWN. The server was not reachable.
//   - `/health` 200 is UP.
//   - `/health` answered with any other status AND said why -- llama.cpp's own
//     `{"status":"loading model"}` -- is DOWN. The server implements the
//     endpoint and is reporting a real failure. Nothing rescues that.
//   - `/health` 404/405 means the server RESPONDED and does not implement this
//     endpoint. That is not an answer to "are you serving?"; it is a refusal to
//     be asked. So the question is re-asked in the protocol both ends do share.
//
// `p0_1636_health_does_not_contradict_itself_test.go` pins all four, including
// the `loading model` case, which is the one that would tell you this had
// become a fallback.
func (c *LlamaCppClient) HealthCheck(ctx context.Context) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.baseURL()+"/health", nil)
	if err != nil {
		return &BackendError{Backend: BackendLlamaCpp, Message: "failed to create request", Cause: err}
	}

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return &BackendError{Backend: BackendLlamaCpp, Message: "server not reachable", Cause: err}
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusOK {
		return nil
	}

	// The server implements /health and is reporting a state. Believe it.
	var health llamaCppHealth
	if decErr := json.NewDecoder(resp.Body).Decode(&health); decErr == nil && health.Status != "" {
		return &BackendError{Backend: BackendLlamaCpp, Message: "server status: " + health.Status}
	}

	// The server does not implement /health. Ask the OpenAI-compatible
	// question instead: an endpoint this client already depends on for model
	// listing, so a server that cannot answer it cannot serve this client
	// anyway.
	if resp.StatusCode == http.StatusNotFound || resp.StatusCode == http.StatusMethodNotAllowed {
		return c.healthCheckViaModels(ctx, resp.Status)
	}

	return &BackendError{Backend: BackendLlamaCpp, Message: "unexpected status: " + resp.Status}
}

// healthCheckViaModels is the liveness question in the protocol this client
// actually speaks. `healthStatus` is what /health said, carried into the error
// so a failure names both attempts rather than only the second.
func (c *LlamaCppClient) healthCheckViaModels(ctx context.Context, healthStatus string) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.baseURL()+"/v1/models", nil)
	if err != nil {
		return &BackendError{Backend: BackendLlamaCpp, Message: "failed to create request", Cause: err}
	}

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return &BackendError{Backend: BackendLlamaCpp, Message: "server not reachable", Cause: err}
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return &BackendError{
			Backend: BackendLlamaCpp,
			Message: "no health endpoint (" + healthStatus + ") and model listing answered " + resp.Status,
		}
	}
	return nil
}

func (c *LlamaCppClient) Chat(ctx context.Context, model string, messages []llm.Message) (*llm.ChatResponse, error) {
	return c.ChatWithOptions(ctx, model, messages, nil)
}

func (c *LlamaCppClient) ChatWithOptions(ctx context.Context, model string, messages []llm.Message, opts *llm.Options) (*llm.ChatResponse, error) {
	return c.chatCore(ctx, model, messages, opts, false)
}

func (c *LlamaCppClient) ChatWithFormat(ctx context.Context, model string, messages []llm.Message, opts *llm.Options, format string) (*llm.ChatResponse, error) {
	// For JSON format, request structured output two ways: the OpenAI
	// response_format=json_object constraint (vLLM guided decoding — guarantees
	// parseable JSON with no markdown fences) plus a belt-and-suspenders system
	// instruction for backends that ignore response_format.
	if format == "json" {
		return c.chatCore(ctx, model, appendJSONInstruction(messages), opts, true)
	}
	return c.chatCore(ctx, model, messages, opts, false)
}

// chatCore is the shared non-streaming chat implementation. jsonMode adds the
// OpenAI response_format=json_object constraint.
func (c *LlamaCppClient) chatCore(ctx context.Context, model string, messages []llm.Message, opts *llm.Options, jsonMode bool) (*llm.ChatResponse, error) {
	if model == "" {
		model = c.GetDefaultModel()
	}

	temp, topP, maxTok, stop, seed := ollamaOptsToOpenAI(opts)
	oaiReq := openAIChatRequest{
		Model:       model,
		Messages:    ollamaMessagesToOpenAI(messages),
		Stream:      false,
		Temperature: temp,
		TopP:        topP,
		MaxTokens:   maxTok,
		Stop:        stop,
		Seed:        seed,
	}
	if opts != nil && opts.DisableThinking {
		oaiReq.ReasoningFormat = "none"
	}
	if jsonMode {
		oaiReq.ResponseFormat = &openAIResponseFormat{Type: "json_object"}
	}

	var oaiResp openAIChatResponse
	if err := c.doJSON(ctx, http.MethodPost, "/v1/chat/completions", oaiReq, &oaiResp); err != nil {
		return nil, err
	}

	return openAIResponseToOllamaChat(oaiResp), nil
}

func (c *LlamaCppClient) Generate(ctx context.Context, req llm.GenerateRequest) (*llm.GenerateResponse, error) {
	model := req.Model
	if model == "" {
		model = c.GetDefaultModel()
	}

	var temp *float64
	var maxTok *int
	var stop []string
	if req.Options != nil {
		if req.Options.Temperature != 0 {
			t := req.Options.Temperature
			temp = &t
		}
		if req.Options.NumPredict != 0 {
			n := req.Options.NumPredict
			maxTok = &n
		}
		stop = req.Options.Stop
	}

	oaiReq := openAICompletionRequest{
		Model:       model,
		Prompt:      req.Prompt,
		Stream:      false,
		Temperature: temp,
		MaxTokens:   maxTok,
		Stop:        stop,
	}

	var oaiResp openAICompletionResponse
	if err := c.doJSON(ctx, http.MethodPost, "/v1/completions", oaiReq, &oaiResp); err != nil {
		return nil, err
	}

	return openAIResponseToOllamaGenerate(oaiResp), nil
}

func (c *LlamaCppClient) GenerateEmbedding(ctx context.Context, model string, text string) ([]float64, error) {
	if model == "" {
		model = c.GetDefaultModel()
	}

	oaiReq := openAIEmbeddingRequest{
		Model: model,
		Input: text,
	}

	var oaiResp openAIEmbeddingResponse
	if err := c.doJSON(ctx, http.MethodPost, "/v1/embeddings", oaiReq, &oaiResp); err != nil {
		return nil, err
	}

	if len(oaiResp.Data) == 0 {
		return nil, &BackendError{Backend: BackendLlamaCpp, Message: "no embedding returned"}
	}

	return oaiResp.Data[0].Embedding, nil
}

func (c *LlamaCppClient) GetDefaultModel() string {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.model
}

func (c *LlamaCppClient) SetModel(model string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.model = model
}

// baseURL is the address this client is talking to right now.
//
// P0-174: this used to be five unguarded reads of c.config.BaseURL. It has to
// be one guarded read now, because RetargetChat writes it from the startup
// goroutine while requests are already being served. The mutex is the one this
// type already had for c.model, and the read is on the request-BUILDING path --
// it costs an RLock per outbound call, which is noise next to the HTTP
// round-trip it precedes.
func (c *LlamaCppClient) baseURL() string {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.config.BaseURL
}

// RetargetChat points this client at a different OpenAI-compatible server.
//
// See chat_retarget.go for why the address moves rather than the object. An
// empty baseURL is ignored: a retarget that cannot say where to is not a
// retarget, and blanking the address would turn "cannot reach the model server"
// into "cannot parse the URL", which is a worse error for the same situation.
// An empty model is honoured as "leave the default alone", for the same reason.
func (c *LlamaCppClient) RetargetChat(baseURL, model string) {
	baseURL = strings.TrimSuffix(strings.TrimSpace(baseURL), "/")
	if baseURL == "" {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.config.BaseURL = baseURL
	if model != "" {
		c.config.DefaultModel = model
		c.model = model
	}
}

// ChatTarget is the address chat is going to right now.
func (c *LlamaCppClient) ChatTarget() string {
	return c.baseURL()
}

func (c *LlamaCppClient) ModelExists(ctx context.Context, model string) bool {
	models, err := c.ListModels(ctx)
	if err != nil {
		return false
	}
	for _, m := range models {
		if m.Name == model {
			return true
		}
	}
	// llama.cpp might only have one model loaded; if we asked for the
	// default model and there's at least one model, it "exists".
	return len(models) > 0 && model == c.GetDefaultModel()
}

// StreamingBackend

func (c *LlamaCppClient) ChatStream(ctx context.Context, model string, messages []llm.Message, callback llm.StreamCallback) error {
	return c.ChatStreamWithOptions(ctx, model, messages, nil, callback)
}

func (c *LlamaCppClient) ChatStreamWithOptions(ctx context.Context, model string, messages []llm.Message, opts *llm.Options, callback llm.StreamCallback) error {
	if model == "" {
		model = c.GetDefaultModel()
	}

	temp, topP, maxTok, stop, seed := ollamaOptsToOpenAI(opts)
	oaiReq := openAIChatRequest{
		Model:       model,
		Messages:    ollamaMessagesToOpenAI(messages),
		Stream:      true,
		Temperature: temp,
		TopP:        topP,
		MaxTokens:   maxTok,
		Stop:        stop,
		Seed:        seed,
		// Ask for the usage block. A streaming OpenAI-compatible response
		// carries no token counts unless include_usage is requested, so
		// without this every streamed turn reported 0/0 tokens and everything
		// downstream — cost tracking, the metadata footer, context accounting
		// — was reading a number that was never sent.
		StreamOptions: &openAIStreamOptions{IncludeUsage: true},
	}
	if opts != nil {
		if opts.DisableThinking {
			oaiReq.ReasoningFormat = "none"
		}
		if opts.EnableLogprobs {
			oaiReq.Logprobs = true
			oaiReq.TopLogprobs = 1
		}
	}

	return c.doSSE(ctx, "/v1/chat/completions", oaiReq, callback)
}

func (c *LlamaCppClient) ChatStreamWithThinking(ctx context.Context, model string, messages []llm.Message, opts *llm.Options, callback llm.StreamCallback) error {
	// llama.cpp doesn't have native thinking support like Ollama.
	// Fall back to normal streaming — the thinking tokens will appear in content.
	return c.ChatStreamWithOptions(ctx, model, messages, opts, callback)
}

func (c *LlamaCppClient) ChatStreamWithTools(ctx context.Context, model string, messages []llm.Message, tools []llm.Tool, callback llm.StreamCallback) error {
	if model == "" {
		model = c.GetDefaultModel()
	}

	temp, topP, maxTok, stop, seed := ollamaOptsToOpenAI(nil)
	oaiReq := openAIChatRequest{
		Model:       model,
		Messages:    ollamaMessagesToOpenAI(messages),
		Stream:      true,
		Temperature: temp,
		TopP:        topP,
		MaxTokens:   maxTok,
		Stop:        stop,
		Seed:        seed,
		Tools:       ollamaToolsToOpenAI(tools),
		// See ChatStreamWithOptions: usage is opt-in on streaming responses.
		StreamOptions: &openAIStreamOptions{IncludeUsage: true},
	}

	return c.doSSE(ctx, "/v1/chat/completions", oaiReq, callback)
}

func (c *LlamaCppClient) ChatStreamChan(ctx context.Context, model string, messages []llm.Message) <-chan llm.StreamChunk {
	ch := make(chan llm.StreamChunk)

	go func() {
		defer close(ch)

		err := c.ChatStream(ctx, model, messages, func(chunk llm.StreamChunk) {
			select {
			case ch <- chunk:
			case <-ctx.Done():
				return
			}
		})

		if err != nil {
			select {
			case ch <- llm.StreamChunk{Error: err, Done: true}:
			case <-ctx.Done():
			}
		}
	}()

	return ch
}

// ModelManager

func (c *LlamaCppClient) ListModels(ctx context.Context) ([]llm.ModelInfo, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.baseURL()+"/v1/models", nil)
	if err != nil {
		return nil, &BackendError{Backend: BackendLlamaCpp, Message: "failed to create request", Cause: err}
	}

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, &BackendError{Backend: BackendLlamaCpp, Message: "server not reachable", Cause: err}
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return nil, &BackendError{Backend: BackendLlamaCpp, Message: "list models failed: " + resp.Status}
	}

	var models openAIModelList
	if err := json.NewDecoder(resp.Body).Decode(&models); err != nil {
		return nil, &BackendError{Backend: BackendLlamaCpp, Message: "failed to decode response", Cause: err}
	}

	return openAIModelsToOllamaModels(models), nil
}

func (c *LlamaCppClient) GetModel(ctx context.Context, name string) (*llm.ShowModelResponse, error) {
	// llama.cpp doesn't have a per-model show endpoint.
	// Return a minimal response if the model is listed.
	models, err := c.ListModels(ctx)
	if err != nil {
		return nil, err
	}
	for _, m := range models {
		if m.Name == name {
			return &llm.ShowModelResponse{
				Details: m.Details,
			}, nil
		}
	}
	return nil, &BackendError{Backend: BackendLlamaCpp, Message: "model not found: " + name}
}

func (c *LlamaCppClient) ListRunningModels(ctx context.Context) ([]llm.RunningModel, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.baseURL()+"/slots", nil)
	if err != nil {
		return nil, &BackendError{Backend: BackendLlamaCpp, Message: "failed to create request", Cause: err}
	}

	resp, err := c.httpClient.Do(req)
	if err != nil {
		// /slots may not be available in all builds; return empty list
		return nil, nil
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return nil, nil // Gracefully return empty
	}

	var slots []llamaCppSlot
	if err := json.NewDecoder(resp.Body).Decode(&slots); err != nil {
		return nil, nil
	}

	// Deduplicate by model name
	seen := make(map[string]bool)
	var result []llm.RunningModel
	for _, slot := range slots {
		if slot.Model == "" || seen[slot.Model] {
			continue
		}
		seen[slot.Model] = true
		result = append(result, llm.RunningModel{
			Name:  slot.Model,
			Model: slot.Model,
		})
	}

	return result, nil
}

func (c *LlamaCppClient) IsModelLoaded(ctx context.Context, modelName string) (bool, error) {
	running, err := c.ListRunningModels(ctx)
	if err != nil {
		return false, err
	}
	lower := strings.ToLower(modelName)
	for _, m := range running {
		if strings.ToLower(m.Name) == lower || strings.ToLower(m.Model) == lower {
			return true, nil
		}
	}
	return false, nil
}

func (c *LlamaCppClient) FindFastestLoadedModel(ctx context.Context) string {
	running, err := c.ListRunningModels(ctx)
	if err != nil || len(running) == 0 {
		return ""
	}
	// With llama.cpp, models don't report size — return the first one.
	return running[0].Name
}

func (c *LlamaCppClient) UnloadModel(ctx context.Context, model string) error {
	// llama.cpp server doesn't support dynamic model unloading via API.
	return NewNotSupportedError(BackendLlamaCpp, "UnloadModel")
}

// HTTP helpers

// doJSON makes an HTTP request with a JSON body and decodes the JSON response.
func (c *LlamaCppClient) doJSON(ctx context.Context, method, path string, reqBody, respBody interface{}) error {
	body, err := json.Marshal(reqBody)
	if err != nil {
		return &BackendError{Backend: BackendLlamaCpp, Message: "failed to marshal request", Cause: err}
	}

	var lastErr error
	for attempt := 0; attempt < c.config.MaxRetries; attempt++ {
		if attempt > 0 {
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(c.config.RetryDelay):
			}
		}

		// Create a fresh request + body reader each iteration so retries
		// don't send an empty (already-consumed) body.
		httpReq, err := http.NewRequestWithContext(ctx, method, c.baseURL()+path, bytes.NewReader(body))
		if err != nil {
			return &BackendError{Backend: BackendLlamaCpp, Message: "failed to create request", Cause: err}
		}
		httpReq.Header.Set("Content-Type", "application/json")

		resp, err := c.httpClient.Do(httpReq)
		if err != nil {
			lastErr = &BackendError{Backend: BackendLlamaCpp, Message: "request failed", Cause: err}
			continue
		}

		if resp.StatusCode != http.StatusOK {
			respBytes, _ := io.ReadAll(io.LimitReader(resp.Body, 1024))
			resp.Body.Close()
			lastErr = &BackendError{
				Backend: BackendLlamaCpp,
				Message: fmt.Sprintf("HTTP %d: %s", resp.StatusCode, string(respBytes)),
			}
			continue
		}

		defer resp.Body.Close()
		if err := json.NewDecoder(resp.Body).Decode(respBody); err != nil {
			return &BackendError{Backend: BackendLlamaCpp, Message: "failed to decode response", Cause: err}
		}
		return nil
	}

	return lastErr
}

// doSSE makes a streaming HTTP request, parses SSE events, and calls the callback.
func (c *LlamaCppClient) doSSE(ctx context.Context, path string, reqBody interface{}, callback llm.StreamCallback) error {
	body, err := json.Marshal(reqBody)
	if err != nil {
		return &BackendError{Backend: BackendLlamaCpp, Message: "failed to marshal request", Cause: err}
	}

	// Use a client without global timeout for streaming (context controls cancellation).
	streamClient := &http.Client{}

	// P0-170. The comment above was true of internal/llm's four streaming calls
	// too, and it was wrong there for the same reason: the context is whatever
	// the CALLER passed, and the caller's deadline is the 30-minute generation
	// timeout. This path matters as much as the Ollama one and arguably more --
	// after P0-174 a desktop whose chat was retargeted onto a vLLM server
	// streams through HERE, not through internal/llm.
	//
	// One guard, shared with internal/llm, so the two streaming paths cannot
	// drift into different answers about what a stalled stream is.
	ctx, guard := llm.NewStreamStallGuard(ctx)
	defer guard.Stop()

	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, c.baseURL()+path, bytes.NewReader(body))
	if err != nil {
		return &BackendError{Backend: BackendLlamaCpp, Message: "failed to create request", Cause: err}
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Accept", "text/event-stream")

	resp, err := streamClient.Do(httpReq)
	if err != nil {
		if stalled := guard.StallMessage(c.baseURL()); stalled != "" {
			return &BackendError{Backend: BackendLlamaCpp, Message: stalled, Cause: err}
		}
		return &BackendError{Backend: BackendLlamaCpp, Message: "stream request failed", Cause: err}
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		respBytes, _ := io.ReadAll(io.LimitReader(resp.Body, 1024))
		return &BackendError{
			Backend: BackendLlamaCpp,
			Message: fmt.Sprintf("stream HTTP %d: %s", resp.StatusCode, string(respBytes)),
		}
	}

	// Parse SSE: lines starting with "data: " contain JSON chunks.
	// "data: [DONE]" signals the end of the stream.
	scanner := bufio.NewScanner(guard.Wrap(resp.Body))
	// Increase scanner buffer for large chunks
	scanner.Buffer(make([]byte, 0, 64*1024), 256*1024)

	// Track whether the upstream ever declared why it stopped. A stream that
	// reaches [DONE] having never sent a finish_reason was cut short — by a
	// policy gate, a crashed worker, a proxy timeout — and reporting that as a
	// clean completion hands the user a truncated answer that looks finished.
	sawFinishReason := false
	// P0-211: the reason the upstream gave, so the synthetic chunk emitted at
	// [DONE] repeats it instead of overwriting it with "stop". It used to
	// hardcode "stop", which meant a generation that stopped on "length"
	// produced a final chunk claiming the model had finished.
	lastFinishReason := ""

	for scanner.Scan() {
		select {
		case <-ctx.Done():
			return ctx.Err()
		default:
		}

		line := scanner.Text()
		if !strings.HasPrefix(line, "data: ") {
			continue
		}

		data := strings.TrimPrefix(line, "data: ")
		data = strings.TrimSpace(data)

		if data == "[DONE]" {
			// A stream that reaches [DONE] having never declared a
			// finish_reason was cut short — by a policy gate, a crashed
			// worker, a proxy timeout. Marking it truncated rather than
			// erroring keeps a server that simply omits the field working,
			// while removing the false "completed successfully": the caller
			// can see the answer is unfinished and say so.
			reason := lastFinishReason
			if !sawFinishReason {
				reason = DoneReasonTruncated
			}
			if reason == "" {
				// sawFinishReason is true but the value did not survive: keep
				// the old default rather than emitting an empty reason, which
				// no reader in the tree understands.
				reason = DoneReasonStop
			}
			callback(llm.StreamChunk{Done: true, DoneReason: reason})
			return nil
		}

		// A gate in front of the model can terminate a stream by emitting its
		// own payload instead of a completion chunk. signet does exactly this,
		// and the shape unmarshals cleanly into a chunk with no choices — so it
		// used to pass through as an empty delta and the stream then "finished"
		// normally. The user got a half-written answer with no indication it had
		// been stopped.
		if abort := decodeStreamAbort(data); abort != nil {
			return &BackendError{
				Backend: BackendLlamaCpp,
				Message: fmt.Sprintf("stream aborted upstream: %s", abort.Describe()),
			}
		}

		var chunk openAIStreamChunk
		if err := json.Unmarshal([]byte(data), &chunk); err != nil {
			// Skip malformed chunks
			continue
		}

		for _, ch := range chunk.Choices {
			if ch.FinishReason != "" {
				sawFinishReason = true
				lastFinishReason = ch.FinishReason
			}
		}

		ollamaChunk := openAIStreamChunkToOllamaChunk(chunk)
		callback(ollamaChunk)
	}

	if err := scanner.Err(); err != nil {
		if stalled := guard.StallMessage(c.baseURL()); stalled != "" {
			return &BackendError{Backend: BackendLlamaCpp, Message: stalled, Cause: err}
		}
		return &BackendError{Backend: BackendLlamaCpp, Message: "stream read error", Cause: err}
	}

	// A guard that fired closes the body, which bufio.Scanner reports as a
	// clean end of input rather than an error. Without this the stall would be
	// returned as a SUCCESSFUL truncated stream -- the exact "looks finished"
	// failure the finish_reason check above exists to prevent.
	if stalled := guard.StallMessage(c.baseURL()); stalled != "" {
		return &BackendError{Backend: BackendLlamaCpp, Message: stalled}
	}

	return nil
}

// appendJSONInstruction adds a system-level instruction to request JSON output.
func appendJSONInstruction(messages []llm.Message) []llm.Message {
	// Clone to avoid mutating the caller's slice
	result := make([]llm.Message, len(messages))
	copy(result, messages)

	// Find and augment the system message, or prepend one
	for i, m := range result {
		if m.Role == "system" {
			result[i].Content += "\n\nIMPORTANT: Respond with valid JSON only. No markdown, no explanation, just JSON."
			return result
		}
	}

	// No system message found; prepend one
	jsonSys := llm.Message{
		Role:    "system",
		Content: "Respond with valid JSON only. No markdown, no explanation, just JSON.",
	}
	return append([]llm.Message{jsonSys}, result...)
}
