// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package httputil

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"reflect"
	"regexp"
)

// ProblemDetails implements RFC 7807 Problem Details for HTTP APIs.
//
// The JSON tags on the six core members are the contract MarshalJSON in
// problem_extensions.go reproduces; problemCore there carries the same tags and
// a test fails if the two ever disagree.
type ProblemDetails struct {
	Type     string `json:"type"`
	Title    string `json:"title"`
	Status   int    `json:"status"`
	Detail   string `json:"detail,omitempty"`
	Instance string `json:"instance,omitempty"`
	TraceID  string `json:"trace_id,omitempty"`

	// Extensions carries RFC 7807 section 3.2 extension members: the
	// machine-readable operands of the URN in Type. FINISH.md P0-341.
	//
	// `json:"-"` because these are NOT nested under an "extensions" key on the
	// wire -- MarshalJSON flattens them to top-level members of the problem
	// document, which is what RFC 7807 defines and what a client library
	// reads. See problem_extensions.go for why that shape was chosen over the
	// cheaper nested one, and for the guard that stops an extension
	// overwriting a core member.
	//
	// Set it with With, which refuses a reserved name at the call site:
	//
	//	ProblemModelCannotSeeImages(model, "").With("model", model)
	Extensions map[string]any `json:"-"`
}

// Error implements the error interface.
func (p *ProblemDetails) Error() string { return p.Title }

// AUTHENTICATION ERRORS (401)

// ProblemAuthenticationMissing returns a problem when authentication credentials are missing.
func ProblemAuthenticationMissing() *ProblemDetails {
	return &ProblemDetails{
		Type:   "urn:rigrun:error:authentication:missing",
		Title:  "Authentication Required",
		Status: 401,
		Detail: "No authentication credentials provided. Include a valid API key in the Authorization header.",
	}
}

// ProblemAuthenticationInvalid returns a problem when authentication credentials are invalid.
func ProblemAuthenticationInvalid(remainingAttempts int) *ProblemDetails {
	return &ProblemDetails{
		Type:   "urn:rigrun:error:authentication:invalid",
		Title:  "Invalid Credentials",
		Status: 401,
		Detail: fmt.Sprintf("Authentication failed. Remaining attempts: %d", remainingAttempts),
	}
}

// ProblemAuthenticationTokenExpired returns a problem when the access token has expired.
func ProblemAuthenticationTokenExpired() *ProblemDetails {
	return &ProblemDetails{
		Type:   "urn:rigrun:error:authentication:token_expired",
		Title:  "Token Expired",
		Status: 401,
		Detail: "Access token has expired. Refresh your token or re-authenticate.",
	}
}

// ProblemAuthenticationRefreshExpired returns a problem when the refresh token has expired.
func ProblemAuthenticationRefreshExpired() *ProblemDetails {
	return &ProblemDetails{
		Type:   "urn:rigrun:error:authentication:refresh_expired",
		Title:  "Refresh Token Expired",
		Status: 401,
		Detail: "Refresh token has expired. You must re-authenticate.",
	}
}

// AUTHORIZATION ERRORS (403)

// ProblemAuthorizationInsufficientScope returns a problem when the token lacks required scopes.
func ProblemAuthorizationInsufficientScope(required string) *ProblemDetails {
	return &ProblemDetails{
		Type:   "urn:rigrun:error:authorization:insufficient_scope",
		Title:  "Insufficient Permissions",
		Status: 403,
		Detail: fmt.Sprintf("Token does not have the required scope: %s", required),
	}
}

// ProblemAuthorizationClassificationBlock returns a problem when classification level prevents access.
func ProblemAuthorizationClassificationBlock(level string) *ProblemDetails {
	return &ProblemDetails{
		Type:   "urn:rigrun:error:authorization:classification_block",
		Title:  "Classification Block",
		Status: 403,
		Detail: fmt.Sprintf("Request blocked due to classification level: %s. Classified data cannot be sent to cloud services.", level),
	}
}

