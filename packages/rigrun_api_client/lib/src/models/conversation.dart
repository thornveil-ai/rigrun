// FINISH.md P0-298 -- THE CLIENT MOVE.
//
// Owner ruling, 2026-09-21: keep /api/v1, port the /v1-only routes, retire /v1.
// This file is the Dart half of that move, and the reason it is a rewrite
// rather than a prefix swap is a measurement, not a preference.
//
// Driven through the real mux by TestP0298DartDecoderCanReadTheSpellingItCalls
// (go-server/internal/server/p0_298_dart_client_contract_test.go), the PREVIOUS
// version of this file could not decode a single response it asked for:
//
//   GET    /v1/conversations       body has [items page per_page total
//                                  total_pages]; the decoder read json['data']
//                                  and json['pagination'] -- both absent.
//   GET    /v1/conversations/{id}  body has [classification created_at id
//   POST   /v1/conversations       message_count model summary updated_at];
//   PATCH  /v1/conversations/{id}  the decoder cast json['user_id'] and
//                                  json['messages'] to NON-nullable types --
//                                  both absent.
//
// An absent key behind a non-nullable cast is a Dart TypeError, not a null
// field, so all five conversation methods threw on their first response. The
// migration therefore costs nothing to break: there was no working behaviour
// on the /v1 spelling to preserve.
//
// The shape here is the one /api/v1 actually serves, and the two bodies on that
// prefix are NOT the same:
//
//   GET /api/v1/conversations       -> chat.PagedResult[chat.ConversationMeta]
//                                      items carry `title`, `preview`,
//                                      `message_count`; NO `user_id`,
//                                      NO `messages`.
//   GET /api/v1/conversations/{id}  -> chat.Conversation PLUS `messages`.
//   POST/PATCH /api/v1/conversations[/{id}]
//                                   -> chat.Conversation, NO `messages`.
//
// So `userId` and `messages` are nullable HERE ON PURPOSE: they are absent from
// a list item and from a create/update response, and modelling them as required
// is exactly the defect this file is fixing. Only id / title / created_at /
// updated_at are carried by every one of those bodies, and the Go test derives
// that required set from this source on every run -- change a cast here and the
// server-side gate re-reads it.
//
// `summary` is gone. The server field is `title` (chat.Conversation.Title); the
// old name came from internal/server.ConversationResponse.Summary, which is the
// /v1 shape.

import 'chat.dart';

/// Content of one stored message, mirroring `chat.MessageContent`.
///
/// This is NOT the OpenAI message shape. `ChatMessage.content` in chat.dart is
/// a plain string because that is what `/v1/chat/completions` speaks; a stored
/// message's content is an object with a discriminating `type`, and decoding
/// one with the other throws.
class MessageContent {
  final String type; // text | tool_use | tool_result
  final String? text;
  final String? toolId;
  final String? toolName;
  final dynamic input;
  final String? toolUseId;
  final String? output;
  final bool isError;

  const MessageContent({
    required this.type,
    this.text,
    this.toolId,
    this.toolName,
    this.input,
    this.toolUseId,
    this.output,
    this.isError = false,
  });

  factory MessageContent.fromJson(Map<String, dynamic> json) => MessageContent(
        type: json['type'] as String,
        text: json['text'] as String?,
        toolId: json['tool_id'] as String?,
        toolName: json['tool_name'] as String?,
        input: json['input'],
        toolUseId: json['tool_use_id'] as String?,
        output: json['output'] as String?,
        isError: json['is_error'] as bool? ?? false,
      );

  Map<String, dynamic> toJson() => {
        'type': type,
        if (text != null) 'text': text,
        if (toolId != null) 'tool_id': toolId,
        if (toolName != null) 'tool_name': toolName,
        if (input != null) 'input': input,
        if (toolUseId != null) 'tool_use_id': toolUseId,
        if (output != null) 'output': output,
        if (isError) 'is_error': isError,
      };
}

/// One message as the conversation routes store it, mirroring `chat.Message`.
class ConversationMessage {
  final String id;
  final String conversationId;
  final String? parentId;
  final String? activeChildId;
  final String role; // user | assistant | system | tool
  final MessageContent content;
  final String? model;
  final String? status; // pending | sent | delivered | failed | cancelled
  final DateTime createdAt;
  final DateTime? editedAt;

  const ConversationMessage({
    required this.id,
    required this.conversationId,
    this.parentId,
    this.activeChildId,
    required this.role,
    required this.content,
    this.model,
    this.status,
    required this.createdAt,
    this.editedAt,
  });

  factory ConversationMessage.fromJson(Map<String, dynamic> json) =>
      ConversationMessage(
        id: json['id'] as String,
        conversationId: json['conversation_id'] as String,
        parentId: json['parent_id'] as String?,
        activeChildId: json['active_child_id'] as String?,
        role: json['role'] as String,
        content:
            MessageContent.fromJson(json['content'] as Map<String, dynamic>),
        model: json['model'] as String?,
        status: json['status'] as String?,
        createdAt: DateTime.parse(json['created_at'] as String),
        editedAt: json['edited_at'] == null
            ? null
            : DateTime.parse(json['edited_at'] as String),
      );

