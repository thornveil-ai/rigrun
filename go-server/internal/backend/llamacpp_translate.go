// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package backend

import (
	"encoding/base64"
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"github.com/thornveil-ai/rigrun/internal/llm"
)

// OpenAI-compatible request/response types used by llama.cpp server

// openAIChatRequest is the OpenAI-compatible chat completions request.
type openAIChatRequest struct {
	Model           string                `json:"model"`
	Messages        []openAIChatMsg       `json:"messages"`
	Stream          bool                  `json:"stream"`
	Temperature     *float64              `json:"temperature,omitempty"`
	TopP            *float64              `json:"top_p,omitempty"`
	MaxTokens       *int                  `json:"max_tokens,omitempty"`
	Stop            []string              `json:"stop,omitempty"`
	Tools           []openAITool          `json:"tools,omitempty"`
	Seed            *int                  `json:"seed,omitempty"`
	NCtx            int                   `json:"n_ctx,omitempty"`
	ReasoningFormat string                `json:"reasoning_format,omitempty"` // "none" to disable thinking
	Logprobs        bool                  `json:"logprobs,omitempty"`
	TopLogprobs     int                   `json:"top_logprobs,omitempty"`
	ResponseFormat  *openAIResponseFormat `json:"response_format,omitempty"` // {type:"json_object"} for guided JSON

	// StreamOptions must be set for a STREAMING request to receive token
	// counts. An OpenAI-compatible server sends no usage block while streaming
	// unless include_usage is asked for, so without this every streamed
	// response reported 0 prompt and 0 completion tokens — and the code that
	// reads chunk.Usage, the cost tracker, and the metadata footer were all
	// correct and all fed nothing.
	StreamOptions *openAIStreamOptions `json:"stream_options,omitempty"`
}

// openAIStreamOptions carries per-stream flags. Only include_usage matters here.
type openAIStreamOptions struct {
	IncludeUsage bool `json:"include_usage"`
}

// openAIResponseFormat constrains the model's output format (vLLM guided decoding).
type openAIResponseFormat struct {
	Type string `json:"type"` // "json_object"
}

// openAIChatMsg is an OpenAI-compatible chat message.
type openAIChatMsg struct {
	Role    string `json:"role"`
	Content string `json:"content"`

	// Images is REQUEST-ONLY: base64 image data, no data-URI prefix, exactly
	// as llm.Message carries it. `json:"-"` because the wire form is not a
	// sibling field -- MarshalJSON folds these into `content` as OpenAI
	// multimodal parts. Decoding a response never sets it.
	//
	// Before this existed, ollamaMessagesToOpenAI copied Role and Content and
	// silently dropped the images the vision path had just resolved,
	// injected and logged. The model answered from the text alone and
	// confabulated; nothing in the logs said the image had gone.
	Images []string `json:"-"`

	// Reasoning models split chain-of-thought out of Content when the server
	// runs a reasoning parser. There is no single field name for it across
	// OpenAI-compatible servers, so accept both:
	//
	//   reasoning_content — DeepSeek's original name, used by several servers
	//   reasoning         — what vLLM 0.19.x actually emits
	//
	// Only the first was declared here, so against vLLM the field never
	// unmarshalled and every reasoning token was silently discarded at the
	// parse boundary. Verified on the wire: a 252-chunk vLLM stream reached
	// the client as 8 chunks, all the thinking gone. Use ReasoningText()
	// rather than either field directly.
	ReasoningContent string           `json:"reasoning_content,omitempty"`
	Reasoning        string           `json:"reasoning,omitempty"`
	ToolCalls        []openAIToolCall `json:"tool_calls,omitempty"`
}

