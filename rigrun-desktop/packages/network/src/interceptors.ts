// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * A request interceptor receives a Request and returns a modified Request.
 */
export type RequestInterceptor = (
  request: Request
) => Request | Promise<Request>;

/**
 * A response interceptor receives a Response and returns a modified Response.
 */
export type ResponseInterceptor = (
  response: Response
) => Response | Promise<Response>;

/**
 * Manages ordered lists of request and response interceptors.
 */
export class InterceptorManager {
  private requestInterceptors: RequestInterceptor[] = [];
  private responseInterceptors: ResponseInterceptor[] = [];

  /**
   * Add a request interceptor. Interceptors run in the order they are added.
   *
   * @param interceptor - The request interceptor function.
   * @returns A function to remove this interceptor.
   */
  addRequestInterceptor(interceptor: RequestInterceptor): () => void {
    this.requestInterceptors.push(interceptor);
    return () => {
      const idx = this.requestInterceptors.indexOf(interceptor);
      if (idx !== -1) this.requestInterceptors.splice(idx, 1);
    };
  }

  /**
   * Add a response interceptor. Interceptors run in the order they are added.
   *
   * @param interceptor - The response interceptor function.
   * @returns A function to remove this interceptor.
   */
  addResponseInterceptor(interceptor: ResponseInterceptor): () => void {
    this.responseInterceptors.push(interceptor);
    return () => {
      const idx = this.responseInterceptors.indexOf(interceptor);
      if (idx !== -1) this.responseInterceptors.splice(idx, 1);
    };
  }

  /**
   * Run all request interceptors in order on the given request.
   *
   * @param request - The initial Request object.
   * @returns The final Request after all interceptors have been applied.
   */
  async applyRequestInterceptors(request: Request): Promise<Request> {
    let current = request;
    for (const interceptor of this.requestInterceptors) {
      current = await interceptor(current);
    }
    return current;
  }

  /**
   * Run all response interceptors in order on the given response.
   *
   * @param response - The initial Response object.
   * @returns The final Response after all interceptors have been applied.
   */
  async applyResponseInterceptors(response: Response): Promise<Response> {
    let current = response;
    for (const interceptor of this.responseInterceptors) {
      current = await interceptor(current);
    }
    return current;
  }
}

/**
 * Create a request interceptor that injects an Authorization bearer token.
 * Only injects the token when the request URL matches the configured base URL
 * origin to prevent credential leakage to third-party hosts.
 *
 * @param getAccessToken - Async function returning the current access token.
 * @param baseUrl - The configured API base URL. Tokens are only injected for requests matching this origin.
 * @returns A RequestInterceptor that adds the Authorization header.
 */
export function createAuthInterceptor(
  getAccessToken: () => Promise<string | null>,
  baseUrl?: string
): RequestInterceptor {
  return async (request: Request): Promise<Request> => {
    // F-70: Only inject Bearer token for requests to the configured base URL origin
    if (baseUrl) {
      const requestOrigin = new URL(request.url).origin;
      const configuredOrigin = new URL(baseUrl).origin;
      if (requestOrigin !== configuredOrigin) {
        return request;
      }
    }
    const token = await getAccessToken();
    if (token) {
      const headers = new Headers(request.headers);
      headers.set("Authorization", `Bearer ${token}`);
      return new Request(request, { headers });
    }
    return request;
  };
}

/**
 * Create a response interceptor that parses error responses.
 *
 * @param onError - Callback invoked with the parsed error body when a non-2xx response is received.
 * @returns A ResponseInterceptor that inspects error responses.
 */
export function createErrorInterceptor(
  onError: (status: number, body: unknown) => void
): ResponseInterceptor {
  return async (response: Response): Promise<Response> => {
    if (!response.ok) {
      // Clone so the body can still be read downstream
      const cloned = response.clone();
      try {
        const body = await cloned.json();
        onError(response.status, body);
      } catch {
        // Body is not JSON; pass through
        onError(response.status, null);
      }
    }
    return response;
  };
}