// ProblemAuthorizationLockout returns a problem when an account is locked due to failed attempts.
func ProblemAuthorizationLockout(username string) *ProblemDetails {
	return &ProblemDetails{
		Type:   "urn:rigrun:error:authorization:lockout",
		Title:  "Account Locked",
		Status: 403,
		Detail: fmt.Sprintf("Account '%s' has been locked due to too many failed authentication attempts. Contact an administrator.", username),
	}
}

// VALIDATION ERRORS (400/413)

// ProblemValidationInvalidBody returns a problem describing why the request
// body could not be used.
//
// FINISH.md P0-299. THIS FUNCTION TOOK AN ERROR AND THREW IT AWAY. Every one
// of its 61 call sites answered "Request body is malformed or contains invalid
// JSON", and 55 of them hand it an encoding/json decode error, which fails for
// several unrelated reasons:
//
//	{"temperature": "hot"}   valid JSON, wrong TYPE  -> not malformed
//	(empty body)             nothing sent            -> not malformed
//	{"a": 1                  truncated               -> malformed, and where?
//	20 MB of valid JSON      over the size limit     -> a 413, not a 400
//
// The last is the sharpest: two call sites decode through
// http.MaxBytesReader without checking for *http.MaxBytesError first, so an
// over-size upload was reported as a syntax error with a 400. The error knows
// the limit; the old body could not ask it.
//
// The middle two are the row's point. A user who sent perfectly valid JSON
// with one wrong field was told their JSON was invalid — untrue, and untrue in
// exactly the case where they most need the real reason.
//
// NOTHING SERVER-SIDE LEAKS. Every branch below reports on the CALLER'S OWN
// body: a field name they typed, a type they sent, an offset into bytes they
// uploaded. routingapi/service.go:909 already made this judgement for the
// unknown-field case and wrote the reasoning down; this is the same judgement
// applied in one place instead of one handler. The unrecognised case keeps the
// old sentence rather than printing err, because an unrecognised error is the
// one case where the text cannot be shown to be about the caller.
func ProblemValidationInvalidBody(err error) *ProblemDetails {
	p := &ProblemDetails{
		Type:   "urn:rigrun:error:validation:invalid_body",
		Title:  "Invalid Request Body",
		Status: 400,
		Detail: "Request body is malformed or contains invalid JSON.",
	}
	if err == nil {
		return p
	}

	// Over the size limit is a different problem with a different status, and
	// the error carries the limit, so the caller does not have to.
	var tooLarge *http.MaxBytesError
	if errors.As(err, &tooLarge) {
		return ProblemValidationBodyTooLarge(tooLarge.Limit)
	}

	// Valid JSON, wrong type. The case the old text was most wrong about.
	//
	// P0-341: the field name used to exist ONLY inside the sentence below, so a
	// client that wanted to highlight the offending input had to parse English
	// to find out which input it was. The three members carry the same three
	// facts the sentence states; `expected` and `received` deliberately share
	// encoding/json's own vocabulary ("bool", not "boolean") so the two sides
	// of the comparison are drawn from one list rather than two.
	var typeErr *json.UnmarshalTypeError
	if errors.As(err, &typeErr) {
		if typeErr.Field != "" {
			p.Detail = fmt.Sprintf("The field %q expects %s, but %s was sent.",
				typeErr.Field, jsonTypeWord(typeErr.Type), articleFor(typeErr.Value))
			p.With("field", typeErr.Field)
		} else {
			p.Detail = fmt.Sprintf("The request body expects %s, but %s was sent.",
				jsonTypeWord(typeErr.Type), articleFor(typeErr.Value))
		}
		// Absent rather than guessed when encoding/json did not say (P3-297).
		if name := jsonTypeName(typeErr.Type); name != "" {
			p.With("expected", name)
		}
		if typeErr.Value != "" {
			p.With("received", typeErr.Value)
		}
		return p
	}

	// A field the endpoint does not implement, when the decoder was built with
	// DisallowUnknownFields. encoding/json quotes only the name the caller
	// sent.
	if name, ok := unknownJSONField(err); ok {
		p.Detail = fmt.Sprintf("The field %q is not one this endpoint accepts.", name)
		p.With("field", name)
		return p
	}

	// Genuinely malformed, and now it says where.
	var syntaxErr *json.SyntaxError
	if errors.As(err, &syntaxErr) {
		p.Detail = fmt.Sprintf("The request body is not valid JSON: %s (at byte %d).",
			syntaxErr.Error(), syntaxErr.Offset)
		p.With("offset", syntaxErr.Offset)
		return p
	}

	switch {
	case errors.Is(err, io.EOF):
		p.Detail = "The request body is empty; this endpoint requires a JSON body."
	case errors.Is(err, io.ErrUnexpectedEOF):
		p.Detail = "The request body ends part-way through a JSON value; it was truncated before it finished sending."
	}
	return p
}