// ReasoningText returns whichever reasoning field the upstream populated.
// MarshalJSON emits the OpenAI multimodal shape when this message carries
// images, and the ordinary string form when it does not.
//
// With no images the output is byte-for-byte what it was before images
// existed here, which is the property that makes this safe to add to a path
// every single chat turn takes.
func (m openAIChatMsg) MarshalJSON() ([]byte, error) {
	type plain openAIChatMsg // no MarshalJSON, so this does not recurse
	if len(m.Images) == 0 {
		return json.Marshal(plain(m))
	}

	parts := make([]any, 0, 1+len(m.Images))
	if m.Content != "" {
		parts = append(parts, map[string]any{"type": "text", "text": m.Content})
	}
	for _, b64 := range m.Images {
		parts = append(parts, map[string]any{
			"type":      "image_url",
			"image_url": map[string]any{"url": imageDataURI(b64)},
		})
	}

	// Marshal the plain form first so every OTHER field keeps its tag and
	// omitempty behaviour, then replace just `content`. Rebuilding the object
	// by hand here would silently drop any field added to the struct later.
	encoded, err := json.Marshal(plain(m))
	if err != nil {
		return nil, err
	}
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(encoded, &obj); err != nil {
		return nil, err
	}
	partsJSON, err := json.Marshal(parts)
	if err != nil {
		return nil, err
	}
	obj["content"] = partsJSON
	return json.Marshal(obj)
}

// imageDataURI turns raw base64 image data into the data: URI the OpenAI
// multimodal format expects.
//
// The media type is SNIFFED, not assumed. llm.Message.Images carries base64
// and no type, so defaulting to image/png would put a JPEG on the wire under
// the wrong label. http.DetectContentType needs only the first few bytes;
// 64 base64 chars decode to 48, which is enough for every image magic number
// it knows. If the prefix will not decode, the bytes are not an image this
// function can describe, and application/octet-stream is the honest answer.
func imageDataURI(b64 string) string {
	const sniffChars = 64 // multiple of 4, decodes cleanly
	head := b64
	if len(head) > sniffChars {
		head = head[:sniffChars]
	}
	mediaType := "application/octet-stream"
	if decoded, err := base64.StdEncoding.DecodeString(head); err == nil && len(decoded) > 0 {
		mediaType = http.DetectContentType(decoded)
	}
	return "data:" + mediaType + ";base64," + b64
}

func (m openAIChatMsg) ReasoningText() string {
	if m.ReasoningContent != "" {
		return m.ReasoningContent
	}
	return m.Reasoning
}

// openAITool is an OpenAI-compatible tool definition.
type openAITool struct {
	Type     string         `json:"type"`
	Function openAIFunction `json:"function"`
}

// openAIFunction is a function definition within a tool.
type openAIFunction struct {
	Name        string      `json:"name"`
	Description string      `json:"description"`
	Parameters  interface{} `json:"parameters"`
}

// openAIToolCall is a tool call from the model.
type openAIToolCall struct {
	ID       string             `json:"id"`
	Type     string             `json:"type"`
	Function openAIFunctionCall `json:"function"`
}

// openAIFunctionCall is the function invocation details.
type openAIFunctionCall struct {
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
}

// openAIChatResponse is the OpenAI-compatible chat completions response.
type openAIChatResponse struct {
	ID      string         `json:"id"`
	Object  string         `json:"object"`
	Created int64          `json:"created"`
	Model   string         `json:"model"`
	Choices []openAIChoice `json:"choices"`
	Usage   openAIUsage    `json:"usage"`
}

// openAIChoice is a single completion choice.
type openAIChoice struct {
	Index        int            `json:"index"`
	Message      openAIChatMsg  `json:"message"`
	Delta        *openAIChatMsg `json:"delta,omitempty"`
	FinishReason string         `json:"finish_reason"`
}

// openAIUsage contains token usage information.
type openAIUsage struct {
	PromptTokens     int `json:"prompt_tokens"`
	CompletionTokens int `json:"completion_tokens"`
	TotalTokens      int `json:"total_tokens"`
}

