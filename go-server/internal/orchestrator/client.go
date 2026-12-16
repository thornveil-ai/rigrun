// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Package orchestrator runs a cloud architect over the local three-model stack.
//
// The shape is deliberate. A frontier model is very good at deciding WHAT to
// build and what "done" means, and expensive to run over every token of an
// implementation. Local models are cheap enough to run in a loop and, on this
// hardware, fast enough that three of them fit on one card. So the architect
// spends its tokens on the spec and the judgement, and the stack spends its
// tokens on the work.
//
// The load-bearing artifact is the ACCEPTANCE CRITERION. The architect writes
// criteria before any code exists; the verifier grades against those criteria
// and never sees the coder's reasoning. That ordering is what stops the loop
// from degenerating into a model agreeing with itself — which is the failure
// mode every "AI reviews AI" design walks into when the reviewer is shown the
// author's justification first.
package orchestrator

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/thornveil-ai/rigrun/internal/offline"
)

// Message is one turn in an OpenAI-compatible chat request.
type Message struct {
	Role    string `json:"role"`
	Content string `json:"content"`
}

// Endpoint is an OpenAI-compatible chat endpoint.
//
// Local vLLM servers and OpenRouter differ only in whether APIKey is set, so
// one client covers both. Keeping them on one code path means the architect
// and the stack cannot drift apart in retry behaviour, timeout handling, or
// error reporting — the places where two near-identical clients always diverge.
type Endpoint struct {
	// BaseURL is the OpenAI-compatible root WITHOUT /v1.
	BaseURL string
	// Model is sent verbatim. There is no allowlist: the served model name is a
	// deployment fact, and a stale hardcoded list rejects working models while
	// never catching a genuinely wrong one.
	Model string
	// APIKey, when set, is sent as a bearer token. Empty for local endpoints.
	APIKey string
	// Referer and Title are OpenRouter attribution headers, ignored elsewhere.
	Referer string
	Title   string
}

// CallOptions tune a single completion.
type CallOptions struct {
	Temperature float64
	MaxTokens   int
	// JSONObject requests response_format=json_object. vLLM and OpenRouter both
	// honour it; it materially reduces the rate at which a model wraps JSON in
	// prose, though it does not eliminate it, so parsing still has to be
	// defensive.
	JSONObject bool
	// DisableThinking turns off a reasoning model's chain of thought.
	//
	// Measured, twice: Qwen3.8 spent 61,291 and then 182,439 characters purely
	// on reasoning for ordinary implementation tasks and emitted no code at all,
	// the second time consuming a 48,000-token ceiling. More budget cannot fix
	// that — the thinking expands to fill whatever it is given. Turning it off
	// is the only lever that changes the outcome.
	DisableThinking bool
	// OnToken, when set, switches the call to server-sent streaming and fires
	// once per delta as the model produces it.
	//
	// Callers still receive the whole document in Result — nothing downstream
	// parses partial JSON. This exists purely so a human can watch the model
	// work: a coder pass on a real task runs eight minutes, and eight minutes
	// of a spinner is indistinguishable from a hang.
	//
	// The callback runs on the reading goroutine, so it must not block.
	OnToken func(delta string)
	// NudgeOnEmpty is appended as a final user turn when a model produced only
	// reasoning and is being asked again with thinking disabled.
	//
	// Optional: the retry works without it. It exists so each role can restate
	// what shape of answer it wants, which is the part a model that talked
	// itself out of answering most needs reminding of.
	NudgeOnEmpty string
	// TaskID and Attempt tag events emitted from inside the client wrapper, so
	// a retry appears under the task it belongs to rather than under none.
	TaskID  string
	Attempt int
}

// Result is a completed call.
type Result struct {
	Content          string
	PromptTokens     int
	CompletionTokens int
	FinishReason     string
	Latency          time.Duration
}

