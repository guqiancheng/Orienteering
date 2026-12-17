import type { components, paths } from './schema';

type ApiErrorBody = components['schemas']['ErrorResponse'];

export type HttpMethod = 'get' | 'post' | 'put' | 'patch' | 'delete';

type PathOperations<P extends keyof paths> = {
  [M in HttpMethod as paths[P][M] extends never | undefined ? never : M]: paths[P][M];
};

type OperationOf<P extends keyof paths, M extends keyof PathOperations<P>> = NonNullable<
  paths[P][M]
>;

type PathParamsOf<Op> = Op extends { parameters: { path: infer T } } ? T : never;
type QueryParamsOf<Op> = Op extends { parameters: { query?: infer T } } ? T : never;
type JsonRequestBodyOf<Op> = Op extends {
  requestBody: { content: { 'application/json': infer T } };
}
  ? T
  : Op extends {
        requestBody?: { content: { 'application/json': infer T } };
      }
    ? T
    : never;

type SuccessResponseOf<Op> = Op extends {
  responses: infer R;
}
  ? R extends { 200: { content: { 'application/json': infer T } } }
    ? T
    : R extends { 201: { content: { 'application/json': infer T } } }
      ? T
      : R extends { 202: { content: { 'application/json': infer T } } }
        ? T
        : unknown
  : unknown;

export class ApiClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, unknown>;

  constructor(
    status: number,
    code: string,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'ApiClientError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function isApiClientError(err: unknown): err is ApiClientError {
  return err instanceof ApiClientError;
}

export function isEventEndedError(err: unknown): boolean {
  return isApiClientError(err) && err.status === 410 && err.code === 'EVENT_ENDED';
}

export function isTakeoverCodeExpiredError(err: unknown): boolean {
  return isApiClientError(err) && err.status === 410 && err.code === 'TAKEOVER_CODE_EXPIRED';
}

export function isConflictError(err: unknown): boolean {
  return isApiClientError(err) && err.status === 409;
}

export interface ApiClientConfig {
  baseUrl?: string;
  getToken?: () => string | null | undefined;
  fetchImpl?: typeof fetch;
}

export interface RequestOptions<P extends keyof paths, M extends keyof PathOperations<P>> {
  pathParams?: PathParamsOf<OperationOf<P, M>>;
  query?: QueryParamsOf<OperationOf<P, M>>;
  body?: JsonRequestBodyOf<OperationOf<P, M>>;
  token?: string | null;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

/**
 * Options for contract paths that are not generated into `schema.d.ts` yet.
 * IMG-3 uses it for the offline survey upload until IMG-2 mounts the routes and
 * regenerates the schema; callers must wrap it in a typed helper.
 */
export interface UncheckedRequestOptions {
  pathParams?: Record<string, string | number>;
  query?: Record<string, unknown>;
  body?: unknown;
  token?: string | null;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

function normalizeBaseUrl(raw: string | undefined): string {
  if (!raw) {
    return '';
  }
  let normalized = raw.trim();
  while (normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

function interpolatePath(
  template: string,
  pathParams?: Record<string, string | number>,
): string {
  if (!pathParams) {
    return template;
  }
  return template.replace(/\{([^{}]+)\}/g, (_match, key: string) => {
    const value = pathParams[key];
    if (value === undefined || value === null) {
      throw new Error(`Missing required path parameter "${key}" for "${template}"`);
    }
    return encodeURIComponent(String(value));
  });
}

function appendQueryParams(
  url: string,
  query?: Record<string, unknown>,
): string {
  if (!query) {
    return url;
  }
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === '') {
      continue;
    }
    search.set(key, String(value));
  }
  const qs = search.toString();
  return qs ? `${url}?${qs}` : url;
}

async function parseErrorResponse(response: Response): Promise<ApiClientError> {
  let code = `HTTP_${response.status}`;
  let message = response.statusText || `Request failed with status ${response.status}`;
  let details: Record<string, unknown> = {};

  const contentType = response.headers.get('content-type') ?? '';
  if (contentType.includes('application/json')) {
    try {
      const parsed = (await response.json()) as Partial<ApiErrorBody> & {
        detail?: unknown;
      };
      if (typeof parsed.code === 'string' && parsed.code) {
        code = parsed.code;
      }
      if (typeof parsed.message === 'string' && parsed.message) {
        message = parsed.message;
      } else if (typeof parsed.detail === 'string' && parsed.detail) {
        message = parsed.detail;
      }
      if (parsed.details && typeof parsed.details === 'object' && !Array.isArray(parsed.details)) {
        details = parsed.details as Record<string, unknown>;
      }
    } catch {
      // Fallback to HTTP status metadata if error payload is malformed JSON.
    }
  } else {
    try {
      const text = (await response.text()).trim();
      if (text) {
        message = text.slice(0, 300);
      }
    } catch {
      // Ignore secondary stream errors.
    }
  }

  return new ApiClientError(response.status, code, message, details);
}

export class OrienteeringApiClient {
  private baseUrl: string;
  private getToken?: () => string | null | undefined;
  private fetchImpl: typeof fetch;