// openAICompletionRequest is the OpenAI-compatible completions request.
type openAICompletionRequest struct {
	Model       string   `json:"model"`
	Prompt      string   `json:"prompt"`
	Stream      bool     `json:"stream"`
	Temperature *float64 `json:"temperature,omitempty"`
	MaxTokens   *int     `json:"max_tokens,omitempty"`
	Stop        []string `json:"stop,omitempty"`
}

// openAICompletionResponse is the OpenAI-compatible completions response.
type openAICompletionResponse struct {
	ID      string                   `json:"id"`
	Object  string                   `json:"object"`
	Created int64                    `json:"created"`
	Model   string                   `json:"model"`
	Choices []openAICompletionChoice `json:"choices"`
	Usage   openAIUsage              `json:"usage"`
}

// openAICompletionChoice is a single completion choice.
type openAICompletionChoice struct {
	Index        int    `json:"index"`
	Text         string `json:"text"`
	FinishReason string `json:"finish_reason"`
}

// openAIEmbeddingRequest is the OpenAI-compatible embeddings request.
type openAIEmbeddingRequest struct {
	Model string `json:"model"`
	Input string `json:"input"`
}

// openAIEmbeddingResponse is the OpenAI-compatible embeddings response.
type openAIEmbeddingResponse struct {
	Object string            `json:"object"`
	Data   []openAIEmbedding `json:"data"`
	Usage  openAIUsage       `json:"usage"`
}

// openAIEmbedding is a single embedding vector.
type openAIEmbedding struct {
	Object    string    `json:"object"`
	Index     int       `json:"index"`
	Embedding []float64 `json:"embedding"`
}

// openAIModelList is the response from GET /v1/models.
type openAIModelList struct {
	Object string        `json:"object"`
	Data   []openAIModel `json:"data"`
}

// openAIModel is a single model entry.
type openAIModel struct {
	ID      string `json:"id"`
	Object  string `json:"object"`
	Created int64  `json:"created"`
	OwnedBy string `json:"owned_by"`
}

// llamaCppHealth is the response from GET /health.
type llamaCppHealth struct {
	Status string `json:"status"` // "ok", "loading model", "error"
}

// llamaCppSlot represents a model slot from GET /slots.
type llamaCppSlot struct {
	ID       int    `json:"id"`
	Model    string `json:"model"`
	State    int    `json:"state"` // 0=idle, 1=processing
	NCtx     int    `json:"n_ctx"`
	NPredict int    `json:"n_predict"`
}

// openAIStreamChunk is a single SSE chunk from streaming completions.
type openAIStreamChunk struct {
	ID      string               `json:"id"`
	Object  string               `json:"object"`
	Created int64                `json:"created"`
	Model   string               `json:"model"`
	Choices []openAIStreamChoice `json:"choices"`
	Usage   *openAIUsage         `json:"usage,omitempty"`
}

// openAILogprobs holds per-token log probability information.
type openAILogprobs struct {
	Content []openAILogprobEntry `json:"content,omitempty"`
}

// openAILogprobEntry holds logprob for a single token.
type openAILogprobEntry struct {
	Token   string  `json:"token"`
	Logprob float64 `json:"logprob"`
}

// openAIStreamChoice is a single choice in a streaming chunk.
type openAIStreamChoice struct {
	Index        int             `json:"index"`
	Delta        openAIChatMsg   `json:"delta"`
	FinishReason string          `json:"finish_reason"`
	Logprobs     *openAILogprobs `json:"logprobs,omitempty"`
}

// Translation functions: Ollama types <-> OpenAI types

