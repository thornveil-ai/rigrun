import 'dart:async';
import 'dart:convert';

class WellReading {
  final double depthFt;
  final double pressurePsi;
  final double temperatureF;
  final DateTime timestamp;

  const WellReading({
    required this.depthFt,
    required this.pressurePsi,
    required this.temperatureF,
    required this.timestamp,
  });

  factory WellReading.fromJson(Map<String, dynamic> json) {
    return WellReading(
      depthFt: (json['depth_ft'] as num).toDouble(),
      pressurePsi: (json['pressure_psi'] as num).toDouble(),
      temperatureF: (json['temperature_f'] as num).toDouble(),
      timestamp: DateTime.parse(json['timestamp'] as String),
    );
  }

  double get pressureGradient => depthFt > 0 ? pressurePsi / depthFt : 0.0;

  bool get isAbnormal => (pressureGradient - 0.465).abs() > 0.05;

  Map<String, dynamic> toJson() => {
        'depth_ft': depthFt,
        'pressure_psi': pressurePsi,
        'temperature_f': temperatureF,
        'timestamp': timestamp.toIso8601String(),
      };
}

extension WellReadingList on List<WellReading> {
  double get maxPressure =>
      isEmpty ? 0.0 : map((r) => r.pressurePsi).reduce((a, b) => a > b ? a : b);

  List<WellReading> get abnormalReadings => where((r) => r.isAbnormal).toList();
}

class WellMonitor {
  final String wellId;
  final StreamController<WellReading> _controller = StreamController.broadcast();
  Timer? _pollTimer;

  WellMonitor(this.wellId);

  Stream<WellReading> get readings => _controller.stream;

  Stream<WellReading> get alerts =>
      _controller.stream.where((reading) => reading.isAbnormal);

  void startPolling({Duration interval = const Duration(seconds: 5)}) {
    _pollTimer = Timer.periodic(interval, (_) async {
      try {
        final reading = await _fetchReading();
        _controller.add(reading);
      } catch (e) {
        _controller.addError(e);
      }
    });
  }

  Future<WellReading> _fetchReading() async {
    // Simulated sensor reading
    return WellReading(
      depthFt: 10000.0,
      pressurePsi: 4650.0,
      temperatureF: 180.0,
      timestamp: DateTime.now(),
    );
  }

  Future<void> dispose() async {
    _pollTimer?.cancel();
    await _controller.close();
  }
}
