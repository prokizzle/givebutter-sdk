import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  ensureWebhook,
  GivebutterApiError,
  GivebutterClient,
  retryAfterMs,
  verifyWebhookSignature,
} from "../src/index.js";

type Reply = { status?: number; body?: unknown; headers?: Record<string, string> } | Error;

/** A fetch that answers from a queue and records each call. */
function fakeFetch(replies: Reply[]) {
  const calls: { url: string; method: string; body?: unknown; auth?: string }[] = [];
  const fn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const headers = init?.headers as Record<string, string>;
    calls.push({
      url: String(url),
      method: init?.method ?? "GET",
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      auth: headers?.Authorization,
    });
    const reply = replies.shift();
    if (!reply) throw new Error(`unexpected request ${init?.method} ${url}`);
    if (reply instanceof Error) throw reply;
    const status = reply.status ?? 200;
    const text = reply.body === undefined ? "" : JSON.stringify(reply.body);
    return new Response(status === 204 ? null : text, { status, headers: reply.headers });
  });
  return { fetch: fn as unknown as typeof fetch, calls };
}

const client = (replies: Reply[], extra: object = {}) => {
  const f = fakeFetch(replies);
  return { gb: new GivebutterClient({ apiKey: "key", fetch: f.fetch, ...extra }), calls: f.calls };
};