// ollamaMessagesToOpenAI converts llm.Message slice to OpenAI format.
// It consolidates all leading system messages into a single system message
// because Gemma 4/3.5 chat templates only allow ONE system message at position 0.
// Multiple system messages cause a Jinja exception:
//
//	"System message must be at the beginning."
func ollamaMessagesToOpenAI(msgs []llm.Message) []openAIChatMsg {
	// Count consecutive leading system messages.
	sysCount := 0
	for _, m := range msgs {
		if m.Role == "system" {
			sysCount++
		} else {
			break
		}
	}

	// Fast path: 0 or 1 system messages — no consolidation needed.
	if sysCount <= 1 {
		result := make([]openAIChatMsg, len(msgs))
		for i, m := range msgs {
			result[i] = openAIChatMsg{
				Role:    m.Role,
				Content: m.Content,
				Images:  m.Images,
			}
			if len(m.ToolCalls) > 0 {
				result[i].ToolCalls = convertToolCalls(m.ToolCalls)
			}
		}
		return result
	}

	// Consolidate all leading system messages into one.
	var sb strings.Builder
	for i := 0; i < sysCount; i++ {
		if i > 0 {
			sb.WriteString("\n\n")
		}
		sb.WriteString(msgs[i].Content)
	}

	result := make([]openAIChatMsg, 0, 1+len(msgs)-sysCount)
	result = append(result, openAIChatMsg{
		Role:    "system",
		Content: sb.String(),
	})

	// Append remaining non-system messages.
	for _, m := range msgs[sysCount:] {
		msg := openAIChatMsg{
			Role:    m.Role,
			Content: m.Content,
			// This branch runs whenever there are two or more leading system
			// messages -- which the skills injection produces -- so it is not the
			// rare path it looks like, and it dropped images exactly like the
			// fast path above.
			Images: m.Images,
		}
		if len(m.ToolCalls) > 0 {
			msg.ToolCalls = convertToolCalls(m.ToolCalls)
		}
		result = append(result, msg)
	}

	return result
}

// convertToolCalls converts ollama ToolCalls to OpenAI format.
// TOOL-CALL ARGUMENT MARSHALLING
//
// OpenAI carries function arguments as a JSON *string*; llm.ToolFunction holds
// them as map[string]interface{}. Every conversion between the two used to
// copy Name only and silently drop Arguments, in all three directions.
//
// That broke the agentic tool loop completely. internal/tools registers Read,
// Write, Edit, Glob, Grep and Bash, and agentic_handlers.go passes
// tc.Function.Arguments straight through as ToolInput, as the params for the
// permission gate (NeedsPermissionWithParams), and as Params on execution. All
// three received nil, so:
//
//	model emits  web_search({"query":"X"})
//	executor gets  Params: map[string]interface{}(nil)
//
// The tool runs with no arguments, and the params-sensitive permission check
// evaluates an empty map. Write(path, content) writes nothing. History replay
// is corrupted too — prior tool calls go back to the model as a bare name.

// toolArgsToJSON renders arguments for the wire. Always returns valid JSON:
// OpenAI-compatible servers reject a missing or non-JSON arguments field, and
// "{}" is the correct representation of a call with no parameters.
func toolArgsToJSON(args map[string]interface{}) string {
	if len(args) == 0 {
		return "{}"
	}
	b, err := json.Marshal(args)
	if err != nil {
		// Unmarshalable arguments are a programming error upstream, not a
		// reason to emit a malformed request body.
		return "{}"
	}
	return string(b)
}

// toolArgsFromJSON parses arguments off the wire.
//
// A malformed or non-object payload is preserved under "_raw" rather than
// discarded, matching the Realtime bridge's contract: a check that gates on
// arguments must be able to see that something arrived and could not be
// parsed, instead of an empty map that is indistinguishable from a call with
// no parameters.
func toolArgsFromJSON(raw string) map[string]interface{} {
	if strings.TrimSpace(raw) == "" {
		return map[string]interface{}{}
	}
	var out map[string]interface{}
	if err := json.Unmarshal([]byte(raw), &out); err != nil || out == nil {
		return map[string]interface{}{"_raw": raw}
	}
	return out
}

func convertToolCalls(tcs []llm.ToolCall) []openAIToolCall {
	result := make([]openAIToolCall, len(tcs))
	for i, tc := range tcs {
		result[i] = openAIToolCall{
			Type: "function",
			Function: openAIFunctionCall{
				Name:      tc.Function.Name,
				Arguments: toolArgsToJSON(tc.Function.Arguments),
			},
		}
	}
	return result
}

