import type { z } from "zod";

import { classifyStatus, errorMessageOf, GivebutterApiError } from "./errors.js";

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface ResponseInfo {
  method: HttpMethod;
  path: string;
  status: number;
  attempt: number;
  durationMs: number;
}

export interface TransportOptions {
  apiKey: string;
  /** Default `https://api.givebutter.com/v1`. */
  baseUrl?: string;
  /** Per-attempt timeout. Default 15000. */
  timeoutMs?: number;
  /** Retries after a 429, honouring `Retry-After` (capped at 30 s). Default 3. */
  maxRateLimitRetries?: number;
  /** Retries of a GET after a 5xx or a network error. Writes are never retried. Default 1. */
  maxServerRetries?: number;
  /** Defaults to the global `fetch`. */
  fetch?: typeof fetch;
  /** Called after every HTTP response, including retried ones. Use it for logging. */
  onResponse?: (info: ResponseInfo) => void;
}

const RETRY_AFTER_CAP_MS = 30_000;

export class Transport {
  private readonly options: Required<Omit<TransportOptions, "onResponse" | "fetch">> &
    Pick<TransportOptions, "onResponse" | "fetch">;

  constructor(options: TransportOptions) {
    if (!options.apiKey) throw new GivebutterApiError("Givebutter API key is empty", 0, "auth");
    this.options = {
      baseUrl: "https://api.givebutter.com/v1",
      timeoutMs: 15_000,
      maxRateLimitRetries: 3,
      maxServerRetries: 1,
      ...options,
    };
  }

  /** Send one request and parse the JSON body with `schema`. A 204 or empty body parses as `null`. */
  async request<T>(method: HttpMethod, path: string, schema: z.ZodType<T>, body?: unknown): Promise<T> {
    const raw = await this.send(method, path, body);
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      throw new GivebutterApiError(
        `${method} ${path}: unexpected response shape: ${parsed.error.message}`,
        200,
        "invalid_response",
        raw,
      );
    }
    return parsed.data;
  }

  private async send(method: HttpMethod, path: string, body: unknown): Promise<unknown> {
    const { maxRateLimitRetries, maxServerRetries } = this.options;
    let rateLimited = 0;
    let serverErrors = 0;

    for (let attempt = 1; ; attempt++) {
      const started = Date.now();
      let res: Response;
      try {
        res = await this.fetchOnce(method, path, body);
      } catch (error) {
        if (method === "GET" && serverErrors < maxServerRetries) {
          serverErrors++;
          await sleep(500 * serverErrors);
          continue;
        }
        throw error;
      }
      this.options.onResponse?.({ method, path, status: res.status, attempt, durationMs: Date.now() - started });

      if (res.status === 429 && rateLimited < maxRateLimitRetries) {
        rateLimited++;
        await discard(res);
        await sleep(retryAfterMs(res.headers.get("retry-after"), rateLimited));
        continue;
      }
      if (method === "GET" && res.status >= 500 && serverErrors < maxServerRetries) {
        serverErrors++;
        await discard(res);
        await sleep(500 * serverErrors);
        continue;
      }

      const parsed = await readBody(res);
      if (res.ok) return parsed;
      const message = errorMessageOf(parsed);
      throw new GivebutterApiError(
        `${method} ${path} failed: ${res.status}${message ? ` (${message})` : ""}`,
        res.status,
        classifyStatus(res.status),
        parsed,
      );
    }
  }

  private async fetchOnce(method: HttpMethod, path: string, body: unknown): Promise<Response> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.options.apiKey}`,
      Accept: "application/json",
    };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    try {
      // The global fetch is read per call, so a polyfill or test spy installed later still applies.
      const doFetch = this.options.fetch ?? globalThis.fetch;
      return await doFetch(`${this.options.baseUrl}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.options.timeoutMs),
      });
    } catch (error) {
      const isTimeout = error instanceof DOMException && error.name === "TimeoutError";
      const message = error instanceof Error ? error.message : String(error);
      throw new GivebutterApiError(
        isTimeout ? `${method} ${path} timed out after ${this.options.timeoutMs} ms` : `${method} ${path}: ${message}`,
        0,
        isTimeout ? "timeout" : "network",
      );
    }
  }
}

/** `Retry-After` as seconds or an HTTP date, capped at 30 s. Without one: exponential backoff from 1 s. */
export function retryAfterMs(header: string | null, attempt: number, now = Date.now()): number {
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds)) return clamp(seconds * 1000);
    const date = Date.parse(header);
    if (!Number.isNaN(date)) return clamp(date - now);
  }
  return clamp(1000 * 2 ** (attempt - 1));
}

function clamp(ms: number): number {
  return Math.max(0, Math.min(ms, RETRY_AFTER_CAP_MS));
}

async function readBody(res: Response): Promise<unknown> {
  if (res.status === 204) return null;
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** Read and drop a body we will not use, so the connection is released. */
async function discard(res: Response): Promise<void> {
  await res.arrayBuffer().catch(() => res.body?.cancel().catch(() => undefined));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
