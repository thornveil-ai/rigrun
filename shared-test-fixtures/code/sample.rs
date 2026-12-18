use std::collections::HashMap;
use std::fmt;

/// Represents a single well reading with sensor data.
#[derive(Debug, Clone)]
struct WellReading {
    depth_ft: f64,
    pressure_psi: f64,
    temperature_f: f64,
    timestamp: u64,
}

impl WellReading {
    fn pressure_gradient(&self) -> f64 {
        if self.depth_ft > 0.0 {
            self.pressure_psi / self.depth_ft
        } else {
            0.0
        }
    }
}

impl fmt::Display for WellReading {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "depth={:.0}ft pressure={:.0}psi temp={:.0}F",
            self.depth_ft, self.pressure_psi, self.temperature_f
        )
    }
}

trait Analyzable {
    fn is_abnormal(&self, threshold: f64) -> bool;
    fn severity(&self) -> &str;
}

impl Analyzable for WellReading {
    fn is_abnormal(&self, threshold: f64) -> bool {
        (self.pressure_gradient() - 0.465).abs() > threshold
    }

    fn severity(&self) -> &str {
        let delta = (self.pressure_gradient() - 0.465).abs();
        match delta {
            d if d > 0.15 => "critical",
            d if d > 0.10 => "warning",
            d if d > 0.05 => "notice",
            _ => "normal",
        }
    }
}

fn process_readings<'a>(
    readings: &'a [WellReading],
    well_name: &str,
) -> Result<HashMap<&'a str, Vec<&'a WellReading>>, String> {
    if readings.is_empty() {
        return Err(format!("No readings available for well {}", well_name));
    }

    let mut categorized: HashMap<&str, Vec<&WellReading>> = HashMap::new();

    for reading in readings {
        let severity = reading.severity();
        categorized.entry(severity).or_default().push(reading);
    }

    Ok(categorized)
}

fn main() {
    let readings = vec![
        WellReading { depth_ft: 5000.0, pressure_psi: 2325.0, temperature_f: 140.0, timestamp: 1700000000 },
        WellReading { depth_ft: 10000.0, pressure_psi: 5500.0, temperature_f: 210.0, timestamp: 1700003600 },
        WellReading { depth_ft: 10000.0, pressure_psi: 4650.0, temperature_f: 180.0, timestamp: 1700007200 },
    ];

    match process_readings(&readings, "Eagle Ford #12") {
        Ok(categories) => {
            for (severity, items) in &categories {
                println!("{}: {} readings", severity, items.len());
            }
        }
        Err(e) => eprintln!("Error: {}", e),
    }
}