// Truncated reports whether generation stopped at the token limit rather than
// finishing. A truncated response is almost always invalid JSON downstream, and
// saying so beats reporting an opaque parse error.
func (r Result) Truncated() bool { return r.FinishReason == "length" }

// Client performs non-streaming chat completions.
//
// Non-streaming is intentional: every consumer here needs a whole JSON document
// before it can act, so streaming would add partial-parse handling for no gain.
// The interactive chat path streams and is unaffected by this.
type Client struct {
	httpClient *http.Client
}

// NewClient returns a Client with the given per-request timeout.
//
// The timeout has to be generous. A 262k-context local model doing a real
// implementation can spend minutes on one call, and a timeout tuned for
// interactive chat turns that into a spurious failure partway through a run.
func NewClient(timeout time.Duration) *Client {
	if timeout <= 0 {
		timeout = 10 * time.Minute
	}
	return &Client{httpClient: &http.Client{Timeout: timeout}}
}

type chatRequest struct {
	Model          string          `json:"model"`
	Messages       []Message       `json:"messages"`
	Stream         bool            `json:"stream"`
	Temperature    float64         `json:"temperature,omitempty"`
	MaxTokens      int             `json:"max_tokens,omitempty"`
	ResponseFormat *responseFormat `json:"response_format,omitempty"`
	// ChatTemplateKwargs is a vLLM extension; ignored by servers that do not
	// understand it, which is why it is safe to send unconditionally.
	ChatTemplateKwargs map[string]any `json:"chat_template_kwargs,omitempty"`
	StreamOptions      *streamOptions `json:"stream_options,omitempty"`
}

type streamOptions struct {
	IncludeUsage bool `json:"include_usage"`
}

// chatChunk is one server-sent event from a streamed completion.
type chatChunk struct {
	Choices []struct {
		Delta struct {
			Content string `json:"content"`
			// Same split-field problem as the non-streaming path: whichever of
			// these the server uses, thinking is surfaced separately and never
			// merged into the answer.
			Reasoning        string `json:"reasoning"`
			ReasoningContent string `json:"reasoning_content"`
		} `json:"delta"`
		FinishReason string `json:"finish_reason"`
	} `json:"choices"`
	Usage *struct {
		PromptTokens     int `json:"prompt_tokens"`
		CompletionTokens int `json:"completion_tokens"`
	} `json:"usage"`
	Error *struct {
		Message string `json:"message"`
	} `json:"error"`
}

type responseFormat struct {
	Type string `json:"type"`
}

type chatResponse struct {
	Choices []struct {
		Message struct {
			Content string `json:"content"`
			// vLLM with a reasoning parser splits thinking out of content. We
			// read it only to diagnose an empty content field; it is never
			// merged into the answer. Merging it is exactly the leak that put
			// "<think>...</think>4" in front of a user asking what 2+2 is.
			//
			// The field name is not stable across servers or model families:
			// vLLM 0.19 emits "reasoning" for Qwen3.x while OpenRouter and
			// older builds emit "reasoning_content". Reading only one of them
			// turns "the model spent its whole budget thinking" into a bare
			// "empty content", which sends you looking in the wrong place.
			Reasoning        string `json:"reasoning"`
			ReasoningContent string `json:"reasoning_content"`
		} `json:"message"`
		FinishReason string `json:"finish_reason"`
	} `json:"choices"`
	Usage struct {
		PromptTokens     int `json:"prompt_tokens"`
		CompletionTokens int `json:"completion_tokens"`
	} `json:"usage"`
	Error *struct {
		Message string `json:"message"`
		Type    string `json:"type"`
	} `json:"error"`
}

