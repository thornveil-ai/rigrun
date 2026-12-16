// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Callback type for online/offline status changes.
 */
export type StatusChangeCallback = (online: boolean) => void;

/**
 * Monitors network connectivity using navigator.onLine and a periodic
 * ping fallback for more reliable detection.
 */
export class OnlineDetector {
  private _isOnline: boolean;
  private listeners: Set<StatusChangeCallback> = new Set();
  private pingUrl: string | null;
  private pingIntervalMs: number;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private boundOnline: () => void;
  private boundOffline: () => void;

  /**
   * Create a new OnlineDetector.
   *
   * @param pingUrl - Optional URL to ping for connectivity checks. If null, only navigator.onLine is used.
   * @param pingIntervalMs - Interval in ms between ping checks. Defaults to 30000.
   */
  constructor(pingUrl: string | null = null, pingIntervalMs: number = 30_000) {
    // F-33: Validate pingUrl is HTTPS or localhost/Tailscale
    if (pingUrl !== null) {
      const parsed = new URL(pingUrl);
      if (parsed.protocol !== 'https:') {
        const hostname = parsed.hostname;
        const isLocalhost = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
        const isTailscale = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(hostname);
        const isPrivateNetwork = /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(hostname);
        if (!isLocalhost && !isTailscale && !isPrivateNetwork) {
          throw new Error(
            `Insecure ping URL rejected: ${parsed.origin}. HTTPS is required for non-localhost connections.`
          );
        }
      }
    }

    this._isOnline =
      typeof navigator !== "undefined" ? navigator.onLine : true;
    this.pingUrl = pingUrl;
    this.pingIntervalMs = pingIntervalMs;

    this.boundOnline = () => this.updateStatus(true);
    this.boundOffline = () => this.updateStatus(false);

    if (typeof window !== "undefined") {
      window.addEventListener("online", this.boundOnline);
      window.addEventListener("offline", this.boundOffline);
    }

    if (this.pingUrl) {
      this.startPing();
    }
  }

  /**
   * Whether the client is currently considered online.
   */
  get isOnline(): boolean {
    return this._isOnline;
  }

  /**
   * Register a callback for status changes.
   *
   * @param callback - Function called with the new online status.
   * @returns A function to unregister the callback.
   */
  onStatusChange(callback: StatusChangeCallback): () => void {
    this.listeners.add(callback);
    return () => {
      this.listeners.delete(callback);
    };
  }

  /**
   * Manually trigger a connectivity check via ping.
   *
   * @returns True if the ping succeeded, false otherwise.
   */
  async checkNow(): Promise<boolean> {
    if (!this.pingUrl) {
      this._isOnline =
        typeof navigator !== "undefined" ? navigator.onLine : true;
      return this._isOnline;
    }

    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5_000);

      const response = await fetch(this.pingUrl, {
        method: "HEAD",
        mode: "no-cors",
        cache: "no-store",
        signal: controller.signal,
      });
      clearTimeout(timeout);

      this.updateStatus(true);
      return true;
    } catch {
      this.updateStatus(false);
      return false;
    }
  }

  /**
   * Stop monitoring and clean up event listeners and timers.
   */
  destroy(): void {
    if (typeof window !== "undefined") {
      window.removeEventListener("online", this.boundOnline);
      window.removeEventListener("offline", this.boundOffline);
    }

    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }

    this.listeners.clear();
  }

  private updateStatus(online: boolean): void {
    if (this._isOnline !== online) {
      this._isOnline = online;
      for (const listener of this.listeners) {
        try {
          listener(online);
        } catch {
          // Don't let listener errors break the notification loop
        }
      }
    }
  }

  private startPing(): void {
    this.pingTimer = setInterval(() => {
      this.checkNow();
    }, this.pingIntervalMs);
  }
}