// jsonTypeWord names a Go type the way a JSON document would.
func jsonTypeWord(t reflect.Type) string {
	if t == nil {
		return "a different type"
	}
	switch t.Kind() {
	case reflect.Bool:
		return "a boolean"
	case reflect.String:
		return "a string"
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64,
		reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64,
		reflect.Float32, reflect.Float64:
		return "a number"
	case reflect.Slice, reflect.Array:
		return "an array"
	case reflect.Map, reflect.Struct:
		return "an object"
	case reflect.Ptr:
		return jsonTypeWord(t.Elem())
	default:
		return "a " + t.String()
	}
}

// jsonTypeName is jsonTypeWord without the article, for the `expected`
// extension member. It answers in encoding/json's OWN vocabulary — "bool", not
// "boolean" — because the `received` member beside it is json's word verbatim,
// and a client comparing the two must not have to know they came from two
// different lists.
//
// Returns "" when the type is unknown, so the caller omits the member rather
// than asserting a type nobody determined (P3-297).
func jsonTypeName(t reflect.Type) string {
	if t == nil {
		return ""
	}
	switch t.Kind() {
	case reflect.Bool:
		return "bool"
	case reflect.String:
		return "string"
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64,
		reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64,
		reflect.Float32, reflect.Float64:
		return "number"
	case reflect.Slice, reflect.Array:
		return "array"
	case reflect.Map, reflect.Struct:
		return "object"
	case reflect.Ptr:
		return jsonTypeName(t.Elem())
	default:
		return ""
	}
}

// articleFor turns encoding/json's bare value word ("string", "number",
// "array", "bool", "object", "null") into a phrase.
func articleFor(value string) string {
	switch value {
	case "":
		return "something else"
	case "array", "object":
		return "an " + value
	case "bool":
		return "a boolean"
	case "null":
		return "null"
	default:
		return "a " + value
	}
}

// unknownJSONFieldRe extracts the field name from encoding/json's
// DisallowUnknownFields message, which has no typed error to match on.
var unknownJSONFieldRe = regexp.MustCompile(`unknown field "([^"]+)"`)

func unknownJSONField(err error) (string, bool) {
	m := unknownJSONFieldRe.FindStringSubmatch(err.Error())
	if len(m) != 2 {
		return "", false
	}
	return m[1], true
}

// ProblemValidationInvalidParameter returns a problem when a parameter is invalid.
func ProblemValidationInvalidParameter(param, reason string) *ProblemDetails {
	return &ProblemDetails{
		Type:   "urn:rigrun:error:validation:invalid_parameter",
		Title:  "Invalid Parameter",
		Status: 400,
		Detail: fmt.Sprintf("Parameter '%s' is invalid: %s", param, reason),
	}
}

