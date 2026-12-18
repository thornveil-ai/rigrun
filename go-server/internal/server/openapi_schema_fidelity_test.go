// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"testing"

	"gopkg.in/yaml.v3"

	"github.com/thornveil-ai/rigrun/internal/chat"
)

// FINISH.md P0-266 / P0-244. THE DOCUMENTED HALF OF THE SPEC IS CHECKED FOR
// SHAPE, NOT ONLY FOR PATH AND METHOD.
//
// openapi_contract_test.go closes one direction of the spec's honesty: every
// documented operation is a registered route, and every registered route is
// either documented or named in openapi-undocumented.txt. That direction has
// been gated since P1-41 and is green.
//
// The OTHER direction had no gate at all. Path-and-method agreement says
// nothing about the bytes on the wire, so a documented operation could carry a
// response schema describing a server that has never run -- and several did.
// Four schemas were spot-checked by reflection (PublicVersion, HealthResponse,
// WhisperHealth, DesktopConfig) and the other 77 were checked by nobody, which
// is how components.schemas.Conversation came to REQUIRE `is_archived` and
// `tokens_used`, and to carry a `preview` field, when the struct every
// conversation handler actually writes is ConversationResponse and has never
// had any of the three.
//
// This is the same technique as those four, promoted from four hand-written
// tests to a table, so adding a backing is one line instead of a function.
//
// TWO RULES, and they are different rules:
//
//  1. PROPERTY SET. The schema's properties are exactly the struct's json
//     keys. Applies to request and response schemas alike: a key in one and
//     not the other is a field the client cannot send or a field the client
//     will never see.
//
//  2. REQUIRED SET, RESPONSES ONLY. `required` is exactly the key set that
//     survives `json.Marshal` at the ZERO VALUE. That is P0-244's trick and it
//     is the only drift-proof definition: the keys still present when every
//     field is empty are precisely the keys `omitempty` cannot drop. A
//     POINTER with `omitempty` also drops -- `*T json:"x,omitempty"` does not
//     emit null when nil, the key vanishes -- so this catches the largest
//     sub-category of P0-244's 34 breaks without knowing anything about
//     pointers.
//
//     It does NOT apply to request schemas, where `required` means "the client
//     must send this" and is decided by the handler's validation rather than
//     by encoding/json. There is nothing mechanical to read there, so those
//     rows check the property set only and the `required` list stays a
//     hand-made claim -- see the note on each request row.
//
// WHAT THIS DOES NOT CHECK, stated here rather than discovered later: types,
// formats, enum members (check-contract-enums.mjs owns those), nested schemas
// reached by $ref, response schemas declared inline on an operation rather
// than in components, and any schema with no row in the table below. The table
// is the claim; a schema absent from it is not asserted to be correct.
func TestDocumentedSchemasMatchTheStructsThatServeThem(t *testing.T) {
	t.Parallel()

	for _, tc := range schemaBackings {
		tc := tc
		t.Run(tc.schema, func(t *testing.T) {
			t.Parallel()

			got := specSchemaProperties(t, tc.schema)
			want := structJSONFields(t, tc.value)
			if !reflect.DeepEqual(got, want) {
				t.Errorf("components.schemas.%s does not describe %T (%s).\n  spec:    %v\n  handler: %v\n\n"+
					"A documented schema is generated into api-types.ts and shipped to anyone who "+
					"generates a client from this repository. Correct the spec against the struct, "+
					"never the other way round.",
					tc.schema, tc.value, tc.where, got, want)
			}

			if tc.request {
				return
			}
			gotReq := specSchemaRequired(t, tc.schema)
			wantReq := alwaysEmittedJSONKeys(t, tc.value)
			if !reflect.DeepEqual(gotReq, wantReq) {
				t.Errorf("components.schemas.%s declares the wrong required set for %T (%s).\n"+
					"  spec:                     %v\n"+
					"  survives Marshal at zero: %v\n\n"+
					"`required` on a RESPONSE schema means the key is always present. A field "+
					"tagged omitempty -- pointer or scalar -- vanishes at the zero value, so it "+
					"cannot be required; a field without omitempty is always emitted, so it must be.",
					tc.schema, tc.value, tc.where, gotReq, wantReq)
			}
		})
	}
}

