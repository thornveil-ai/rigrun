import 'package:dio/dio.dart';

class RigRunAuthInterceptor extends Interceptor {
  String? accessToken;
  String? apiKey;
  String? refreshToken;

  RigRunAuthInterceptor({this.accessToken, this.apiKey, this.refreshToken});

  @override
  void onRequest(RequestOptions options, RequestInterceptorHandler handler) {
    final token = accessToken ?? apiKey;
    if (token != null) {
      options.headers['Authorization'] = 'Bearer $token';
    }
    handler.next(options);
  }

  @override
  void onError(DioException err, ErrorInterceptorHandler handler) async {
    // Auto-refresh on 401 if we have a refresh token
    if (err.response?.statusCode == 401 && refreshToken != null) {
      // TODO: Implement token refresh logic
      // 1. Call POST /v1/auth/refresh with refresh token
      // 2. Update accessToken with new token
      // 3. Retry the original request
      // For now, just pass the error through
    }
    handler.next(err);
  }

  void updateTokens({String? access, String? refresh}) {
    if (access != null) {
      accessToken = access;
    }
    if (refresh != null) {
      refreshToken = refresh;
    }
  }

  void clearTokens() {
    accessToken = null;
    refreshToken = null;
    apiKey = null;
  }
}