// ProblemValidationBodyTooLarge returns a problem when the request body exceeds the size limit.
//
// P0-341: `limit_bytes` is here rather than only in the sentence because
// ProblemValidationInvalidBody DELEGATES to this constructor, so a client
// handling the invalid-body URN reaches this document too and would otherwise
// have to read a number out of prose to show a size limit in a picker.
func ProblemValidationBodyTooLarge(maxBytes int64) *ProblemDetails {
	return (&ProblemDetails{
		Type:   "urn:rigrun:error:validation:body_too_large",
		Title:  "Request Body Too Large",
		Status: 413,
		Detail: fmt.Sprintf("Request body exceeds maximum size of %d bytes.", maxBytes),
	}).With("limit_bytes", maxBytes)
}

// ProblemValidationMessageTooLong returns a problem when a message exceeds the length limit.
func ProblemValidationMessageTooLong(maxLen int) *ProblemDetails {
	return &ProblemDetails{
		Type:   "urn:rigrun:error:validation:message_too_long",
		Title:  "Message Too Long",
		Status: 400,
		Detail: fmt.Sprintf("Message exceeds maximum length of %d characters.", maxLen),
	}
}

// RESOURCE ERRORS (404/409/410)

// ProblemResourceNotFound returns a problem when a resource cannot be found.
func ProblemResourceNotFound(resource, id string) *ProblemDetails {
	return &ProblemDetails{
		Type:   "urn:rigrun:error:resource:not_found",
		Title:  "Resource Not Found",
		Status: 404,
		Detail: fmt.Sprintf("%s with id '%s' not found.", resource, id),
	}
}

// ProblemResourceConflict returns a problem when a resource conflict occurs.
func ProblemResourceConflict(detail string) *ProblemDetails {
	return &ProblemDetails{
		Type:   "urn:rigrun:error:resource:conflict",
		Title:  "Resource Conflict",
		Status: 409,
		Detail: detail,
	}
}

// ProblemResourceGone returns a problem when a resource has been permanently deleted.
func ProblemResourceGone(resource, id string) *ProblemDetails {
	return &ProblemDetails{
		Type:   "urn:rigrun:error:resource:gone",
		Title:  "Resource Gone",
		Status: 410,
		Detail: fmt.Sprintf("%s with id '%s' has been permanently deleted.", resource, id),
	}
}

// RATE LIMITING ERRORS (429)

// ProblemRateLimitExceeded returns a problem when rate limit is exceeded.
func ProblemRateLimitExceeded(retryAfter int) *ProblemDetails {
	return &ProblemDetails{
		Type:   "urn:rigrun:error:rate_limit:exceeded",
		Title:  "Rate Limit Exceeded",
		Status: 429,
		Detail: fmt.Sprintf("Rate limit exceeded. Retry after %d seconds.", retryAfter),
	}
}

// MODEL ERRORS (404/503)

// ProblemModelNotFound returns a problem when a requested model doesn't exist.
func ProblemModelNotFound(modelID string) *ProblemDetails {
	return &ProblemDetails{
		Type:   "urn:rigrun:error:model:not_found",
		Title:  "Model Not Found",
		Status: 404,
		Detail: fmt.Sprintf("Model '%s' not found. Check available models at /v1/models.", modelID),
	}
}

// ProblemModelNotReady returns a problem when a model is not ready for inference.
func ProblemModelNotReady(modelID string) *ProblemDetails {
	return &ProblemDetails{
		Type:   "urn:rigrun:error:model:not_ready",
		Title:  "Model Not Ready",
		Status: 503,
		Detail: fmt.Sprintf("Model '%s' is loading or unavailable. Try again later.", modelID),
	}
}

// INFERENCE ERRORS (400/504)

// ProblemInferenceTimeout returns a problem when inference times out.
func ProblemInferenceTimeout() *ProblemDetails {
	return &ProblemDetails{
		Type:   "urn:rigrun:error:inference:timeout",
		Title:  "Inference Timeout",
		Status: 504,
		Detail: "Request timed out waiting for inference. The model may be overloaded or the query too complex.",
	}
}