describe("transport", () => {
  it("sends the bearer key and unwraps { data }", async () => {
    const { gb, calls } = client([{ body: { data: { id: 7, title: "Camp", status: "active" } } }]);
    await expect(gb.getCampaign(7)).resolves.toMatchObject({ id: 7, title: "Camp" });
    expect(calls[0]).toMatchObject({ url: "https://api.givebutter.com/v1/campaigns/7", auth: "Bearer key" });
  });

  it("retries a 429 after Retry-After, then succeeds", async () => {
    const { gb, calls } = client([
      { status: 429, headers: { "retry-after": "0" } },
      { body: { data: [], meta: { last_page: 1 } } },
    ]);
    await expect(gb.listCampaigns()).resolves.toMatchObject({ data: [] });
    expect(calls).toHaveLength(2);
  });

  it("retries a GET once after a 5xx but never retries a write", async () => {
    const get = client([{ status: 502 }, { body: { data: [] } }]);
    await expect(get.gb.listWebhooks()).resolves.toMatchObject({ data: [] });
    const post = client([{ status: 502, body: { message: "bad gateway" } }]);
    await expect(post.gb.createWebhook({ url: "https://x.test", events: ["a"] })).rejects.toMatchObject({
      code: "server",
      status: 502,
    });
    expect(post.calls).toHaveLength(1);
  });

  it("classifies errors and keeps the response body", async () => {
    const { gb } = client([{ status: 422, body: { message: "Code taken" } }]);
    const error = await gb.createDiscountCode(1, { code: "X", type: "fixed", amount: 5, uses: 1 }).catch((e) => e);
    expect(error).toBeInstanceOf(GivebutterApiError);
    expect(error).toMatchObject({ code: "validation", status: 422, responseBody: { message: "Code taken" } });
    expect(error.message).toContain("Code taken");
  });

  it("turns network failures into code network, after one GET retry", async () => {
    const { gb, calls } = client([new TypeError("fetch failed"), new TypeError("fetch failed")]);
    await expect(gb.getTransaction("t1")).rejects.toMatchObject({ code: "network", status: 0 });
    expect(calls).toHaveLength(2);
  });

  it("rejects a response that does not match the schema", async () => {
    const { gb } = client([{ body: { data: { nope: true } } }]);
    await expect(gb.getWebhook("w1")).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("blocks writes in read-only mode without calling fetch", async () => {
    const { gb, calls } = client([], { readonly: true });
    await expect(gb.updateDiscountCode(1, 2, { active: false })).rejects.toMatchObject({ code: "readonly" });
    expect(calls).toHaveLength(0);
  });

  it("exposes request() for unwrapped endpoints, honouring readonly", async () => {
    const { gb, calls } = client([{ body: { data: [] } }]);
    const schema = z.object({ data: z.array(z.unknown()) });
    await expect(gb.request("GET", "/transactions?limit=50&after=t9", schema)).resolves.toEqual({ data: [] });
    expect(calls[0]?.url).toBe("https://api.givebutter.com/v1/transactions?limit=50&after=t9");
    const ro = client([], { readonly: true });
    await expect(ro.gb.request("POST", "/x", schema, {})).rejects.toMatchObject({ code: "readonly" });
  });

  it("uses the global fetch at call time when none is passed", async () => {
    const gb = new GivebutterClient({ apiKey: "key" });
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(JSON.stringify({ data: [] })));
    await gb.listWebhooks();
    expect(spy).toHaveBeenCalledOnce();
    spy.mockRestore();
  });

  it("parses Retry-After as seconds or a date, capped at 30 s", () => {
    expect(retryAfterMs("2", 1)).toBe(2000);
    expect(retryAfterMs("600", 1)).toBe(30_000);
    expect(retryAfterMs(new Date(5000).toUTCString(), 1, 0)).toBe(5000);
    expect(retryAfterMs(null, 3)).toBe(4000);
  });
});

describe("resources", () => {
  it("normalizes Givebutter's offset-less timestamps to ISO UTC", async () => {
    const { gb } = client([
      {
        body: {
          data: { id: 3, used: "2", active: true, created_at: "2026-06-01 12:00:00", expires_at: null },
        },
      },
    ]);
    const code = await gb.getDiscountCode(9, 3);
    expect(code.created_at).toBe("2026-06-01T12:00:00.000Z");
    expect(code.used).toBe(2);
  });

  it("sends all_items when no items are given, and treats a 404 delete as done", async () => {
    const { gb, calls } = client([{ body: { id: 1, used: 0, active: true } }, { status: 404 }]);
    await gb.createDiscountCode(5, { code: "FREE", type: "fixed", amount: 10, uses: 1 });
    expect(calls[0]?.body).toMatchObject({ all_items: true, active: true, code: "FREE" });
    await expect(gb.deleteDiscountCode(5, 1)).resolves.toBeUndefined();
  });

  it("collects every page, and refuses past maxPages instead of returning part of the list", async () => {
    const two = client([
      { body: { data: [{ id: "w1", url: "u" }], meta: { last_page: 2 } } },
      { body: { data: [{ id: "w2", url: "u" }], meta: { last_page: 2 } } },
    ]);
    expect((await two.gb.listAllWebhooks()).map((w) => w.id)).toEqual(["w1", "w2"]);
    expect(two.calls[1]?.url).toContain("page=2&per_page=100");

    const many = client([{ body: { data: [], meta: { last_page: 5 } } }], { maxPages: 3 });
    await expect(many.gb.listAllCampaigns()).rejects.toMatchObject({ code: "too_many_pages" });
  });

  it("rejects a bad page number before calling fetch", async () => {
    const { gb, calls } = client([]);
    await expect(gb.listTransactions({ page: 0 })).rejects.toMatchObject({ code: "validation" });
    expect(calls).toHaveLength(0);
  });
});

describe("webhooks", () => {
  it("verifies the signature header in constant time", () => {
    expect(verifyWebhookSignature("secret", "secret")).toBe(true);
    expect(verifyWebhookSignature("secret-but-longer", "secret")).toBe(false);
    expect(verifyWebhookSignature(null, "secret")).toBe(false);
    expect(verifyWebhookSignature("", "")).toBe(false);
  });

  const URL_ = "https://app.test/hooks/givebutter";
  const events = ["transaction.succeeded"];

  it("reuses the stored webhook when its secret is known", async () => {
    const { gb, calls } = client([
      { body: { data: { id: "w1", url: URL_ } } },
      { body: { data: [{ id: "w1", url: URL_ }], meta: { last_page: 1 } } },
      { body: { data: { id: "w1", url: URL_ } } },
    ]);
    await expect(ensureWebhook(gb, { url: URL_, events, knownWebhookId: "w1", knownSecret: "s1" })).resolves.toEqual({
      webhookId: "w1",
      signingSecret: "s1",
    });
    expect(calls.map((c) => c.method)).toEqual(["GET", "GET", "PUT"]);
    expect(calls[2]?.body).toMatchObject({ enabled: true });
  });

  it("disables same-URL webhooks it cannot verify and creates a fresh one", async () => {
    const { gb, calls } = client([
      { body: { data: [{ id: "old", url: URL_ }], meta: { last_page: 1 } } },
      { body: { data: { id: "old", url: URL_ } } },
      { body: { data: { id: "new", url: URL_, signature: "fresh" } } },
    ]);
    await expect(ensureWebhook(gb, { url: URL_, events })).resolves.toEqual({
      webhookId: "new",
      signingSecret: "fresh",
    });
    expect(calls[1]).toMatchObject({ method: "PUT", body: { enabled: false } });
    expect(calls[2]).toMatchObject({ method: "POST" });
  });

  it("disables the stored webhook too when its secret is unknown", async () => {
    const { gb, calls } = client([
      { body: { data: { id: "w1", url: URL_ } } },
      { body: { data: [{ id: "w1", url: URL_ }], meta: { last_page: 1 } } },
      { body: { data: { id: "w1", url: URL_ } } },
      { body: { id: "w2", url: URL_ } },
      { body: { data: { id: "w2", url: URL_, signature: "s2" } } },
    ]);
    await expect(ensureWebhook(gb, { url: URL_, events, knownWebhookId: "w1" })).resolves.toEqual({
      webhookId: "w2",
      signingSecret: "s2",
    });
    expect(calls[2]).toMatchObject({
      method: "PUT",
      url: expect.stringContaining("/webhooks/w1"),
      body: { enabled: false },
    });
    expect(calls[4]).toMatchObject({ method: "GET", url: expect.stringContaining("/webhooks/w2") });
  });
});