// Complete performs one chat completion against ep.
// Complete calls the endpoint, clamping an over-large token budget once rather
// than failing outright.
//
// A budget is configured per role but enforced per model, and nothing checked
// that the two agreed. The attack-test writer asked a 131072-window model for
// 200000 tokens; vLLM rejects that with a 400 before generating anything, the
// caller swallowed the error, and the breaker gate reported "no finding
// reproduced" for every run in the series — which reads as the code having
// withstood attack when the attack never ran. A configuration mismatch should
// cost a slower call, never a silently disabled gate.
func (c *Client) Complete(ctx context.Context, ep Endpoint, msgs []Message, opts CallOptions) (Result, error) {
	res, err := c.complete(ctx, ep, msgs, opts)
	if err == nil {
		return res, nil
	}
	limit, ok := budgetCeilingFrom(err)
	if !ok || opts.MaxTokens <= 0 || opts.MaxTokens <= limit {
		return res, err
	}
	// Half the window, not all of it: the server's ceiling covers prompt AND
	// completion together, so asking for the whole thing fails again the moment
	// there is a prompt.
	clamped := opts
	clamped.MaxTokens = limit / 2
	if clamped.MaxTokens <= 0 {
		return res, err
	}
	return c.complete(ctx, ep, msgs, clamped)
}

// budgetCeilingFrom recovers the model's own limit from a rejection.
//
// The server states it plainly — "max_tokens=200000 cannot be greater than
// max_model_len=max_total_tokens=131072" — which is more reliable than any
// number this process could guess about a model it does not host.
func budgetCeilingFrom(err error) (int, bool) {
	var ee *EndpointError
	if !errors.As(err, &ee) {
		return 0, false
	}
	m := budgetCeilingRe.FindStringSubmatch(ee.Upstream)
	if m == nil {
		return 0, false
	}
	n, convErr := strconv.Atoi(m[1])
	if convErr != nil || n <= 0 {
		return 0, false
	}
	return n, true
}

var budgetCeilingRe = regexp.MustCompile(`max_model_len=(?:max_total_tokens=)?(\d+)`)

