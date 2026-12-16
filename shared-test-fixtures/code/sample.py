from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import AsyncIterator


@dataclass
class WellReading:
    """A single pressure/temperature reading from a well sensor."""

    depth_ft: float
    pressure_psi: float
    temperature_f: float
    timestamp: datetime = field(default_factory=lambda: datetime.now(timezone.utc))

    @property
    def pressure_gradient(self) -> float:
        """Calculate pressure gradient in psi/ft."""
        return self.pressure_psi / self.depth_ft if self.depth_ft > 0 else 0.0

    def is_abnormal(self, normal_gradient: float = 0.465) -> bool:
        return abs(self.pressure_gradient - normal_gradient) > 0.05


@dataclass
class Well:
    name: str
    readings: list[WellReading] = field(default_factory=list)

    def add_reading(self, reading: WellReading) -> None:
        self.readings.append(reading)

    @property
    def abnormal_readings(self) -> list[WellReading]:
        return [r for r in self.readings if r.is_abnormal()]

    @property
    def max_pressure(self) -> float:
        return max((r.pressure_psi for r in self.readings), default=0.0)


@asynccontextmanager
async def sensor_connection(host: str, port: int = 5020) -> AsyncIterator[None]:
    """Manage a connection to a well sensor device."""
    print(f"Connecting to sensor at {host}:{port}")
    try:
        yield
    finally:
        print(f"Disconnecting from sensor at {host}:{port}")


async def monitor_well(well: Well, interval_seconds: float = 5.0) -> None:
    """Continuously monitor a well and flag abnormal readings."""
    async with sensor_connection(f"sensor-{well.name}.local"):
        while True:
            reading = WellReading(
                depth_ft=10000.0,
                pressure_psi=4650.0,
                temperature_f=180.0,
            )
            well.add_reading(reading)

            if reading.is_abnormal():
                print(f"ALERT: Abnormal gradient {reading.pressure_gradient:.3f} at {well.name}")

            await asyncio.sleep(interval_seconds)
