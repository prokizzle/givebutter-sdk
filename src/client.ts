import { z } from "zod";

import { GivebutterApiError } from "./errors.js";
import { type HttpMethod, Transport, type TransportOptions } from "./http.js";
import {
  type Campaign,
  campaignSchema,
  type DiscountCode,
  discountCodeSchema,
  type Page,
  page,
  single,
  type TicketItem,
  type Transaction,
  ticketItemSchema,
  transactionSchema,
  type Webhook,
  type WebhookActivity,
  webhookActivitySchema,
  webhookSchema,
} from "./schemas.js";

export interface GivebutterClientOptions extends TransportOptions {
  /** Throw before any write reaches the network. Useful against a production key in staging. */
  readonly?: boolean;
  /** `listAll*` methods throw past this many pages instead of returning a partial list. Default 100. */
  maxPages?: number;
}

export interface CreateDiscountCodeInput {
  code: string;
  type: "fixed" | "percentage";
  amount: number;
  uses: number;
  items?: number[];
  all_items?: boolean;
  active?: boolean;
}

export interface UpdateDiscountCodeInput {
  active?: boolean;
  amount?: number;
  uses?: number;
}

export interface WebhookInput {
  url: string;
  /** Givebutter requires at least one event. */
  events: string[];
  enabled?: boolean;
}

type Id = string | number;
const seg = (id: Id) => encodeURIComponent(String(id));

const campaignPage = page(campaignSchema);
const ticketPage = page(ticketItemSchema);
const codePage = page(discountCodeSchema);
const transactionPage = page(transactionSchema);
const webhookPage = page(webhookSchema);
const activityPage = page(webhookActivitySchema);

/**
 * Unofficial client for the Givebutter REST API (v1).
 *
 * Retries a 429 after `Retry-After`, retries a failed GET once, times out each attempt, and turns
 * every failure into a `GivebutterApiError` with a `code` you can branch on.
 */
export class GivebutterClient {
  private readonly http: Transport;
  private readonly readonly: boolean;
  private readonly maxPages: number;

  constructor(options: GivebutterClientOptions) {
    this.http = new Transport(options);
    this.readonly = options.readonly ?? false;
    this.maxPages = options.maxPages ?? 100;
  }

  // Campaigns

  async listCampaigns(opts: { page?: number; perPage?: number } = {}): Promise<Page<Campaign>> {
    return this.get(`/campaigns?${pageQuery(opts)}`, campaignPage);
  }

  async listAllCampaigns(): Promise<Campaign[]> {
    return this.collect((p) => this.listCampaigns({ page: p, perPage: 100 }));
  }

  async getCampaign(id: Id): Promise<Campaign> {
    return this.get(`/campaigns/${seg(id)}`, single(campaignSchema));
  }

  async listTicketItems(campaignId: Id, opts: { page?: number; perPage?: number } = {}): Promise<Page<TicketItem>> {
    return this.get(`/campaigns/${seg(campaignId)}/items/tickets?${pageQuery(opts)}`, ticketPage);
  }

  async listAllTicketItems(campaignId: Id): Promise<TicketItem[]> {
    return this.collect((p) => this.listTicketItems(campaignId, { page: p, perPage: 100 }));
  }

  // Discount codes. Single-code paths are nested under the campaign; unscoped ones 404 or 405.

  async listDiscountCodes(campaignId: Id, opts: { page?: number; code?: string } = {}): Promise<Page<DiscountCode>> {
    const query = pageQuery(opts);
    if (opts.code) query.set("code", opts.code);
    return this.get(`/campaigns/${seg(campaignId)}/discount-codes?${query}`, codePage);
  }

  async getDiscountCode(campaignId: Id, codeId: Id): Promise<DiscountCode> {
    return this.get(`/campaigns/${seg(campaignId)}/discount-codes/${seg(codeId)}`, single(discountCodeSchema));
  }

  async createDiscountCode(campaignId: Id, input: CreateDiscountCodeInput): Promise<DiscountCode> {
    const body = { all_items: !input.items?.length, active: true, ...input };
    return this.write("POST", `/campaigns/${seg(campaignId)}/discount-codes`, single(discountCodeSchema), body);
  }

