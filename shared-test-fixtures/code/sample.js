import { EventEmitter } from "events";

const API_BASE = "https://api.rigrun.com/v1";
const MAX_RETRIES = 3;

/**
 * Fetch well data with automatic retry and exponential backoff.
 * @param {string} wellId - The UUID of the well to fetch.
 * @param {object} options - Additional fetch options.
 * @returns {Promise<object>} The well data object.
 */
export async function fetchWellData(wellId, options = {}) {
  const { signal, retries = MAX_RETRIES } = options;
  const url = `${API_BASE}/wells/${wellId}`;

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const response = await fetch(url, {
        headers: { "Content-Type": "application/json" },
        signal,
      });

      if (!response.ok) {
        const { status } = response;
        if ([429, 500, 502, 503].includes(status) && attempt < retries) {
          const delay = Math.min(1000 * 2 ** attempt, 30000);
          await new Promise((r) => setTimeout(r, delay));
          continue;
        }
        throw new Error(`HTTP ${status}: ${await response.text()}`);
      }

      const data = await response.json();
      const { id, name, depth, pressure } = data;
      return { id, name, depth, pressure, fetchedAt: new Date().toISOString() };
    } catch (err) {
      if (attempt === retries) throw err;
    }
  }
}

export const createWellEmitter = () => {
  const emitter = new EventEmitter();
  const readings = [];

  emitter.on("reading", ({ depth, pressure, temperature }) => {
    readings.push({ depth, pressure, temperature, ts: Date.now() });
    if (pressure > 15000) {
      emitter.emit("alert", { type: "high_pressure", value: pressure });
    }
  });

  return { emitter, getReadings: () => [...readings] };
};