func (c *Client) complete(ctx context.Context, ep Endpoint, msgs []Message, opts CallOptions) (Result, error) {
	if strings.TrimSpace(ep.BaseURL) == "" {
		return Result{}, fmt.Errorf("endpoint has no base URL")
	}
	if strings.TrimSpace(ep.Model) == "" {
		return Result{}, fmt.Errorf("endpoint has no model name")
	}

	// Guided-JSON calls are never streamed.
	//
	// This began as a guess that structured output plus streaming was the fatal
	// combination, because the first EngineDeadError arrived on a json_object
	// call with nanobind warnings from compile_json_schema alongside it. That
	// guess was wrong, and the correction is worth keeping: the SECOND crash of
	// the same endpoint came from an escalation call carrying no json_object at
	// all. Streaming alone is what kills that build; the JSON was incidental.
	//
	// The rule survives on its own merits — nothing downstream can act on a
	// partial JSON document, so streaming one buys nothing — but which roles
	// stream is now decided per call site, by whether that ENDPOINT tolerates
	// it. See tokenSink.
	streaming := opts.OnToken != nil && !opts.JSONObject
	reqBody := chatRequest{
		Model:       ep.Model,
		Messages:    msgs,
		Stream:      streaming,
		Temperature: opts.Temperature,
		MaxTokens:   opts.MaxTokens,
	}
	if streaming {
		// Without this vLLM omits usage from a streamed response entirely, and
		// the run's token accounting silently reads zero for every call.
		reqBody.StreamOptions = &streamOptions{IncludeUsage: true}
	}
	if opts.JSONObject {
		reqBody.ResponseFormat = &responseFormat{Type: "json_object"}
	}
	if opts.DisableThinking {
		reqBody.ChatTemplateKwargs = map[string]any{"enable_thinking": false}
	}

	payload, err := json.Marshal(reqBody)
	if err != nil {
		return Result{}, fmt.Errorf("encode request: %w", err)
	}

	url := NormalizeBaseURL(ep.BaseURL) + "/v1/chat/completions"
	if err := offline.ValidateURLForOfflineMode(url); err != nil {
		return Result{}, fmt.Errorf("call %s (%s): %w", ep.Model, ep.BaseURL, err)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(payload))
	if err != nil {
		return Result{}, fmt.Errorf("build request: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")
	if ep.APIKey != "" {
		req.Header.Set("Authorization", "Bearer "+ep.APIKey)
	}
	if ep.Referer != "" {
		req.Header.Set("HTTP-Referer", ep.Referer)
	}
	if ep.Title != "" {
		req.Header.Set("X-Title", ep.Title)
	}

	start := time.Now()
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return Result{}, fmt.Errorf("call %s (%s): %w", ep.Model, ep.BaseURL, err)
	}
	defer func() { _ = resp.Body.Close() }()

	// Only read as a stream if the server actually sent one.
	//
	// `stream: true` is a request, not a guarantee: a proxy or a server that
	// does not implement it answers with an ordinary JSON body, and looking for
	// `data:` frames in that finds nothing and reports the model as having said
	// nothing at all. Branching on what came back keeps those endpoints working
	// exactly as they did before streaming existed.
	if streaming && resp.StatusCode == http.StatusOK &&
		strings.Contains(resp.Header.Get("Content-Type"), "text/event-stream") {
		return c.readStream(resp.Body, ep, opts.OnToken, start)
	}

	// Cap the read. A misconfigured URL pointing at something that is not an
	// LLM server should not stream an unbounded body into memory.
	body, err := io.ReadAll(io.LimitReader(resp.Body, 32<<20))
	if err != nil {
		return Result{}, fmt.Errorf("read response from %s: %w", ep.Model, err)
	}

	if resp.StatusCode != http.StatusOK {
		// Surface the upstream message when there is one — "model not found"
		// is a fixable configuration error and must not be flattened to a bare
		// status code.
		var parsed chatResponse
		upstream := ""
		if json.Unmarshal(body, &parsed) == nil && parsed.Error != nil {
			upstream = parsed.Error.Message
		}
		if upstream == "" {
			upstream = string(body)
			if len(upstream) > 400 {
				upstream = upstream[:400] + "…"
			}
		}
		return Result{}, &EndpointError{
			Model:      ep.Model,
			BaseURL:    ep.BaseURL,
			StatusCode: resp.StatusCode,
			Upstream:   upstream,
		}
	}

	var parsed chatResponse
	if err := json.Unmarshal(body, &parsed); err != nil {
		return Result{}, fmt.Errorf("decode response from %s: %w", ep.Model, err)
	}
	if parsed.Error != nil && parsed.Error.Message != "" {
		return Result{}, fmt.Errorf("%s: %s", ep.Model, parsed.Error.Message)
	}
	if len(parsed.Choices) == 0 {
		return Result{}, fmt.Errorf("%s returned no choices", ep.Model)
	}

	choice := parsed.Choices[0]
	content := choice.Message.Content
	if strings.TrimSpace(content) == "" {
		// Empty content with reasoning present means the model spent its whole
		// budget thinking. Report that specifically — including how much it
		// thought — rather than passing an empty string down to a parser that
		// will blame malformed JSON.
		reasoning := choice.Message.Reasoning
		if reasoning == "" {
			reasoning = choice.Message.ReasoningContent
		}
		if strings.TrimSpace(reasoning) != "" {
			// Two different failures wear the same face here, and they need
			// opposite fixes:
			//
			//   finish_reason "length" — it ran out of budget mid-thought.
			//     Raising max_tokens helps.
			//   finish_reason "stop"   — it decided it was DONE while having
			//     emitted only reasoning. More budget changes nothing; the
			//     model has to be told to answer.
			//
			// Advising "raise max_tokens" for the second case sends you to
			// change a setting that cannot possibly help.
			return Result{}, &EmptyAnswerError{
				Model:         ep.Model,
				ReasoningLen:  len(reasoning),
				FinishReason:  choice.FinishReason,
				CompletionLen: parsed.Usage.CompletionTokens,
				Advice:        emptyAnswerAdvice(choice.FinishReason),
			}
		}
		return Result{}, fmt.Errorf("%s returned empty content (finish_reason=%q)", ep.Model, choice.FinishReason)
	}

	return Result{
		Content:          content,
		PromptTokens:     parsed.Usage.PromptTokens,
		CompletionTokens: parsed.Usage.CompletionTokens,
		FinishReason:     choice.FinishReason,
		Latency:          time.Since(start),
	}, nil
}

