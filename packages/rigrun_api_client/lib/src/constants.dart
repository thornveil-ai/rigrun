/// SSE Event Types
class SseEvent {
  static const messageStart = 'message_start';
  static const contentDelta = 'content_delta';
  static const contentStop = 'content_stop';
  static const toolUse = 'tool_use';
  static const error = 'error';
  static const done = '[DONE]';
}

/// WebSocket Event Types
class WsEvent {
  static const sessionConnected = 'session.connected';
  static const sessionTimeoutWarning = 'session.timeout_warning';
  static const sessionExpired = 'session.expired';
  static const modelStatusChanged = 'model.status_changed';
  static const modelDownloadProgress = 'model.download_progress';
  static const costThresholdReached = 'cost.threshold_reached';
  static const costUpdated = 'cost.updated';
  static const conversationUpdated = 'conversation.updated';
  static const securityLockout = 'security.lockout';
  static const securityClassificationChange = 'security.classification_change';
  static const systemMaintenance = 'system.maintenance';
}

/// HTTP Headers
class RigRunHeaders {
  static const rateLimitLimit = 'X-RateLimit-Limit';
  static const rateLimitRemaining = 'X-RateLimit-Remaining';
  static const rateLimitReset = 'X-RateLimit-Reset';
  static const rateLimitWindow = 'X-RateLimit-Window';
  static const sessionId = 'X-Session-Id';
  static const sessionExpiresIn = 'X-Session-Expires-In';
  static const sessionState = 'X-Session-State';
  static const requestId = 'X-Request-Id';
}

/// Error URN prefix
const errorUrnPrefix = 'urn:rigrun:error:';