  async updateDiscountCode(campaignId: Id, codeId: Id, input: UpdateDiscountCodeInput): Promise<DiscountCode> {
    const path = `/campaigns/${seg(campaignId)}/discount-codes/${seg(codeId)}`;
    return this.write("PATCH", path, single(discountCodeSchema), input);
  }

  /** Resolves when the code is gone, including when it was already gone (404). */
  async deleteDiscountCode(campaignId: Id, codeId: Id): Promise<void> {
    try {
      await this.write("DELETE", `/campaigns/${seg(campaignId)}/discount-codes/${seg(codeId)}`, z.unknown());
    } catch (error) {
      if (error instanceof GivebutterApiError && error.code === "not_found") return;
      throw error;
    }
  }

  // Transactions

  async listTransactions(
    opts: { page?: number; perPage?: number; updatedSince?: string } = {},
  ): Promise<Page<Transaction>> {
    const query = pageQuery(opts);
    if (opts.updatedSince) query.set("updated_since", opts.updatedSince);
    return this.get(`/transactions?${query}`, transactionPage);
  }

  async getTransaction(id: Id): Promise<Transaction> {
    return this.get(`/transactions/${seg(id)}`, single(transactionSchema));
  }

  // Webhooks

  async listWebhooks(opts: { page?: number; perPage?: number } = {}): Promise<Page<Webhook>> {
    return this.get(`/webhooks?${pageQuery(opts)}`, webhookPage);
  }

  async listAllWebhooks(): Promise<Webhook[]> {
    return this.collect((p) => this.listWebhooks({ page: p, perPage: 100 }));
  }

  async getWebhook(id: Id): Promise<Webhook> {
    return this.get(`/webhooks/${seg(id)}`, single(webhookSchema));
  }

  async createWebhook(input: WebhookInput): Promise<Webhook> {
    return this.write("POST", "/webhooks", single(webhookSchema), input);
  }

  async updateWebhook(id: Id, input: WebhookInput): Promise<Webhook> {
    return this.write("PUT", `/webhooks/${seg(id)}`, single(webhookSchema), input);
  }

  /** Delivery attempts for one webhook, newest first. */
  async listWebhookActivities(
    webhookId: Id,
    opts: { page?: number; status?: "succeeded" | "failed" } = {},
  ): Promise<Page<WebhookActivity>> {
    const query = pageQuery(opts);
    if (opts.status) query.set("status", opts.status);
    return this.get(`/webhooks/${seg(webhookId)}/activities?${query}`, activityPage);
  }

  /**
   * Send any request with the client's auth, retries, timeout and error handling, for endpoints or
   * query parameters this client does not wrap. `path` starts after `/v1`, e.g. `/transactions?limit=50`.
   * Writes still honour `readonly`.
   */
  async request<T>(method: HttpMethod, path: string, schema: z.ZodType<T>, body?: unknown): Promise<T> {
    return method === "GET" ? this.get(path, schema) : this.write(method, path, schema, body);
  }

  // Internals

  private get<T>(path: string, schema: z.ZodType<T>): Promise<T> {
    return this.http.request("GET", path, schema);
  }

  private async write<T>(
    method: Exclude<HttpMethod, "GET">,
    path: string,
    schema: z.ZodType<T>,
    body?: unknown,
  ): Promise<T> {
    if (this.readonly) {
      throw new GivebutterApiError(`${method} ${path} blocked: client is read-only`, 0, "readonly");
    }
    return this.http.request(method, path, schema, body);
  }

  private async collect<T>(fetchPage: (page: number) => Promise<Page<T>>): Promise<T[]> {
    const first = await fetchPage(1);
    const last = first.meta?.last_page ?? 1;
    if (last > this.maxPages) {
      throw new GivebutterApiError(`List has ${last} pages; maxPages is ${this.maxPages}`, 0, "too_many_pages");
    }
    const rows = [...first.data];
    for (let p = 2; p <= last; p++) rows.push(...(await fetchPage(p)).data);
    return rows;
  }
}

function pageQuery(opts: { page?: number; perPage?: number }): URLSearchParams {
  const query = new URLSearchParams();
  for (const [key, value] of [
    ["page", opts.page],
    ["per_page", opts.perPage],
  ] as const) {
    if (value === undefined) continue;
    if (!Number.isInteger(value) || value < 1) {
      throw new GivebutterApiError(`${key} must be an integer >= 1, got ${value}`, 0, "validation");
    }
    query.set(key, String(value));
  }
  return query;
}