// EmptyAnswerError is returned when a reasoning model produced only thinking.
//
// It is a distinct type because the caller can recover from it: nudging the
// model to answer immediately usually works, whereas the generic transport
// errors it used to be indistinguishable from cannot be retried usefully.
type EmptyAnswerError struct {
	Model         string
	ReasoningLen  int
	FinishReason  string
	CompletionLen int
	Advice        string
}

func (e *EmptyAnswerError) Error() string {
	return fmt.Sprintf("%s produced %d chars of reasoning and no answer (finish_reason=%q, completion_tokens=%d); %s",
		e.Model, e.ReasoningLen, e.FinishReason, e.CompletionLen, e.Advice)
}

// Recoverable reports whether a nudge is worth trying.
//
// Only when the model stopped of its own accord. If it hit the token ceiling,
// re-asking with the same ceiling produces the same result.
func (e *EmptyAnswerError) Recoverable() bool { return e.FinishReason != "length" }

// emptyAnswerAdvice names the only lever that can change the outcome.
//
// Shared by the streaming and non-streaming paths deliberately: two copies of
// this rule would drift, and the whole value of the message is that it stops
// you changing a setting that cannot possibly help.
func emptyAnswerAdvice(finishReason string) string {
	if finishReason == "length" {
		return "raise max_tokens"
	}
	return "the model has to be prompted to answer, not given more budget"
}

// readStream consumes an OpenAI-style SSE completion, forwarding each content
// delta to onToken and returning the assembled Result.
//
// Only content deltas are forwarded. Reasoning deltas are counted but not
// emitted: showing a model's chain of thought in the activity feed is the same
// leak the non-streaming path guards against, and on a reasoning model it would
// bury the actual work under tens of thousands of characters of deliberation.
func (c *Client) readStream(body io.Reader, ep Endpoint, onToken func(string), start time.Time) (Result, error) {
	var (
		content      strings.Builder
		reasoningLen int
		finish       string
		promptTok    int
		completedTok int
	)

	sc := bufio.NewScanner(body)
	// Generated lines can be long; the default 64KiB scanner limit would error
	// mid-stream on a model that emits a large single chunk.
	sc.Buffer(make([]byte, 0, 64*1024), 8<<20)

	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" || !strings.HasPrefix(line, "data:") {
			continue
		}
		data := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
		if data == "[DONE]" {
			break
		}

		var chunk chatChunk
		if err := json.Unmarshal([]byte(data), &chunk); err != nil {
			// A single malformed frame is not worth failing a multi-minute
			// call over; the assembled content is still checked by the caller.
			continue
		}
		if chunk.Error != nil && chunk.Error.Message != "" {
			return Result{}, fmt.Errorf("%s: %s", ep.Model, chunk.Error.Message)
		}
		if chunk.Usage != nil {
			promptTok = chunk.Usage.PromptTokens
			completedTok = chunk.Usage.CompletionTokens
		}
		for _, ch := range chunk.Choices {
			if ch.FinishReason != "" {
				finish = ch.FinishReason
			}
			reasoningLen += len(ch.Delta.Reasoning) + len(ch.Delta.ReasoningContent)
			if ch.Delta.Content == "" {
				continue
			}
			content.WriteString(ch.Delta.Content)
			onToken(ch.Delta.Content)
		}
	}
	if err := sc.Err(); err != nil {
		return Result{}, fmt.Errorf("read stream from %s: %w", ep.Model, err)
	}

	out := content.String()
	if strings.TrimSpace(out) == "" {
		// Same diagnosis the non-streaming path makes, and for the same reason:
		// "empty content" on a reasoning model almost always means the budget
		// went to thinking, and saying so points at the actual fix.
		return Result{}, &EmptyAnswerError{
			Model:         ep.Model,
			ReasoningLen:  reasoningLen,
			FinishReason:  finish,
			CompletionLen: completedTok,
			Advice:        emptyAnswerAdvice(finish),
		}
	}

	return Result{
		Content:          out,
		PromptTokens:     promptTok,
		CompletionTokens: completedTok,
		FinishReason:     finish,
		Latency:          time.Since(start),
	}, nil
}

