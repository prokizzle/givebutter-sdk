export type GivebutterErrorCode =
  | "rate_limited"
  | "not_found"
  | "validation"
  | "auth"
  | "client_error"
  | "server"
  | "network"
  | "timeout"
  | "invalid_response"
  | "readonly"
  | "too_many_pages";

/** Every failure this client throws. `status` is 0 when no HTTP response arrived. */
export class GivebutterApiError extends Error {
  readonly status: number;
  readonly code: GivebutterErrorCode;
  readonly responseBody: unknown;

  constructor(message: string, status: number, code: GivebutterErrorCode, responseBody: unknown = null) {
    super(message);
    this.name = "GivebutterApiError";
    this.status = status;
    this.code = code;
    this.responseBody = responseBody;
  }
}

export function classifyStatus(status: number): GivebutterErrorCode {
  if (status === 401 || status === 403) return "auth";
  if (status === 404) return "not_found";
  if (status === 422) return "validation";
  if (status === 429) return "rate_limited";
  if (status >= 500) return "server";
  return "client_error";
}

/** The `message` or `error` string from an error body, cut to 200 characters for logs. */
export function errorMessageOf(body: unknown): string | undefined {
  if (!body || typeof body !== "object") return undefined;
  for (const key of ["message", "error"]) {
    const value = (body as Record<string, unknown>)[key];
    if (typeof value === "string") return value.length > 200 ? `${value.slice(0, 200)}...` : value;
  }
  return undefined;
}