// ProblemInferenceContextExceeded returns a problem when context length is exceeded.
func ProblemInferenceContextExceeded(maxTokens int) *ProblemDetails {
	return &ProblemDetails{
		Type:   "urn:rigrun:error:inference:context_exceeded",
		Title:  "Context Length Exceeded",
		Status: 400,
		Detail: fmt.Sprintf("Request exceeds maximum context length of %d tokens. Reduce message count or length.", maxTokens),
	}
}

// SERVER ERRORS (500/503)

// ProblemServerInternal returns a problem for internal server errors.
// IL5 SECURITY: Does not leak error details in production.
//
// FINISH.md P0-299, the second instance of the class. Withholding the cause
// from the RESPONSE is a deliberate IL5 decision and is kept. Withholding it
// from the SERVER LOG as well was not a decision — it was the same
// compiler-invisible lie: 133 call sites, of which only about twelve log the
// error themselves, so roughly 121 ways to produce a 500 whose cause exists
// nowhere. An operator reading the log saw the request and no reason for it.
//
// The error is now recorded where errors belong. The wire shape is unchanged,
// so nothing a client sees is different.
func ProblemServerInternal(err error) *ProblemDetails {
	if err != nil {
		log.Printf("PROBLEM_INTERNAL | %v", err)
	}
	return &ProblemDetails{
		Type:   "urn:rigrun:error:server:internal",
		Title:  "Internal Server Error",
		Status: 500,
		Detail: "An internal error occurred. Please try again later.",
	}
}

// ProblemEntropyUnavailable returns the one canonical problem for "the system
// entropy source failed, so an identifier could not be minted".
//
// P0-260. Seven call sites across five packages refuse for this exact reason --
// a session id at login and at refresh, a build id, a streamed response id, a
// research response id, an imported conversation id. They were each about to
// hand-write their own English sentence.
//
// One helper instead, for the reason i18n-gate argues for in its own header:
// EMIT A REASON, NOT A SENTENCE. The stable part is the URN
// "urn:rigrun:error:server:entropy", which a renderer can key on and localise;
// the English below is the fallback for a build that does not recognise it.
// Seven ad-hoc sentences would have been seven fallbacks to translate and no
// machine-readable reason at all.
//
// 503 and not 500: the machine is expected to recover. Retrying later is the
// correct client behaviour, and Retry-After semantics apply.
func ProblemEntropyUnavailable(instance string) *ProblemDetails {
	return &ProblemDetails{
		Type:     "urn:rigrun:error:server:entropy",
		Title:    "Cannot Mint a Secure Identifier",
		Status:   503,
		Detail:   "The system entropy source failed, so no secure identifier could be minted. The request was refused rather than completed with a guessable one.",
		Instance: instance,
	}
}

// ProblemModelCannotSeeImages returns the one canonical problem for "this
// model has no vision capability and images were attached".
//
// FINISH.md P0-194 / P3-309. The sentence this replaces read:
//
//	"%s cannot read images. Pick a model that can see -- Settings shows which
//	 of your installed models are multimodal -- or configure a vision backend."
//
// Two instructions to go and do something elsewhere, inside a refusal, on the
// one surface no locale file can reach. i18n-gate refused it and was right.
//
// The URN is the contract, and P0-341 completed it: the `model` extension
// member now carries the operand the URN describes.
//
// WHAT THIS PARAGRAPH USED TO SAY, AND WHY IT WAS WRONG. It read: "the
// renderer does not need the model name from here, because it SENT the request
// and already knows which model it chose." That is true for THIS constructor
// and false for ProblemVirtualModelCannotSeeImages below, which shares the URN.
// There, the client sent "auto" and the model that could not see is one the
// client has never named and cannot derive -- so under the old reasoning the
// only route to it was parsing the Detail sentence. One of the two constructors
// behind a shared URN needing prose is the same as the URN needing prose.
//
// `model` is always the model that would actually have answered.
// `requested_model` appears only when the caller named something else.
//
// Detail stays one factual sentence -- no advice -- as the fallback for a
// client that does not know the URN.
func ProblemModelCannotSeeImages(model, instance string) *ProblemDetails {
	p := &ProblemDetails{
		Type:     "urn:rigrun:error:vision:model_cannot_see",
		Title:    "Model Cannot Read Images",
		Status:   400,
		Detail:   model + " has no vision capability, so the attached images were not sent.",
		Instance: instance,
	}
	// Absent rather than empty when the caller had no name to give: an empty
	// string here would be a member a renderer treats as content (P3-297, and
	// P0-247's shape).
	if model != "" {
		p.With("model", model)
	}
	return p
}