// schemaBackings is the claim: which Go struct each documented schema
// describes, and where the handler that sends or receives it lives.
//
// Adding a row is how a schema becomes checked. A schema with no row here is
// not asserted to be correct -- see the limits paragraph above.
var schemaBackings = []struct {
	schema  string
	value   any
	where   string
	request bool
}{
	// Responses. Both rules apply.
	{"Conversation", ConversationResponse{}, "conversation_handlers.go convToResponse + metaToResponse", false},
	{"Message", MessageResponse{}, "message_handlers.go handleListMessages / handleGetMessage / handleUpdateMessage", false},
	{"PaginatedResponse", PaginatedResponse{}, "httputil.PaginatedResponse, written by handleListConversations", false},
	{"PublicVersion", PublicVersionResponse{}, "handlePublicVersion", false},

	// FINISH.md P0-3063. The /api/v1 conversation family, which is a SECOND
	// implementation over internal/chat rather than internal/storage, and
	// which had no spec at all until this wave -- so P0-244's "adding a row is
	// one line" was true and unusable, because there was no schema to hold.
	//
	// These are the family BOTH shipped clients speak after the owner ruling
	// of 2026-09-21 (P0-298) moved the Dart client onto /api/v1. Until they
	// were documented, the spec described the family with no client and said
	// nothing about the one with two.
	{"ChatConversation", chat.Conversation{}, "chat_handlers.go handleChatGetConversation / handleChatCreateConversation / handleChatUpdateConversation", false},
	{"ChatConversationMeta", chat.ConversationMeta{}, "chat_handlers.go handleChatListConversations, one item of the page", false},
	{"ChatConversationPage", chat.PagedResult[chat.ConversationMeta]{}, "chat_handlers.go handleChatListConversations", false},
	{"ToolApprovalModeResponse", ToolApprovalModeResponse{}, "tool_approval.go handleGetToolApprovalMode / handlePutToolApprovalMode", false},

	// Requests. Property set only; `required` on these rows is a hand-made
	// claim about handler validation, recorded here so it is at least visible:
	//   CreateConversationRequest  summary  -- chat validator, 400 via ProblemValidationInvalidParameter
	//   UpdateConversationRequest  none     -- every field is optional
	//   ForkConversationRequest    none     -- handleForkConversation branches on `req.AtMessageID != ""`
	//   UpdateMessageRequest       none     -- handleUpdateMessage branches on `req.Content != ""`
	{"CreateConversationRequest", CreateConversationRequest{}, "handleCreateConversation", true},
	{"UpdateConversationRequest", UpdateConversationRequest{}, "handleUpdateConversation + handlePatchConversation", true},
	{"ForkConversationRequest", ForkConversationRequest{}, "handleForkConversation", true},
	// 68C: the row 48G wrote named `UpdateMessageRequest`, which no longer
	// exists -- P0-276's family renamed it to the unexported `editMessageRequest`
	// and moved it to chat_message_handlers.go while this file sat in a
	// scratchpad. That rename is exactly the drift the gate is for, and it is
	// also why a handed-over test must be RUN before it is believed: this row
	// would not compile, and the file's own claim to be "compiling and passing"
	// was true of a tree that has since moved.
	{"UpdateMessageRequest", editMessageRequest{}, "chat_message_handlers.go handleUpdateMessage", true},
	// P0-3063. The chat-store request bodies. Their `required` lists are
	// hand-made claims about handler validation, same as the four above:
	//   ChatCreateConversationRequest  title, model -- chat validator, 400
	//   ChatUpdateConversationRequest  none -- every member is optional and an
	//     absent member means "no change", so an empty body is a 200 no-op
	{"ChatCreateConversationRequest", chat.CreateConversationRequest{}, "chat_handlers.go handleChatCreateConversation", true},
	{"ChatUpdateConversationRequest", chat.UpdateConversationRequest{}, "chat_handlers.go handleChatUpdateConversation", true},
	{"ToolApprovalModeRequest", ToolApprovalModeRequest{}, "tool_approval.go handlePutToolApprovalMode", true},
}

// specSchema returns one components.schemas entry, failing rather than
// returning an empty map when it is absent -- a schema that is not there is
// not a schema with no required fields.
//
// specSchemaProperties inlines this same lookup. Folding the two together is a
// good cleanup and is deliberately not done here: it would edit a file another
// lane owns, and the two cannot disagree about anything except which error
// message they print.
func specSchema(t *testing.T, name string) map[string]any {
	t.Helper()

	data, err := os.ReadFile(filepath.Join(goServerRoot(t), "openapi.yaml"))
	if err != nil {
		t.Fatalf("reading openapi.yaml: %v", err)
	}
	var spec map[string]any
	if err := yaml.Unmarshal(data, &spec); err != nil {
		t.Fatalf("openapi.yaml does not parse: %v", err)
	}
	comps, ok := spec["components"].(map[string]any)
	if !ok {
		t.Fatal("openapi.yaml has no components section")
	}
	schemas, ok := comps["schemas"].(map[string]any)
	if !ok {
		t.Fatal("openapi.yaml has no components.schemas section")
	}
	schema, ok := schemas[name].(map[string]any)
	if !ok {
		t.Fatalf("components.schemas.%s is missing from openapi.yaml", name)
	}
	return schema
}

// specSchemaRequired returns the schema's `required` list, sorted. An absent
// `required` is an empty set, which is a real and different claim from a
// missing schema -- specSchema already fails on the latter.
func specSchemaRequired(t *testing.T, name string) []string {
	t.Helper()

	schema := specSchema(t, name)
	raw, ok := schema["required"]
	if !ok {
		return []string{}
	}
	list, ok := raw.([]any)
	if !ok {
		t.Fatalf("components.schemas.%s.required is not a list", name)
	}
	out := make([]string, 0, len(list))
	for _, v := range list {
		s, ok := v.(string)
		if !ok {
			t.Fatalf("components.schemas.%s.required contains a non-string %v", name, v)
		}
		out = append(out, s)
	}
	sort.Strings(out)
	return out
}

// alwaysEmittedJSONKeys is P0-244's rule, executed rather than reasoned about:
// marshal the ZERO value and read the keys that are still there.
func alwaysEmittedJSONKeys(t *testing.T, v any) []string {
	t.Helper()

	data, err := json.Marshal(v)
	if err != nil {
		t.Fatalf("marshalling the zero %T: %v", v, err)
	}
	var m map[string]json.RawMessage
	if err := json.Unmarshal(data, &m); err != nil {
		t.Fatalf("the zero %T does not marshal to a JSON object: %v", v, err)
	}
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}
