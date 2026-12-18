class ToolParameter {
  final String type;
  final String? description;
  final bool? required;
  final dynamic defaultValue;
  final List<dynamic>? enumValues;

  const ToolParameter({
    required this.type,
    this.description,
    this.required,
    this.defaultValue,
    this.enumValues,
  });

  factory ToolParameter.fromJson(Map<String, dynamic> json) => ToolParameter(
        type: json['type'] as String,
        description: json['description'] as String?,
        required: json['required'] as bool?,
        defaultValue: json['default'],
        enumValues: json['enum'] as List<dynamic>?,
      );

  Map<String, dynamic> toJson() => {
        'type': type,
        if (description != null) 'description': description,
        if (required != null) 'required': required,
        if (defaultValue != null) 'default': defaultValue,
        if (enumValues != null) 'enum': enumValues,
      };
}

class ToolSchema {
  final String name;
  final String description;
  final Map<String, ToolParameter> parameters;
  final List<String> requiredParameters;
  final bool requiresAuth;
  final List<String> requiredClearances;

  const ToolSchema({
    required this.name,
    required this.description,
    required this.parameters,
    required this.requiredParameters,
    required this.requiresAuth,
    required this.requiredClearances,
  });

  factory ToolSchema.fromJson(Map<String, dynamic> json) => ToolSchema(
        name: json['name'] as String,
        description: json['description'] as String,
        parameters: (json['parameters'] as Map<String, dynamic>).map(
          (key, value) => MapEntry(
            key,
            ToolParameter.fromJson(value as Map<String, dynamic>),
          ),
        ),
        requiredParameters: (json['required_parameters'] as List)
            .map((p) => p as String)
            .toList(),
        requiresAuth: json['requires_auth'] as bool,
        requiredClearances: (json['required_clearances'] as List)
            .map((c) => c as String)
            .toList(),
      );

  Map<String, dynamic> toJson() => {
        'name': name,
        'description': description,
        'parameters': parameters.map((key, value) => MapEntry(key, value.toJson())),
        'required_parameters': requiredParameters,
        'requires_auth': requiresAuth,
        'required_clearances': requiredClearances,
      };
}

class ToolExecutionRequest {
  final String name;
  final Map<String, dynamic> input;

  const ToolExecutionRequest({
    required this.name,
    required this.input,
  });

  Map<String, dynamic> toJson() => {
        'name': name,
        'input': input,
      };
}

class ToolExecutionResponse {
  final String toolCallId;
  final String name;
  final dynamic output;
  final bool success;
  final String? error;
  final int executionTimeMs;

  const ToolExecutionResponse({
    required this.toolCallId,
    required this.name,
    this.output,
    required this.success,
    this.error,
    required this.executionTimeMs,
  });

  factory ToolExecutionResponse.fromJson(Map<String, dynamic> json) =>
      ToolExecutionResponse(
        toolCallId: json['tool_call_id'] as String,
        name: json['name'] as String,
        output: json['output'],
        success: json['success'] as bool,
        error: json['error'] as String?,
        executionTimeMs: json['execution_time_ms'] as int,
      );

  Map<String, dynamic> toJson() => {
        'tool_call_id': toolCallId,
        'name': name,
        if (output != null) 'output': output,
        'success': success,
        if (error != null) 'error': error,
        'execution_time_ms': executionTimeMs,
      };
}
