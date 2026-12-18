/// Available tier information
class AvailableTier {
  final String tier;
  final String? model;
  final bool available;
  final String? reason;

  const AvailableTier({
    required this.tier,
    this.model,
    required this.available,
    this.reason,
  });

  factory AvailableTier.fromJson(Map<String, dynamic> json) => AvailableTier(
        tier: json['tier'] as String,
        model: json['model'] as String?,
        available: json['available'] as bool,
        reason: json['reason'] as String?,
      );

  Map<String, dynamic> toJson() => {
        'tier': tier,
        if (model != null) 'model': model,
        'available': available,
        if (reason != null) 'reason': reason,
      };
}

/// Routing decision for model selection
class RoutingDecision {
  final String selectedTier;
  final String? selectedModel;
  final String reason;
  final List<AvailableTier> availableTiers;
  final bool fallbackUsed;

  const RoutingDecision({
    required this.selectedTier,
    this.selectedModel,
    required this.reason,
    required this.availableTiers,
    required this.fallbackUsed,
  });

  factory RoutingDecision.fromJson(Map<String, dynamic> json) =>
      RoutingDecision(
        selectedTier: json['selected_tier'] as String,
        selectedModel: json['selected_model'] as String?,
        reason: json['reason'] as String,
        availableTiers: (json['available_tiers'] as List)
            .map((t) => AvailableTier.fromJson(t as Map<String, dynamic>))
            .toList(),
        fallbackUsed: json['fallback_used'] as bool,
      );

  Map<String, dynamic> toJson() => {
        'selected_tier': selectedTier,
        if (selectedModel != null) 'selected_model': selectedModel,
        'reason': reason,
        'available_tiers': availableTiers.map((t) => t.toJson()).toList(),
        'fallback_used': fallbackUsed,
      };
}
