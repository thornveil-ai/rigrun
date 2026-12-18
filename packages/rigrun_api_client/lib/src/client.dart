import 'package:dio/dio.dart';
import 'models/models.dart';
import 'auth_interceptor.dart';

class RigRunClient {
  final Dio _dio;
  final String baseUrl;
  late final RigRunAuthInterceptor _authInterceptor;

  RigRunClient({
    this.baseUrl = 'http://127.0.0.1:8787',
    String? accessToken,
    String? apiKey,
  }) : _dio = Dio(BaseOptions(
          baseUrl: baseUrl,
          connectTimeout: const Duration(seconds: 10),
          receiveTimeout: const Duration(seconds: 30),
        )) {
    _authInterceptor = RigRunAuthInterceptor(
      accessToken: accessToken,
      apiKey: apiKey,
    );
    _dio.interceptors.add(_authInterceptor);
  }

  // Auth

  Future<TokenPair> login(
    String username,
    String password, {
    String? mfaCode,
  }) async {
    try {
      final response = await _dio.post(
        '/api/v1/auth/login',
        data: LoginRequest(
          username: username,
          password: password,
          mfaCode: mfaCode,
        ).toJson(),
      );
      final tokenPair = TokenPair.fromJson(response.data as Map<String, dynamic>);
      _authInterceptor.updateTokens(
        access: tokenPair.accessToken,
        refresh: tokenPair.refreshToken,
      );
      return tokenPair;
    } on DioException catch (e) {
      throw _handleError(e);
    }
  }

  Future<void> logout() async {
    try {
      await _dio.post('/api/v1/auth/logout');
      _authInterceptor.clearTokens();
    } on DioException catch (e) {
      throw _handleError(e);
    }
  }

  // getUserInfo() WAS HERE, AND IT WAS A DOOR TO NOWHERE.
  //
  // FINISH.md P0-298 / P0-3060. It issued `GET /v1/auth/me`. No Go file in this
  // repository registers that pattern under either prefix, so the call answered
  // 404 on every build this repository has ever produced. The ONE mention of
  // the path in Go is internal/security/sectest.go:704, where it sits in the
  // RBAC self-assessment's `userAllowedPaths` -- a compliance fixture asserting
  // access control over an endpoint that does not exist, which is also what
  // fooled the first version of the gate that found this.
  //
  // Deleted rather than repointed. `/api/v1/auth/sessions` is a device list,
  // not the caller's identity, and substituting it would trade a loud 404 for a
  // quiet wrong answer. [UserInfo] is kept: it is a type, not a call, and the
  // route is worth having -- see P0-3060, which is the row for adding it.

  Future<TokenPair> refreshToken(String refreshToken) async {
    try {
      final response = await _dio.post(
        '/api/v1/auth/refresh',
        data: {'refresh_token': refreshToken},
      );
      final tokenPair = TokenPair.fromJson(response.data as Map<String, dynamic>);
      _authInterceptor.updateTokens(
        access: tokenPair.accessToken,
        refresh: tokenPair.refreshToken,
      );
      return tokenPair;
    } on DioException catch (e) {
      throw _handleError(e);
    }
  }

  // Chat

  Future<ChatCompletionResponse> createCompletion(
    ChatCompletionRequest request,
  ) async {
    try {
      final response = await _dio.post(
        '/api/v1/chat/completions',
        data: request.toJson(),
      );
      return ChatCompletionResponse.fromJson(
        response.data as Map<String, dynamic>,
      );
    } on DioException catch (e) {
      throw _handleError(e);
    }
  }

  // Conversations
  //
  // FINISH.md P0-298. These five methods spelled /v1/conversations and could
  // not decode a single body that spelling returns -- json['data'],
  // json['pagination'], json['user_id'] and json['messages'] were all cast to
  // non-nullable types and none of them is on that wire. Owner ruling
  // 2026-09-21: keep /api/v1, port the /v1-only routes, retire /v1. This is the
  // client half. The /v1 routes are NOT removed here: removal waits on a mobile
  // client release shipping against /api/v1.

