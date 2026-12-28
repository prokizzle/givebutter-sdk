# @prokizzle/givebutter-sdk

An unofficial, typed client for the [Givebutter](https://givebutter.com) REST API (v1), extracted from a production app that takes camp dues, tickets and donations through Givebutter.

> **Not affiliated with Givebutter.** This is a community library. "Givebutter" is a trademark of its owner. Check behaviour against [Givebutter's API docs](https://docs.givebutter.com) before relying on it for money.

```sh
npm install @prokizzle/givebutter-sdk
```

```ts
import { GivebutterApiError, GivebutterClient } from "@prokizzle/givebutter-sdk";

const gb = new GivebutterClient({ apiKey: process.env.GIVEBUTTER_API_KEY! });

const campaigns = await gb.listAllCampaigns();
const tickets = await gb.listAllTicketItems(campaigns[0].id);

try {
  await gb.createDiscountCode(campaigns[0].id, { code: "SCHOLAR-42", type: "fixed", amount: 250, uses: 1 });
} catch (error) {
  if (error instanceof GivebutterApiError && error.code === "validation") {
    // The code already exists. error.responseBody has Givebutter's message.
  } else {
    throw error;
  }
}
```

## What it handles

- **Rate limits.** A 429 is retried up to 3 times, after `Retry-After` (seconds or an HTTP date, capped at 30 s).
- **Flaky reads.** A GET that fails with a 5xx or a network error is retried once. Writes are never retried, so a retry cannot create a second charge-related record.
- **Hung requests.** Each attempt times out after 15 s.
- **Errors you can branch on.** Every failure is a `GivebutterApiError` with `status` (0 when no response arrived), `responseBody`, and a `code`: `rate_limited`, `not_found`, `validation`, `auth`, `client_error`, `server`, `network`, `timeout`, `invalid_response`, `readonly`, `too_many_pages`.
- **Inconsistent shapes.** Single resources come back as `{ data }` on most endpoints and bare on a few; both are unwrapped. Ids may be numbers or strings. Timestamps like `2026-06-01 12:00:00` (UTC, no offset) are normalized to ISO 8601 (`givebutterDateTime` is exported for your own schemas).
- **Pagination.** `listAll*` methods follow `meta.last_page`, and throw `too_many_pages` past `maxPages` (default 100) instead of returning part of a list.
- **Read-only mode.** `new GivebutterClient({ apiKey, readonly: true })` throws before any write leaves the process, for staging environments that hold a production key.

Responses are validated with [zod](https://zod.dev) and unknown fields are kept, so a new Givebutter field does not break parsing.

| Area | Methods |
| --- | --- |
| Campaigns | `listCampaigns`, `listAllCampaigns`, `getCampaign`, `listTicketItems`, `listAllTicketItems` |
| Discount codes | `listDiscountCodes`, `getDiscountCode`, `createDiscountCode`, `updateDiscountCode`, `deleteDiscountCode` (a 404 counts as deleted) |
| Transactions | `listTransactions` (`updatedSince`), `getTransaction` |
| Webhooks | `listWebhooks`, `listAllWebhooks`, `getWebhook`, `createWebhook`, `updateWebhook`, `listWebhookActivities` |

For an endpoint or query parameter not wrapped here, `gb.request(method, path, zodSchema, body?)` sends it with the same auth, retries, timeout and errors.

Options: `baseUrl`, `timeoutMs`, `maxRateLimitRetries`, `maxServerRetries`, `fetch`, and `onResponse` (called after every HTTP response, for logging).

## Webhooks

Givebutter sends the webhook's signing secret itself in the `Signature` header; it is not an HMAC of the body. Compare it in constant time:

```ts
import { verifyWebhookSignature } from "@prokizzle/givebutter-sdk";

if (!verifyWebhookSignature(request.headers.get("signature"), storedSecret)) {
  return new Response("Invalid signature", { status: 401 });
}
```

Givebutter reliably returns a webhook's secret only when the webhook is created. `ensureWebhook` deals with that: it makes sure one enabled webhook points at your URL, disables same-URL webhooks whose secret you cannot know, creates a fresh one when needed, and returns the id and secret to store. It is safe to run on every deploy.

```ts
import { ensureWebhook } from "@prokizzle/givebutter-sdk";

const { webhookId, signingSecret } = await ensureWebhook(gb, {
  url: "https://app.example.com/api/webhooks/givebutter",
  events: ["transaction.succeeded", "ticket.created", "refund.created"],
  knownWebhookId: saved?.webhookId,
  knownSecret: saved?.signingSecret,
});
```

## License

MIT