  constructor(config: ApiClientConfig = {}) {
    this.baseUrl = normalizeBaseUrl(config.baseUrl ?? import.meta.env.VITE_API_BASE_URL);
    this.getToken = config.getToken;
    this.fetchImpl = config.fetchImpl ?? ((...args) => globalThis.fetch(...args));
  }

  setBaseUrl(baseUrl: string): void {
    this.baseUrl = normalizeBaseUrl(baseUrl);
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }

  setTokenProvider(getToken: (() => string | null | undefined) | undefined): void {
    this.getToken = getToken;
  }

  buildUrl(
    pathTemplate: keyof paths | string,
    pathParams?: Record<string, string | number>,
    query?: Record<string, unknown>,
  ): string {
    const interpolated = interpolatePath(String(pathTemplate), pathParams);
    const full = `${this.baseUrl}${interpolated}`;
    return appendQueryParams(full, query);
  }

  private buildHeaders(
    tokenOverride?: string | null,
    extraHeaders?: Record<string, string>,
    isJsonBody?: boolean,
  ): Headers {
    const headers = new Headers(extraHeaders);
    headers.set('Accept', 'application/json');
    if (isJsonBody && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    const resolvedToken = tokenOverride !== undefined ? tokenOverride : this.getToken?.();
    if (resolvedToken) {
      headers.set('Authorization', `Bearer ${resolvedToken}`);
    }
    return headers;
  }

  async request<P extends keyof paths, M extends keyof PathOperations<P>>(
    method: M,
    path: P,
    options: RequestOptions<P, M> = {},
  ): Promise<SuccessResponseOf<OperationOf<P, M>>> {
    const url = this.buildUrl(
      path,
      options.pathParams as Record<string, string | number> | undefined,
      options.query as Record<string, unknown> | undefined,
    );
    const hasBody = options.body !== undefined;
    const headers = this.buildHeaders(options.token, options.headers, hasBody);

    const response = await this.fetchImpl(url, {
      method: String(method).toUpperCase(),
      headers,
      body: hasBody ? JSON.stringify(options.body) : undefined,
      signal: options.signal,
    });

    if (!response.ok) {
      throw await parseErrorResponse(response);
    }

    if (response.status === 204) {
      return undefined as SuccessResponseOf<OperationOf<P, M>>;
    }

    return (await response.json()) as SuccessResponseOf<OperationOf<P, M>>;
  }

  /**
   * JSON request against a path string that is not (yet) part of `schema.d.ts`.
   * Shares URL building, auth headers and ErrorResponse parsing with `request`.
   */
  async requestUnchecked<T>(
    method: HttpMethod,
    pathTemplate: string,
    options: UncheckedRequestOptions = {},
  ): Promise<T> {
    const url = this.buildUrl(pathTemplate, options.pathParams, options.query);
    const hasBody = options.body !== undefined;
    const headers = this.buildHeaders(options.token, options.headers, hasBody);

    const response = await this.fetchImpl(url, {
      method: String(method).toUpperCase(),
      headers,
      body: hasBody ? JSON.stringify(options.body) : undefined,
      signal: options.signal,
    });

    if (!response.ok) {
      throw await parseErrorResponse(response);
    }

    if (response.status === 204) {
      return undefined as T;
    }

    return (await response.json()) as T;
  }

  async requestMultipart<P extends keyof paths, M extends keyof PathOperations<P>>(
    method: M,
    path: P,
    formData: FormData,
    options: Omit<RequestOptions<P, M>, 'body'> = {},
  ): Promise<SuccessResponseOf<OperationOf<P, M>>> {
    const url = this.buildUrl(
      path,
      options.pathParams as Record<string, string | number> | undefined,
      options.query as Record<string, unknown> | undefined,
    );
    const headers = this.buildHeaders(options.token, options.headers, false);

    const response = await this.fetchImpl(url, {
      method: String(method).toUpperCase(),
      headers,
      body: formData,
      signal: options.signal,
    });

    if (!response.ok) {
      throw await parseErrorResponse(response);
    }

    return (await response.json()) as SuccessResponseOf<OperationOf<P, M>>;
  }

  async fetchBinary(
    pathTemplate: keyof paths | string,
    options: {
      pathParams?: Record<string, string | number>;
      query?: Record<string, unknown>;
      token?: string | null;
      signal?: AbortSignal;
    } = {},
  ): Promise<Blob> {
    const url = this.buildUrl(pathTemplate, options.pathParams, options.query);
    const headers = new Headers();
    const resolvedToken = options.token !== undefined ? options.token : this.getToken?.();
    if (resolvedToken) {
      headers.set('Authorization', `Bearer ${resolvedToken}`);
    }

    const response = await this.fetchImpl(url, {
      method: 'GET',
      headers,
      signal: options.signal,
    });

    if (!response.ok) {
      throw await parseErrorResponse(response);
    }
    return response.blob();
  }
}

export const apiClient = new OrienteeringApiClient();
