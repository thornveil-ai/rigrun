// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package backend

import (
	"context"
	"net/url"
	"strings"
	"sync"

	"github.com/thornveil-ai/rigrun/internal/llm"
)

// Compile-time interface checks.
var (
	_ FullBackend    = (*OllamaAdapter)(nil)
	_ ModelRegistrar = (*OllamaAdapter)(nil)
	_ ModelPuller    = (*OllamaAdapter)(nil)
	_ ProcessManager = (*OllamaAdapter)(nil)
)

// OllamaAdapter wraps an *llm.Client to implement the backend interfaces.
//
// It was a pure pass-through and mostly still is. The one thing it now does on
// its own is hold the CHAT DELEGATE described in chat_retarget.go: when the
// startup sweep finds an OpenAI-compatible model server and the configured
// Ollama is not answering, chat is pointed there while model pull, delete,
// register and process control stay on the local Ollama this adapter wraps.
//
// The split is deliberate and is the whole reason the delegate lives INSIDE
// this type instead of replacing it. b.(*backend.OllamaAdapter) and
// b.(backend.ModelPuller) are load-bearing assertions in internal/server; they
// keep answering the same way they always did because the object they are
// asserting on never changes.
type OllamaAdapter struct {
	client *llm.Client

	// mu guards chat only. Written once per adoption by the startup goroutine
	// in cmd/serve, read on every inference call.
	mu   sync.RWMutex
	chat FullBackend
}

// WrapOllamaClient creates an OllamaAdapter wrapping an existing *llm.Client.
func WrapOllamaClient(client *llm.Client) *OllamaAdapter {
	return &OllamaAdapter{client: client}
}

// Inner returns the underlying *llm.Client.
// This is an escape hatch for Ollama-specific operations that are not
// covered by the backend interfaces (e.g., GetBaseURL, GetConfig).
//
// Always the real Ollama, delegate or not. Its one caller asks for the URL to
// send Ollama /api/ps and unload calls to, and those belong to the local
// engine no matter where chat has been pointed.
func (a *OllamaAdapter) Inner() *llm.Client {
	return a.client
}

// RetargetChat points chat at an OpenAI-compatible server.
//
// An Ollama client cannot speak that protocol, so this installs a
// *LlamaCppClient (which serves both llama.cpp and vLLM) and routes the
// inference surface through it. Everything Ollama-specific is untouched.
func (a *OllamaAdapter) RetargetChat(baseURL, model string) {
	baseURL = strings.TrimSuffix(strings.TrimSpace(baseURL), "/")
	if baseURL == "" {
		return
	}

	// FINISH.md P0-1661 — ADOPTING A SERVER YOU ALREADY HAVE A NATIVE CLIENT
	// FOR IS NOT AN ADOPTION.
	//
	// `searchForChatBackend` sweeps this machine and, on the product's most
	// common configuration, finds the LOCAL OLLAMA — its own source string is
	// "found on this machine", at 127.0.0.1:11434 — which is precisely the
	// server `a.client` already speaks to natively. Retargeting it installed a
	// *LlamaCppClient and routed every chat call through the OpenAI-compatible
	// protocol to an Ollama, giving up everything Ollama-specific the server
	// still reasons about: the `think:false` handling in
	// `streamChatCompletions` among it -- the guard that took a wave to get
	// right, and that P0-1580 measured as the difference between a plan in 58.8s
	// and three failures out of three. P0-1636 fixed the visible consequence at
	// the probe; this is the cause underneath it.
	//
	// The MODEL is still adopted, because that half was genuinely useful — the
	// sweep proved which model that server actually serves. Only the transport
	// swap is refused.
	if sameServer(a.client.GetBaseURL(), baseURL) {
		if model != "" {
			a.client.SetModel(model)
		}
		return
	}

	a.mu.Lock()
	defer a.mu.Unlock()
	if existing, ok := a.chat.(*LlamaCppClient); ok && existing != nil {
		// Already delegating: move the delegate rather than build a second one,
		// so a later adoption does not leave two clients and an ambiguous
		// answer to ChatTarget.
		existing.RetargetChat(baseURL, model)
		return
	}
	def := DefaultConfig()
	a.chat = NewLlamaCppClient(LlamaCppConfig{
		BaseURL:      baseURL,
		DefaultModel: model,
		// Deliberately the same shape DefaultConfig gives a vLLM backend. A
		// delegate built with zero values would inherit NewLlamaCppClient's 30s
		// non-streaming timeout, which DefaultConfig raised to 30 minutes
		// precisely because a reasoning model returns nothing until it has
		// finished thinking.
		Timeout:       def.Timeout,
		StreamTimeout: def.StreamTimeout,
		MaxRetries:    def.MaxRetries,
		RetryDelay:    def.RetryDelay,
	})
}

// ChatTarget is the address chat is going to right now.
func (a *OllamaAdapter) ChatTarget() string {
	if d := a.delegate(); d != nil {
		if r, ok := d.(ChatRetargeter); ok {
			return r.ChatTarget()
		}
	}
	return a.client.GetBaseURL()
}