// ProblemVirtualModelCannotSeeImages is ProblemModelCannotSeeImages for a
// caller who named a ROUTING HINT rather than a model.
//
// FINISH.md P0-321. The gate used to exempt "auto"/"local" entirely, so a
// text-only default received the images and answered about nothing. Now that it
// refuses, the refusal has to say why a request that named no model was refused
// for a model's limitation -- otherwise the user reads "llama3.2:3b has no
// vision capability" having never typed llama3.2:3b, and has nothing to act on.
//
// Same URN as ProblemModelCannotSeeImages on purpose: a client that already
// renders that error keeps rendering this one, and the difference is in the
// Detail rather than in a second code nobody handles.
//
// The last sentence names Settings -> Backend, which is an IN-APP destination
// and a real configuration choice. It is not homework: it does not send anybody
// to a terminal or a website.
// P0-341 IS WHAT MAKES THE LAST SENTENCE OPTIONAL. "auto selects llama3.2:3b
// on this machine" put TWO model names into one sentence because there was
// nowhere structured for either to sit, and the advice that follows exists
// because the client could not build the control itself. It now can: `model`
// and `requested_model` are the two facts, and a renderer that reads them can
// open a picker filtered to vision-capable models instead of reading a
// sentence. The sentence stays as the fallback for a client that does not know
// the URN -- which is every client until one is written.
func ProblemVirtualModelCannotSeeImages(asked, resolved, instance string) *ProblemDetails {
	p := ProblemModelCannotSeeImages(resolved, instance)
	p.Detail = asked + " selects " + resolved + " on this machine, and " + resolved +
		" has no vision capability, so the attached images were not sent. " +
		"Pick a vision-capable model for this message, or set a vision backend in Settings -> Backend."
	if asked != "" {
		p.With("requested_model", asked)
	}
	return p
}

const (
	problemCannotCallToolsTitle  = "Model Cannot Use Tools"
	problemCannotCallToolsSuffix = " cannot use tools, so this message was not sent."
)

// ProblemModelCannotCallTools returns an HTTP 400 problem when tools_enabled is
// requested for a model known not to support tool calling.
func ProblemModelCannotCallTools(model, requested string, toolsModels []string, instance string) *ProblemDetails {
	detail := model + problemCannotCallToolsSuffix
	p := &ProblemDetails{
		Type:     "urn:rigrun:error:tools:model_cannot_call_tools",
		Title:    problemCannotCallToolsTitle,
		Status:   400,
		Detail:   detail,
		Instance: instance,
	}
	if model != "" {
		p.With("model", model)
	}
	if requested != "" && requested != model {
		p.With("requested_model", requested)
	}
	if toolsModels == nil {
		toolsModels = []string{}
	}
	p.With("tools_models", toolsModels)
	return p
}

// ProblemServerUnavailable returns a problem when the server is unavailable.
func ProblemServerUnavailable(reason string) *ProblemDetails {
	return &ProblemDetails{
		Type:   "urn:rigrun:error:server:unavailable",
		Title:  "Service Unavailable",
		Status: 503,
		Detail: fmt.Sprintf("Service temporarily unavailable: %s", reason),
	}
}