  /// The OpenAI-shaped view, for handing a stored turn to
  /// `/v1/chat/completions`. Only `type: "text"` content has a plain-string
  /// equivalent; anything else flattens to its output or to an empty string
  /// rather than pretending to be text it is not.
  ChatMessage toChatMessage() => ChatMessage(
        role: role,
        content: content.type == 'text'
            ? (content.text ?? '')
            : (content.output ?? ''),
      );
}

class Conversation {
  final String id;
  final String title;

  /// Absent from list items (`chat.ConversationMeta` carries no `user_id`).
  final String? userId;
  final String? model;
  final String? systemPrompt;
  final String? classification;
  final String? folderId;
  final String? projectId;

  /// List items only.
  final String? preview;

  final bool pinned;
  final bool archived;
  final int messageCount;

  /// Present ONLY on `GET /api/v1/conversations/{id}`. Null means "this
  /// response did not carry the thread", never "the conversation is empty".
  final List<ConversationMessage>? messages;

  final DateTime createdAt;
  final DateTime updatedAt;

  const Conversation({
    required this.id,
    required this.title,
    this.userId,
    this.model,
    this.systemPrompt,
    this.classification,
    this.folderId,
    this.projectId,
    this.preview,
    this.pinned = false,
    this.archived = false,
    this.messageCount = 0,
    this.messages,
    required this.createdAt,
    required this.updatedAt,
  });

  factory Conversation.fromJson(Map<String, dynamic> json) => Conversation(
        id: json['id'] as String,
        title: json['title'] as String,
        userId: json['user_id'] as String?,
        model: json['model'] as String?,
        systemPrompt: json['system_prompt'] as String?,
        classification: json['classification'] as String?,
        folderId: json['folder_id'] as String?,
        projectId: json['project_id'] as String?,
        preview: json['preview'] as String?,
        pinned: json['pinned'] as bool? ?? false,
        archived: json['archived'] as bool? ?? false,
        messageCount: json['message_count'] as int? ?? 0,
        messages: (json['messages'] as List?)
            ?.map((m) => ConversationMessage.fromJson(m as Map<String, dynamic>))
            .toList(),
        createdAt: DateTime.parse(json['created_at'] as String),
        updatedAt: DateTime.parse(json['updated_at'] as String),
      );

  Map<String, dynamic> toJson() => {
        'id': id,
        'title': title,
        if (userId != null) 'user_id': userId,
        if (model != null) 'model': model,
        if (systemPrompt != null) 'system_prompt': systemPrompt,
        if (classification != null) 'classification': classification,
        if (folderId != null) 'folder_id': folderId,
        if (projectId != null) 'project_id': projectId,
        if (preview != null) 'preview': preview,
        'pinned': pinned,
        'archived': archived,
        'message_count': messageCount,
        if (messages != null)
          'messages': messages!.map((m) => m.toJson()).toList(),
        'created_at': createdAt.toIso8601String(),
        'updated_at': updatedAt.toIso8601String(),
      };
}

/// Body of `POST /api/v1/conversations`, mirroring
/// `chat.CreateConversationRequest`.
///
/// `metadata` is gone. It was never a field of any create request Go decodes,
/// so encoding/json dropped it without a word and the caller got a 201 -- the
/// silent-discard shape this repository has filed three times (P3-46, P0-102,
/// P0-1120). `project_id` is the field that actually exists.
class CreateConversationRequest {
  final String title;

  /// REQUIRED. `chat.ValidateCreateConversation` (go-server/internal/chat/
  /// validate.go:58) refuses an empty model with 400 `model is required`, so a
  /// nullable field here would have made every default call fail -- which is
  /// what the server-side gate caught the first time it drove this class.
  final String model;
  final String? systemPrompt;
  final String? classification;
  final String? projectId;

  const CreateConversationRequest({
    required this.title,
    required this.model,
    this.systemPrompt,
    this.classification,
    this.projectId,
  });

  Map<String, dynamic> toJson() => {
        'title': title,
        'model': model,
        if (systemPrompt != null) 'system_prompt': systemPrompt,
        if (classification != null) 'classification': classification,
        if (projectId != null) 'project_id': projectId,
      };
}

/// Body of `PATCH /api/v1/conversations/{id}`, mirroring
/// `chat.UpdateConversationRequest`. Every field is optional and an absent
/// field means "no change".
///
/// `folderId` and `projectId` use the server's empty-string sentinel: null
/// means no change, `''` means remove from the folder/project, an id means move
/// into it. A plain null could not express "move to root" at all.
class UpdateConversationRequest {
  final String? title;
  final String? model;
  final String? systemPrompt;
  final bool? pinned;
  final bool? archived;
  final List<String>? tags;
  final String? folderId;
  final String? projectId;

  const UpdateConversationRequest({
    this.title,
    this.model,
    this.systemPrompt,
    this.pinned,
    this.archived,
    this.tags,
    this.folderId,
    this.projectId,
  });

  Map<String, dynamic> toJson() => {
        if (title != null) 'title': title,
        if (model != null) 'model': model,
        if (systemPrompt != null) 'system_prompt': systemPrompt,
        if (pinned != null) 'pinned': pinned,
        if (archived != null) 'archived': archived,
        if (tags != null) 'tags': tags,
        if (folderId != null) 'folder_id': folderId,
        if (projectId != null) 'project_id': projectId,
      };
}