// ollamaToolsToOpenAI converts llm.Tool slice to OpenAI format.
func ollamaToolsToOpenAI(tools []llm.Tool) []openAITool {
	result := make([]openAITool, len(tools))
	for i, t := range tools {
		result[i] = openAITool{
			Type: t.Type,
			Function: openAIFunction{
				Name:        t.Function.Name,
				Description: t.Function.Description,
				Parameters:  t.Function.Parameters,
			},
		}
	}
	return result
}

// ollamaOptsToOpenAI extracts OpenAI-compatible parameters from llm.Options.
func ollamaOptsToOpenAI(opts *llm.Options) (temp *float64, topP *float64, maxTok *int, stop []string, seed *int) {
	if opts == nil {
		return
	}
	if opts.Temperature != 0 {
		t := opts.Temperature
		temp = &t
	}
	if opts.TopP != 0 {
		p := opts.TopP
		topP = &p
	}
	if opts.NumPredict != 0 {
		n := opts.NumPredict
		maxTok = &n
	}
	if len(opts.Stop) > 0 {
		stop = opts.Stop
	}
	if opts.Seed != 0 {
		s := opts.Seed
		seed = &s
	}
	return
}

// openAIResponseToOllamaChat converts an OpenAI chat response to llm.ChatResponse.
func openAIResponseToOllamaChat(resp openAIChatResponse) *llm.ChatResponse {
	result := &llm.ChatResponse{
		Model:     resp.Model,
		CreatedAt: time.Unix(resp.Created, 0),
		Done:      true,
	}

	if len(resp.Choices) > 0 {
		choice := resp.Choices[0]
		content := choice.Message.Content

		// Reasoning models return thinking in a separate field. Keep it
		// separate here too, in Message.Thinking, exactly as the streaming path
		// does via StreamChunk.Thinking.
		//
		// Must go through ReasoningText(): this path read ReasoningContent
		// directly while only the streaming path was updated, so against vLLM
		// — which emits `reasoning`, not `reasoning_content` — the field never
		// unmarshalled here. A reasoning-only response then produced
		// content == "" and was returned as a 200 with an empty assistant
		// message, cached, and written back to memory as if it had succeeded.
		//
		// The first fix for that merged reasoning INTO content as
		// "<think>...</think>" + content. That removed the empty answers and
		// introduced a worse leak: a complete answer was prefixed with the
		// model's raw thinking, so /v1/chat/completions returned
		// "<think>We need to answer with just the number...</think>\n\n4" for
		// "what is 2+2". Every consumer that did not happen to strip think tags
		// — the plain HTTP API, plan generation, anything parsing JSON out of a
		// completion — saw reasoning pasted onto the front of its answer.
		reasoning := choice.Message.ReasoningText()

		// Degenerate case only: the model spent its whole budget thinking and
		// emitted no content. That is a truncated generation, but returning an
		// empty assistant message would report it as a successful empty answer.
		// Surfacing the reasoning is the lesser evil until the truncation is
		// reported as the error it is.
		if content == "" && reasoning != "" {
			content = "<think>" + reasoning + "</think>"
		}

		result.Message = llm.Message{
			Role:     choice.Message.Role,
			Content:  content,
			Thinking: reasoning,
		}
		if choice.FinishReason != "" {
			result.DoneReason = choice.FinishReason
		}
		// Convert tool calls
		if len(choice.Message.ToolCalls) > 0 {
			result.Message.ToolCalls = make([]llm.ToolCall, len(choice.Message.ToolCalls))
			for i, tc := range choice.Message.ToolCalls {
				result.Message.ToolCalls[i] = llm.ToolCall{
					Function: llm.ToolFunction{
						Name:      tc.Function.Name,
						Arguments: toolArgsFromJSON(tc.Function.Arguments),
					},
				}
			}
		}
	}

	result.PromptEvalCount = resp.Usage.PromptTokens
	result.EvalCount = resp.Usage.CompletionTokens

	return result
}

