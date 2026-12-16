/// RFC 7807 Problem Details
class ProblemDetails {
  final String type;
  final String title;
  final int status;
  final String? detail;
  final String? instance;
  final String? traceId;

  const ProblemDetails({
    required this.type,
    required this.title,
    required this.status,
    this.detail,
    this.instance,
    this.traceId,
  });

  factory ProblemDetails.fromJson(Map<String, dynamic> json) => ProblemDetails(
        type: json['type'] as String,
        title: json['title'] as String,
        status: json['status'] as int,
        detail: json['detail'] as String?,
        instance: json['instance'] as String?,
        traceId: json['trace_id'] as String?,
      );

  Map<String, dynamic> toJson() => {
        'type': type,
        'title': title,
        'status': status,
        if (detail != null) 'detail': detail,
        if (instance != null) 'instance': instance,
        if (traceId != null) 'trace_id': traceId,
      };

  bool get isAuthError => status == 401;
  bool get isRateLimited => status == 429;
  bool get isValidationError => status == 400;
  bool get isRetryable => status >= 500 || status == 429;
}

/// Custom exception for RigRun API errors
class RigRunApiException implements Exception {
  final ProblemDetails problemDetails;
  final String message;

  RigRunApiException(this.problemDetails)
      : message = problemDetails.detail ?? problemDetails.title;

  @override
  String toString() => 'RigRunApiException: $message (${problemDetails.status})';
}
