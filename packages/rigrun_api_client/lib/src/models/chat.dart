import 'routing.dart';

class ChatMessage {
  final String role; // user, assistant, system, tool
  final String content;
  final String? name;
  final String? toolCallId;

  const ChatMessage({
    required this.role,
    required this.content,
    this.name,
    this.toolCallId,
  });

  factory ChatMessage.fromJson(Map<String, dynamic> json) => ChatMessage(
        role: json['role'] as String,
        content: json['content'] as String,
        name: json['name'] as String?,
        toolCallId: json['tool_call_id'] as String?,
      );

  Map<String, dynamic> toJson() => {
        'role': role,
        'content': content,
        if (name != null) 'name': name,
        if (toolCallId != null) 'tool_call_id': toolCallId,
      };
}

class ChatCompletionRequest {
  final String? model;
  final List<ChatMessage> messages;
  final bool? stream;
  final double? temperature;
  final int? maxTokens;
  final String? conversationId;

  const ChatCompletionRequest({
    this.model,
    required this.messages,
    this.stream,
    this.temperature,
    this.maxTokens,
    this.conversationId,
  });

  Map<String, dynamic> toJson() => {
        if (model != null) 'model': model,
        'messages': messages.map((m) => m.toJson()).toList(),
        if (stream != null) 'stream': stream,
        if (temperature != null) 'temperature': temperature,
        if (maxTokens != null) 'max_tokens': maxTokens,
        if (conversationId != null) 'conversation_id': conversationId,
      };
}

class ChatCompletionResponse {
  final String id;
  final String object;
  final int created;
  final String model;
  final List<ChatChoice> choices;
  final Usage usage;
  final RoutingDecision? routing;

  const ChatCompletionResponse({
    required this.id,
    required this.object,
    required this.created,
    required this.model,
    required this.choices,
    required this.usage,
    this.routing,
  });

  factory ChatCompletionResponse.fromJson(Map<String, dynamic> json) =>
      ChatCompletionResponse(
        id: json['id'] as String,
        object: json['object'] as String,
        created: json['created'] as int,
        model: json['model'] as String,
        choices: (json['choices'] as List)
            .map((c) => ChatChoice.fromJson(c as Map<String, dynamic>))
            .toList(),
        usage: Usage.fromJson(json['usage'] as Map<String, dynamic>),
        routing: json['routing'] != null
            ? RoutingDecision.fromJson(json['routing'] as Map<String, dynamic>)
            : null,
      );

  Map<String, dynamic> toJson() => {
        'id': id,
        'object': object,
        'created': created,
        'model': model,
        'choices': choices.map((c) => c.toJson()).toList(),
        'usage': usage.toJson(),
        if (routing != null) 'routing': routing!.toJson(),
      };
}

class ChatChoice {
  final int index;
  final ChatMessage message;
  final String finishReason;

  const ChatChoice({
    required this.index,
    required this.message,
    required this.finishReason,
  });

  factory ChatChoice.fromJson(Map<String, dynamic> json) => ChatChoice(
        index: json['index'] as int,
        message: ChatMessage.fromJson(json['message'] as Map<String, dynamic>),
        finishReason: json['finish_reason'] as String,
      );

  Map<String, dynamic> toJson() => {
        'index': index,
        'message': message.toJson(),
        'finish_reason': finishReason,
      };
}

class Usage {
  final int promptTokens;
  final int completionTokens;
  final int totalTokens;

  const Usage({
    required this.promptTokens,
    required this.completionTokens,
    required this.totalTokens,
  });

  factory Usage.fromJson(Map<String, dynamic> json) => Usage(
        promptTokens: json['prompt_tokens'] as int,
        completionTokens: json['completion_tokens'] as int,
        totalTokens: json['total_tokens'] as int,
      );

  Map<String, dynamic> toJson() => {
        'prompt_tokens': promptTokens,
        'completion_tokens': completionTokens,
        'total_tokens': totalTokens,
      };
}