// openAIResponseToOllamaGenerate converts an OpenAI completion response to llm.GenerateResponse.
func openAIResponseToOllamaGenerate(resp openAICompletionResponse) *llm.GenerateResponse {
	result := &llm.GenerateResponse{
		Model:     resp.Model,
		CreatedAt: time.Unix(resp.Created, 0),
		Done:      true,
	}

	if len(resp.Choices) > 0 {
		result.Response = resp.Choices[0].Text
		if resp.Choices[0].FinishReason != "" {
			result.DoneReason = resp.Choices[0].FinishReason
		}
	}

	result.PromptEvalCount = resp.Usage.PromptTokens
	result.EvalCount = resp.Usage.CompletionTokens

	return result
}

// openAIStreamChunkToOllamaChunk converts an OpenAI streaming chunk to llm.StreamChunk.
func openAIStreamChunkToOllamaChunk(chunk openAIStreamChunk) llm.StreamChunk {
	sc := llm.StreamChunk{
		Model: chunk.Model,
	}

	if len(chunk.Choices) > 0 {
		choice := chunk.Choices[0]
		sc.Content = choice.Delta.Content

		// Carry reasoning through as Thinking. llm.StreamChunk already has the
		// field and the SSE layer already knows how to emit thinking events —
		// this translation was the only missing link, so a reasoning model's
		// output appeared to the user as a long silence followed by the answer
		// arriving in one frame.
		sc.Thinking = choice.Delta.ReasoningText()

		// P0-211: carry the upstream's reason through VERBATIM, and let
		// backend.IsIncompleteDoneReason decide what it means downstream.
		//
		// Terminal reasons end the chunk stream. "tool_calls" is recorded but
		// does NOT set Done: the turn continues after the tool result, and
		// marking it done here would make the server finalize a stream that is
		// still running. The remaining reason, "", is an ordinary mid-stream
		// delta.
		if choice.FinishReason != "" {
			sc.DoneReason = choice.FinishReason
			switch choice.FinishReason {
			case DoneReasonStop, DoneReasonLength, DoneReasonContentFilter:
				sc.Done = true
			}
		}

		// Convert tool calls from delta
		if len(choice.Delta.ToolCalls) > 0 {
			sc.ToolCalls = make([]llm.ToolCall, len(choice.Delta.ToolCalls))
			for i, tc := range choice.Delta.ToolCalls {
				// Streaming deltas fragment arguments across chunks, so this
				// is a partial payload per chunk. Preserved rather than
				// dropped: a consumer that reassembles gets the pieces, and
				// one that does not at least sees that arguments exist.
				sc.ToolCalls[i] = llm.ToolCall{
					Function: llm.ToolFunction{
						Name:      tc.Function.Name,
						Arguments: toolArgsFromJSON(tc.Function.Arguments),
					},
				}
			}
		}

		// Extract logprob from streaming chunk for entropy monitoring
		if choice.Logprobs != nil && len(choice.Logprobs.Content) > 0 {
			lp := choice.Logprobs.Content[0].Logprob
			sc.Logprob = &lp
		}
	}

	// Fill token counts from usage if present (final chunk)
	if chunk.Usage != nil {
		sc.PromptTokens = chunk.Usage.PromptTokens
		sc.CompletionTokens = chunk.Usage.CompletionTokens
	}

	return sc
}

// openAIModelsToOllamaModels converts OpenAI model list to llm.ModelInfo slice.
func openAIModelsToOllamaModels(models openAIModelList) []llm.ModelInfo {
	result := make([]llm.ModelInfo, len(models.Data))
	for i, m := range models.Data {
		result[i] = llm.ModelInfo{
			Name:       m.ID,
			ModifiedAt: time.Unix(m.Created, 0),
		}
	}
	return result
}