// delegate is the adopted chat backend, or nil when chat is still Ollama's.
func (a *OllamaAdapter) delegate() FullBackend {
	a.mu.RLock()
	defer a.mu.RUnlock()
	return a.chat
}

// InferenceBackend

// Type reports what is actually answering chat.
//
// This is not cosmetic. research_handlers.go branches on it: an Ollama backend
// gets pipeline.OllamaURL set and keeps Ollama-style model tags, anything else
// gets every pipeline role pinned to the one served model. A delegating adapter
// that still claimed BackendOllama would send gemma4:e4b to a vLLM server that
// has never heard of it.
func (a *OllamaAdapter) Type() BackendType {
	if d := a.delegate(); d != nil {
		return d.Type()
	}
	return BackendOllama
}

func (a *OllamaAdapter) HealthCheck(ctx context.Context) error {
	if d := a.delegate(); d != nil {
		return d.HealthCheck(ctx)
	}
	return a.client.CheckRunning(ctx)
}

func (a *OllamaAdapter) Chat(ctx context.Context, model string, messages []llm.Message) (*llm.ChatResponse, error) {
	if d := a.delegate(); d != nil {
		return d.Chat(ctx, model, messages)
	}
	return a.client.Chat(ctx, model, messages)
}

func (a *OllamaAdapter) ChatWithOptions(ctx context.Context, model string, messages []llm.Message, opts *llm.Options) (*llm.ChatResponse, error) {
	if d := a.delegate(); d != nil {
		return d.ChatWithOptions(ctx, model, messages, opts)
	}
	return a.client.ChatWithOptions(ctx, model, messages, opts)
}

func (a *OllamaAdapter) ChatWithFormat(ctx context.Context, model string, messages []llm.Message, opts *llm.Options, format string) (*llm.ChatResponse, error) {
	if d := a.delegate(); d != nil {
		return d.ChatWithFormat(ctx, model, messages, opts, format)
	}
	return a.client.ChatWithFormat(ctx, model, messages, opts, format)
}

func (a *OllamaAdapter) Generate(ctx context.Context, req llm.GenerateRequest) (*llm.GenerateResponse, error) {
	if d := a.delegate(); d != nil {
		return d.Generate(ctx, req)
	}
	return a.client.Generate(ctx, req)
}

func (a *OllamaAdapter) GenerateEmbedding(ctx context.Context, model string, text string) ([]float64, error) {
	if d := a.delegate(); d != nil {
		return d.GenerateEmbedding(ctx, model, text)
	}
	return a.client.GenerateEmbedding(ctx, model, text)
}

func (a *OllamaAdapter) GetDefaultModel() string {
	if d := a.delegate(); d != nil {
		return d.GetDefaultModel()
	}
	return a.client.GetDefaultModel()
}

func (a *OllamaAdapter) SetModel(model string) {
	if d := a.delegate(); d != nil {
		d.SetModel(model)
		return
	}
	a.client.SetModel(model)
}

func (a *OllamaAdapter) ModelExists(ctx context.Context, model string) bool {
	if d := a.delegate(); d != nil {
		return d.ModelExists(ctx, model)
	}
	return a.client.ModelExists(ctx, model)
}

// StreamingBackend

func (a *OllamaAdapter) ChatStream(ctx context.Context, model string, messages []llm.Message, callback llm.StreamCallback) error {
	if d := a.delegate(); d != nil {
		return d.ChatStream(ctx, model, messages, callback)
	}
	return a.client.ChatStream(ctx, model, messages, callback)
}

func (a *OllamaAdapter) ChatStreamWithOptions(ctx context.Context, model string, messages []llm.Message, opts *llm.Options, callback llm.StreamCallback) error {
	if d := a.delegate(); d != nil {
		return d.ChatStreamWithOptions(ctx, model, messages, opts, callback)
	}
	return a.client.ChatStreamWithOptions(ctx, model, messages, opts, callback)
}

func (a *OllamaAdapter) ChatStreamWithThinking(ctx context.Context, model string, messages []llm.Message, opts *llm.Options, callback llm.StreamCallback) error {
	if d := a.delegate(); d != nil {
		return d.ChatStreamWithThinking(ctx, model, messages, opts, callback)
	}
	return a.client.ChatStreamWithThinking(ctx, model, messages, opts, callback)
}

func (a *OllamaAdapter) ChatStreamWithTools(ctx context.Context, model string, messages []llm.Message, tools []llm.Tool, callback llm.StreamCallback) error {
	if d := a.delegate(); d != nil {
		return d.ChatStreamWithTools(ctx, model, messages, tools, callback)
	}
	return a.client.ChatStreamWithTools(ctx, model, messages, tools, callback)
}