  /// `GET /api/v1/conversations` -- cursor-paged, NOT page-numbered.
  ///
  /// The items are `chat.ConversationMeta`: `title`, `preview`,
  /// `message_count`. They carry no `user_id` and no `messages`; fetch one
  /// conversation for its thread.
  Future<PaginatedResponse<Conversation>> listConversations({
    PageCursor cursor = const PageCursor(limit: 20),
    String? search,
    bool includeArchived = false,
  }) async {
    try {
      final response = await _dio.get(
        '/api/v1/conversations',
        queryParameters: {
          ...cursor.toQueryParameters(),
          if (search != null && search.isNotEmpty) 'search': search,
          if (includeArchived) 'include_archived': 'true',
        },
      );
      return PaginatedResponse.fromJson(
        response.data as Map<String, dynamic>,
        (json) => Conversation.fromJson(json),
      );
    } on DioException catch (e) {
      throw _handleError(e);
    }
  }

  /// `GET /api/v1/conversations/{id}` -- the only response that carries
  /// `messages`.
  Future<Conversation> getConversation(String id) async {
    try {
      final response = await _dio.get('/api/v1/conversations/$id');
      return Conversation.fromJson(response.data as Map<String, dynamic>);
    } on DioException catch (e) {
      throw _handleError(e);
    }
  }

  Future<Conversation> createConversation(
    String title, {
    required String model,
    String? systemPrompt,
    String? classification,
    String? projectId,
  }) async {
    try {
      final response = await _dio.post(
        '/api/v1/conversations',
        data: CreateConversationRequest(
          title: title,
          model: model,
          systemPrompt: systemPrompt,
          classification: classification,
          projectId: projectId,
        ).toJson(),
      );
      return Conversation.fromJson(response.data as Map<String, dynamic>);
    } on DioException catch (e) {
      throw _handleError(e);
    }
  }

  Future<void> deleteConversation(String id) async {
    try {
      await _dio.delete('/api/v1/conversations/$id');
    } on DioException catch (e) {
      throw _handleError(e);
    }
  }

  /// `PATCH /api/v1/conversations/{id}`. An absent field means no change; see
  /// [UpdateConversationRequest] for the folder/project empty-string sentinel.
  Future<Conversation> updateConversation(
    String id,
    UpdateConversationRequest update,
  ) async {
    try {
      final response = await _dio.patch(
        '/api/v1/conversations/$id',
        data: update.toJson(),
      );
      return Conversation.fromJson(response.data as Map<String, dynamic>);
    } on DioException catch (e) {
      throw _handleError(e);
    }
  }

  // Tools

  Future<List<ToolSchema>> listTools() async {
    try {
      final response = await _dio.get('/api/v1/tools');
      return (response.data as List)
          .map((tool) => ToolSchema.fromJson(tool as Map<String, dynamic>))
          .toList();
    } on DioException catch (e) {
      throw _handleError(e);
    }
  }

  Future<ToolExecutionResponse> executeTool(
    String name,
    Map<String, dynamic> input,
  ) async {
    try {
      // FINISH.md P0-298. This was '/v1/tools/execute'. The server registers
      // '/v1/tools/{name}/execute' -- four path segments to that URL's three --
      // so ServeMux matched no pattern and every call 404'd, on every build
      // this repository has ever produced. The name belongs in the PATH.
      final response = await _dio.post(
        '/api/v1/tools/$name/execute',
        data: ToolExecutionRequest(name: name, input: input).toJson(),
      );
      return ToolExecutionResponse.fromJson(
        response.data as Map<String, dynamic>,
      );
    } on DioException catch (e) {
      throw _handleError(e);
    }
  }

  // Health

  Future<Map<String, dynamic>> health() async {
    try {
      final response = await _dio.get('/health');
      return response.data as Map<String, dynamic>;
    } on DioException catch (e) {
      throw _handleError(e);
    }
  }

  // Error handling

  Exception _handleError(DioException e) {
    if (e.response?.data != null && e.response?.data is Map<String, dynamic>) {
      try {
        final problemDetails = ProblemDetails.fromJson(
          e.response!.data as Map<String, dynamic>,
        );
        return RigRunApiException(problemDetails);
      } catch (_) {
        // Fall through to generic error
      }
    }

    // Generic error
    return RigRunApiException(
      ProblemDetails(
        type: 'about:blank',
        title: 'Request Failed',
        status: e.response?.statusCode ?? 500,
        detail: e.message,
      ),
    );
  }

  // Token management

  void setAccessToken(String token) {
    _authInterceptor.accessToken = token;
  }

  void setApiKey(String key) {
    _authInterceptor.apiKey = key;
  }

  void clearAuth() {
    _authInterceptor.clearTokens();
  }
}
