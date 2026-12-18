import 'dart:async';
import 'dart:convert';
import 'package:dio/dio.dart';
import 'constants.dart';
import 'models/chat.dart';
import 'models/problem_details.dart';

typedef OnContentDelta = void Function(String content);
typedef OnComplete = void Function(Usage usage);
typedef OnError = void Function(String type, String message);

class RigRunSseClient {
  final Dio _dio;
  final String baseUrl;
  String? accessToken;
  String? apiKey;

  RigRunSseClient({
    required this.baseUrl,
    this.accessToken,
    this.apiKey,
  }) : _dio = Dio(BaseOptions(
          baseUrl: baseUrl,
          connectTimeout: const Duration(seconds: 30),
          receiveTimeout: const Duration(minutes: 5),
        ));

  /// Stream chat completion with SSE
  Stream<SseChunk> streamCompletion(ChatCompletionRequest request) async* {
    // Ensure stream is enabled
    final streamRequest = ChatCompletionRequest(
      model: request.model,
      messages: request.messages,
      stream: true,
      temperature: request.temperature,
      maxTokens: request.maxTokens,
      conversationId: request.conversationId,
    );

    final token = accessToken ?? apiKey;
    final headers = <String, String>{
      'Content-Type': 'application/json',
      'Accept': 'text/event-stream',
      if (token != null) 'Authorization': 'Bearer $token',
    };

    try {
      // FINISH.md P0-298: moved with client.dart. The /api/v1 spelling of this
      // route did not exist until this change; server.go now registers it
      // through s.route, so both prefixes reach one handler and the /v1
      // spelling stays live for OpenAI-compatible clients until removal.
      final response = await _dio.post<ResponseBody>(
        '/api/v1/chat/completions',
        data: streamRequest.toJson(),
        options: Options(
          headers: headers,
          responseType: ResponseType.stream,
        ),
      );

      if (response.data == null) {
        throw RigRunApiException(
          ProblemDetails(
            type: 'about:blank',
            title: 'Stream Error',
            status: 500,
            detail: 'No response stream received',
          ),
        );
      }

      final stream = response.data!.stream;
      String buffer = '';

      await for (final chunk in stream) {
        buffer += utf8.decode(chunk);
        final lines = buffer.split('\n');
        buffer = lines.removeLast(); // Keep incomplete line in buffer

        for (final line in lines) {
          final trimmed = line.trim();
          if (trimmed.isEmpty || !trimmed.startsWith('data: ')) {
            continue;
          }

          final data = trimmed.substring(6); // Remove 'data: ' prefix

          if (data == SseEvent.done) {
            yield SseChunk.done();
            return;
          }

          try {
            final json = jsonDecode(data) as Map<String, dynamic>;
            final eventType = json['type'] as String?;

            if (eventType == SseEvent.error) {
              yield SseChunk.error(
                json['error_type'] as String? ?? 'unknown',
                json['message'] as String? ?? 'Unknown error',
              );
            } else if (eventType == SseEvent.contentDelta) {
              final delta = json['delta'] as String? ?? '';
              yield SseChunk.contentDelta(delta);
            } else if (eventType == SseEvent.messageStart) {
              yield SseChunk.messageStart(json);
            } else if (eventType == SseEvent.contentStop) {
              final usage = json['usage'] != null
                  ? Usage.fromJson(json['usage'] as Map<String, dynamic>)
                  : null;
              yield SseChunk.contentStop(usage);
            } else if (eventType == SseEvent.toolUse) {
              yield SseChunk.toolUse(json);
            }
          } catch (e) {
            // Skip malformed JSON
            continue;
          }
        }
      }
    } on DioException catch (e) {
      if (e.response?.data != null && e.response?.data is Map<String, dynamic>) {
        try {
          final problemDetails = ProblemDetails.fromJson(
            e.response!.data as Map<String, dynamic>,
          );
          throw RigRunApiException(problemDetails);
        } catch (_) {
          // Fall through
        }
      }

      throw RigRunApiException(
        ProblemDetails(
          type: 'about:blank',
          title: 'Stream Error',
          status: e.response?.statusCode ?? 500,
          detail: e.message,
        ),
      );
    }
  }

  /// Simplified text-only stream
  Stream<String> streamText(ChatCompletionRequest request) async* {
    await for (final chunk in streamCompletion(request)) {
      if (chunk.type == SseChunkType.contentDelta && chunk.content != null) {
        yield chunk.content!;
      } else if (chunk.type == SseChunkType.error) {
        throw RigRunApiException(
          ProblemDetails(
            type: chunk.errorType ?? 'about:blank',
            title: 'Stream Error',
            status: 500,
            detail: chunk.errorMessage,
          ),
        );
      }
    }
  }
}

enum SseChunkType {
  messageStart,
  contentDelta,
  contentStop,
  toolUse,
  error,
  done,
}

class SseChunk {
  final SseChunkType type;
  final String? content;
  final Usage? usage;
  final Map<String, dynamic>? data;
  final String? errorType;
  final String? errorMessage;

  const SseChunk._({
    required this.type,
    this.content,
    this.usage,
    this.data,
    this.errorType,
    this.errorMessage,
  });

  factory SseChunk.messageStart(Map<String, dynamic> data) => SseChunk._(
        type: SseChunkType.messageStart,
        data: data,
      );

  factory SseChunk.contentDelta(String content) => SseChunk._(
        type: SseChunkType.contentDelta,
        content: content,
      );

  factory SseChunk.contentStop(Usage? usage) => SseChunk._(
        type: SseChunkType.contentStop,
        usage: usage,
      );

  factory SseChunk.toolUse(Map<String, dynamic> data) => SseChunk._(
        type: SseChunkType.toolUse,
        data: data,
      );

  factory SseChunk.error(String errorType, String message) => SseChunk._(
        type: SseChunkType.error,
        errorType: errorType,
        errorMessage: message,
      );

  factory SseChunk.done() => const SseChunk._(type: SseChunkType.done);
}