// EndpointError is a non-200 from a model endpoint, named in plain language.
//
// The status code alone sends you to the wrong place. A run that stopped
// because an OpenRouter account is out of credit, a run that stopped because a
// key is wrong, and a run that stopped because a local engine died are three
// different problems with three different fixes, and "returned HTTP 402" is a
// number the person reading it has to go look up.
//
// This matters most for the paid architect: every failure mode of a hosted
// endpoint is a billing or quota condition that a local vLLM never produces, so
// the first time they appear must not be as an opaque string in a run that has
// already burned an hour of local compute.
type EndpointError struct {
	Model      string
	BaseURL    string
	StatusCode int
	// Upstream is the server's own message, kept verbatim.
	Upstream string
}

func (e *EndpointError) Error() string {
	return fmt.Sprintf("%s at %s: %s (HTTP %d: %s)",
		e.Model, e.BaseURL, e.Diagnosis(), e.StatusCode, e.Upstream)
}

// Diagnosis states what actually went wrong and what to do about it.
func (e *EndpointError) Diagnosis() string {
	switch e.StatusCode {
	case http.StatusUnauthorized:
		return "the API key was rejected — check the key is set and still valid"
	case http.StatusPaymentRequired:
		return "the account is out of credit — add funds or switch the architect to a local model"
	case http.StatusTooManyRequests:
		return "rate limited — wait and retry, or use a model with more headroom"
	case http.StatusNotFound:
		return "no such model at this endpoint — check the model name is served here"
	case http.StatusRequestEntityTooLarge:
		return "the request exceeded the endpoint's context limit — the task carries too much prior code"
	}
	if e.StatusCode >= 500 {
		// What killed the breaker: the process is gone, not misconfigured.
		return "the endpoint failed or died mid-request — check the model server is still running"
	}
	return "the endpoint rejected the request"
}

// Recoverable reports whether retrying the same request could succeed.
//
// Rate limiting is temporary. A rejected key, an empty account and a missing
// model are not, and retrying them just spends the attempt budget arriving at
// the same answer.
func (e *EndpointError) Recoverable() bool {
	return e.StatusCode == http.StatusTooManyRequests || e.StatusCode >= 500
}

// NormalizeBaseURL trims a trailing /v1 so a user can paste the URL their
// provider actually documents.
//
// The convention here is that BaseURL names the server and the caller appends
// /v1/chat/completions. Every provider's own docs disagree: OpenRouter tells you
// the base URL is https://openrouter.ai/api/v1, and so do OpenAI, Together and
// vLLM's own README. Pasting the documented value produced /api/v1/v1/... — and
// OpenRouter answers that with a 404 whose body is its marketing homepage, so
// the failure surfaced as a wall of HTML rather than "wrong URL". A whole sweep
// planned zero tasks in two seconds behind it.
//
// Being right about the convention does not help someone at the settings box, so
// accept both spellings. Only a trailing segment is touched; a path that merely
// contains v1 elsewhere (a proxy at /v1/upstream/openai) is left alone.
func NormalizeBaseURL(raw string) string {
	u := strings.TrimSpace(raw)
	u = strings.TrimSuffix(u, "/")
	for _, suffix := range []string{"/v1/chat/completions", "/chat/completions", "/v1"} {
		if strings.HasSuffix(u, suffix) {
			return strings.TrimSuffix(u, suffix)
		}
	}
	return u
}