func (a *OllamaAdapter) ChatStreamChan(ctx context.Context, model string, messages []llm.Message) <-chan llm.StreamChunk {
	if d := a.delegate(); d != nil {
		return d.ChatStreamChan(ctx, model, messages)
	}
	return a.client.ChatStreamChan(ctx, model, messages)
}

// ModelManager
//
// Listing follows chat, not management: the question "which models can I pick
// in this conversation" is a question about whatever is answering chat.

func (a *OllamaAdapter) ListModels(ctx context.Context) ([]llm.ModelInfo, error) {
	if d := a.delegate(); d != nil {
		return d.ListModels(ctx)
	}
	return a.client.ListModels(ctx)
}

func (a *OllamaAdapter) GetModel(ctx context.Context, name string) (*llm.ShowModelResponse, error) {
	if d := a.delegate(); d != nil {
		return d.GetModel(ctx, name)
	}
	return a.client.GetModel(ctx, name)
}

func (a *OllamaAdapter) ListRunningModels(ctx context.Context) ([]llm.RunningModel, error) {
	if d := a.delegate(); d != nil {
		return d.ListRunningModels(ctx)
	}
	return a.client.ListRunningModels(ctx)
}

func (a *OllamaAdapter) IsModelLoaded(ctx context.Context, modelName string) (bool, error) {
	if d := a.delegate(); d != nil {
		return d.IsModelLoaded(ctx, modelName)
	}
	return a.client.IsModelLoaded(ctx, modelName)
}

func (a *OllamaAdapter) FindFastestLoadedModel(ctx context.Context) string {
	if d := a.delegate(); d != nil {
		return d.FindFastestLoadedModel(ctx)
	}
	return a.client.FindFastestLoadedModel(ctx)
}

func (a *OllamaAdapter) UnloadModel(ctx context.Context, model string) error {
	if d := a.delegate(); d != nil {
		return d.UnloadModel(ctx, model)
	}
	return a.client.UnloadModel(ctx, model)
}

// ModelRegistrar / ModelPuller / ProcessManager
//
// NEVER delegated. These manage the Ollama installed on this machine --
// downloading a model, deleting one, registering a fine-tune, starting the
// server. Pointing chat at a rig on the network does not move the user's model
// library onto it, and an OpenAI-compatible endpoint has no equivalent of any
// of them.

func (a *OllamaAdapter) RegisterModel(ctx context.Context, name string, modelfileContent string) error {
	return a.client.CreateModel(ctx, name, modelfileContent)
}

func (a *OllamaAdapter) PullModel(ctx context.Context, name string, callback func(llm.PullProgress)) error {
	return a.client.PullModel(ctx, name, callback)
}

func (a *OllamaAdapter) DeleteModel(ctx context.Context, name string) error {
	return a.client.DeleteModel(ctx, name)
}

func (a *OllamaAdapter) EnsureRunning(ctx context.Context) error {
	return a.client.EnsureRunning(ctx)
}

func (a *OllamaAdapter) StartServer(ctx context.Context) error {
	return a.client.StartOllama(ctx)
}

func (a *OllamaAdapter) CheckRunning(ctx context.Context) error {
	return a.client.CheckRunning(ctx)
}

// sameServer answers whether two base URLs name the same listening socket —
// FINISH.md P0-1661.
//
// It exists because an exact string comparison would have left the defect live
// on every machine whose sweep spells the address the other way, and the sweep
// genuinely produces several spellings: `stack.json` is written by hand or by
// detection, `searchForChatBackend` builds its own, and a trailing slash
// survives from neither consistently.
//
// DELIBERATELY NARROW. It normalises scheme case, a trailing slash, and the
// loopback aliases `localhost` / `127.0.0.1` / `::1`, and nothing else. It does
// NOT resolve DNS or compare hosts for reachability: two names that happen to
// resolve to one machine are still two configurations, and treating them as one
// would swallow a genuinely separate server. The PORT is never normalised, for
// the same reason — a second engine on the same host is the case chat
// retargeting exists to serve.
func sameServer(a, b string) bool {
	norm := func(raw string) string {
		u, err := url.Parse(strings.TrimSuffix(strings.TrimSpace(raw), "/"))
		if err != nil || u.Host == "" {
			// Unparseable, so nothing can be claimed about it. Returning the
			// raw text means an unparseable pair can only match itself
			// verbatim, which is the conservative direction: it keeps the
			// delegate rather than silently refusing an adoption.
			return strings.TrimSuffix(strings.TrimSpace(raw), "/")
		}
		host := strings.ToLower(u.Hostname())
		if host == "localhost" || host == "127.0.0.1" || host == "::1" {
			host = "127.0.0.1"
		}
		port := u.Port()
		if port == "" {
			switch strings.ToLower(u.Scheme) {
			case "https":
				port = "443"
			default:
				port = "80"
			}
		}
		return strings.ToLower(u.Scheme) + "://" + host + ":" + port + strings.TrimSuffix(u.Path, "/")
	}
	return norm(a) == norm(b)
}
