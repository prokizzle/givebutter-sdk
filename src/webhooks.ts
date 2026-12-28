import { createHash, timingSafeEqual } from "node:crypto";

import type { GivebutterClient } from "./client.js";
import { GivebutterApiError } from "./errors.js";
import type { Webhook } from "./schemas.js";

/**
 * Check a webhook request's `Signature` header. Givebutter sends the webhook's signing secret
 * itself in that header (it is not an HMAC of the body), so this is a constant-time equality
 * check. Both sides are hashed first, so a header of a different length cannot throw or reveal
 * the secret's length.
 */
export function verifyWebhookSignature(signatureHeader: string | null | undefined, secret: string): boolean {
  if (!signatureHeader || !secret) return false;
  return timingSafeEqual(sha256(signatureHeader), sha256(secret));
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

export interface EnsureWebhookInput {
  url: string;
  events: string[];
  /** The webhook id you stored last time, if any. */
  knownWebhookId?: string | null;
  /** The signing secret you stored for that id, if any. */
  knownSecret?: string | null;
}

export interface EnsuredWebhook {
  webhookId: string;
  signingSecret: string;
}

const DUPLICATE = "A webhook with these values already exists.";

/**
 * Make sure exactly one enabled webhook points at `url`, subscribed to `events`, and return its
 * id and signing secret. Safe to call on every deploy or every "connect" click.
 *
 * Givebutter only reliably returns a webhook's secret when it is created, and returns it as the
 * nullable `signature` field. So a webhook whose secret is unknown cannot be reused: it is
 * disabled and a fresh one is created. Other webhooks for the same URL without a secret are
 * disabled too, so they stop delivering events you cannot verify.
 */
export async function ensureWebhook(client: GivebutterClient, input: EnsureWebhookInput): Promise<EnsuredWebhook> {
  const { url, events, knownWebhookId, knownSecret } = input;
  const sameUrl = async () => (await client.listAllWebhooks()).filter((w) => w.url === url);

  // 1. The stored webhook, if it still exists.
  let webhook: Webhook | null = knownWebhookId ? await getOrNull(client, knownWebhookId) : null;
  let secret = webhook?.signature ?? (webhook ? (knownSecret ?? null) : null);
  let matches = await sameUrl();

  // 2. Otherwise one for the same URL, preferring one whose secret Givebutter returned.
  if (!webhook) {
    webhook = matches.find((w) => w.signature) ?? null;
    secret = webhook?.signature ?? null;
  }

  // 3. Disable every same-URL webhook we cannot verify, including ours when its secret is unknown,
  // then update ours or create a new one.
  const keepId = webhook && secret ? webhook.id : null;
  for (const other of matches) {
    if (other.id === keepId || other.signature) continue;
    await client.updateWebhook(other.id, { url, events, enabled: false });
  }

  if (webhook && secret) {
    webhook = await client.updateWebhook(webhook.id, { url, events, enabled: true });
  } else {
    try {
      webhook = await client.createWebhook({ url, events });
    } catch (error) {
      if (!(error instanceof GivebutterApiError && error.code === "validation" && messageOf(error) === DUPLICATE)) {
        throw error;
      }
      // A webhook with identical values exists but was not in the list (eventual consistency).
      matches = await sameUrl();
      for (const other of matches) await client.updateWebhook(other.id, { url, events, enabled: false });
      webhook = await client.createWebhook({ url, events });
    }
    secret = webhook.signature ?? null;
  }

  // Create and update sometimes omit the secret; a read returns it.
  secret = webhook.signature ?? secret ?? (await client.getWebhook(webhook.id)).signature ?? null;
  if (!secret)
    throw new GivebutterApiError(`No signing secret returned for webhook ${webhook.id}`, 0, "invalid_response");
  return { webhookId: webhook.id, signingSecret: secret };
}

async function getOrNull(client: GivebutterClient, id: string): Promise<Webhook | null> {
  try {
    return await client.getWebhook(id);
  } catch (error) {
    if (error instanceof GivebutterApiError && error.code === "not_found") return null;
    throw error;
  }
}

function messageOf(error: GivebutterApiError): unknown {
  const body = error.responseBody;
  return body && typeof body === "object" && "message" in body ? body.message : undefined;
}
