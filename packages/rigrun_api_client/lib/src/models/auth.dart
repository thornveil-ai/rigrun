class TokenPair {
  final String accessToken;
  final String refreshToken;
  final int expiresIn;
  final String tokenType;

  const TokenPair({
    required this.accessToken,
    required this.refreshToken,
    required this.expiresIn,
    required this.tokenType,
  });

  factory TokenPair.fromJson(Map<String, dynamic> json) => TokenPair(
        accessToken: json['access_token'] as String,
        refreshToken: json['refresh_token'] as String,
        expiresIn: json['expires_in'] as int,
        tokenType: json['token_type'] as String,
      );

  Map<String, dynamic> toJson() => {
        'access_token': accessToken,
        'refresh_token': refreshToken,
        'expires_in': expiresIn,
        'token_type': tokenType,
      };
}

class UserInfo {
  final String id;
  final String username;
  final String email;
  final String clearanceLevel;
  final List<String> roles;
  final bool mfaEnabled;
  final DateTime createdAt;
  final DateTime? lastLoginAt;

  const UserInfo({
    required this.id,
    required this.username,
    required this.email,
    required this.clearanceLevel,
    required this.roles,
    required this.mfaEnabled,
    required this.createdAt,
    this.lastLoginAt,
  });

  factory UserInfo.fromJson(Map<String, dynamic> json) => UserInfo(
        id: json['id'] as String,
        username: json['username'] as String,
        email: json['email'] as String,
        clearanceLevel: json['clearance_level'] as String,
        roles: (json['roles'] as List).map((r) => r as String).toList(),
        mfaEnabled: json['mfa_enabled'] as bool,
        createdAt: DateTime.parse(json['created_at'] as String),
        lastLoginAt: json['last_login_at'] != null
            ? DateTime.parse(json['last_login_at'] as String)
            : null,
      );

  Map<String, dynamic> toJson() => {
        'id': id,
        'username': username,
        'email': email,
        'clearance_level': clearanceLevel,
        'roles': roles,
        'mfa_enabled': mfaEnabled,
        'created_at': createdAt.toIso8601String(),
        if (lastLoginAt != null) 'last_login_at': lastLoginAt!.toIso8601String(),
      };
}

class ApiKey {
  final String id;
  final String name;
  final String keyPrefix;
  final String? key; // Only present on creation
  final List<String> scopes;
  final DateTime? expiresAt;
  final DateTime createdAt;
  final DateTime? lastUsedAt;

  const ApiKey({
    required this.id,
    required this.name,
    required this.keyPrefix,
    this.key,
    required this.scopes,
    this.expiresAt,
    required this.createdAt,
    this.lastUsedAt,
  });

  factory ApiKey.fromJson(Map<String, dynamic> json) => ApiKey(
        id: json['id'] as String,
        name: json['name'] as String,
        keyPrefix: json['key_prefix'] as String,
        key: json['key'] as String?,
        scopes: (json['scopes'] as List).map((s) => s as String).toList(),
        expiresAt: json['expires_at'] != null
            ? DateTime.parse(json['expires_at'] as String)
            : null,
        createdAt: DateTime.parse(json['created_at'] as String),
        lastUsedAt: json['last_used_at'] != null
            ? DateTime.parse(json['last_used_at'] as String)
            : null,
      );

  Map<String, dynamic> toJson() => {
        'id': id,
        'name': name,
        'key_prefix': keyPrefix,
        if (key != null) 'key': key,
        'scopes': scopes,
        if (expiresAt != null) 'expires_at': expiresAt!.toIso8601String(),
        'created_at': createdAt.toIso8601String(),
        if (lastUsedAt != null) 'last_used_at': lastUsedAt!.toIso8601String(),
      };
}

class LoginRequest {
  final String username;
  final String password;
  final String? mfaCode;

  const LoginRequest({
    required this.username,
    required this.password,
    this.mfaCode,
  });

  Map<String, dynamic> toJson() => {
        'username': username,
        'password': password,
        if (mfaCode != null) 'mfa_code': mfaCode,
      };
}
