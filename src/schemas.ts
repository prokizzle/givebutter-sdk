import { z } from "zod";

/**
 * Givebutter returns some timestamps as ISO 8601 and others as `YYYY-MM-DD HH:MM:SS` in UTC with
 * no offset. This accepts both and returns ISO 8601 UTC, so the value is safe to store as-is.
 */
export const givebutterDateTime = z.string().transform((value, ctx) => {
  const bare = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})$/.exec(value);
  const candidate = bare ? `${bare[1]}T${bare[2]}Z` : value;
  const hasZone = bare || /(Z|[+-]\d{2}:?\d{2})$/.test(value);
  const time = hasZone ? Date.parse(candidate) : Number.NaN;
  if (Number.isNaN(time)) {
    ctx.addIssue({ code: "custom", message: `Invalid Givebutter datetime: ${value}` });
    return z.NEVER;
  }
  return new Date(time).toISOString();
});

/** Givebutter ids are numbers on most resources, but older payloads send some as strings. */
const numericId = z.union([z.number(), z.string()]);

const paginationMeta = z.looseObject({
  current_page: z.coerce.number().int().nullish(),
  last_page: z.coerce.number().int().nullish(),
  per_page: z.coerce.number().int().nullish(),
  total: z.coerce.number().int().nullish(),
});

/** A list response: `{ data: T[], meta?, links? }`. */
export const page = <T extends z.ZodType>(item: T) =>
  z.looseObject({ data: z.array(item), meta: paginationMeta.optional(), links: z.unknown().optional() });

/** A single resource, wrapped in `{ data }` on most endpoints and bare on a few. */
export function single<T>(item: z.ZodType<T>): z.ZodType<T> {
  const wrapped = z.object({ data: item }).transform((r) => r.data as T);
  return z.union([wrapped, item]) as unknown as z.ZodType<T>;
}

export const campaignSchema = z.looseObject({
  id: numericId,
  code: z.string().nullish(),
  title: z.string(),
  type: z.string().nullish(),
  status: z.string().nullish(),
  url: z.string().nullish(),
  goal: z.number().nullish(),
  event_id: z.number().nullish(),
});
export type Campaign = z.infer<typeof campaignSchema>;

export const ticketItemSchema = z.looseObject({
  id: numericId,
  campaign_id: numericId,
  name: z.string(),
  description: z.string().nullish(),
  price: z.coerce.number(),
  retail_price: z.coerce.number().nullish(),
  total_quantity: z.number().nullish(),
  subtype: z.string().nullish(),
  active: z.boolean(),
});
export type TicketItem = z.infer<typeof ticketItemSchema>;

export const discountCodeSchema = z.looseObject({
  id: numericId,
  campaign_id: numericId.optional(),
  code: z.string().optional(),
  type: z.string().optional(),
  amount: z.coerce.number().optional(),
  used: z.coerce.number().int().nonnegative(),
  uses: z.coerce.number().nullish(),
  active: z.boolean(),
  items: z.array(z.number()).optional(),
  all_items: z.boolean().optional(),
  starts_at: givebutterDateTime.nullish(),
  expires_at: givebutterDateTime.nullish(),
  created_at: givebutterDateTime.optional(),
  updated_at: givebutterDateTime.optional(),
});
export type DiscountCode = z.infer<typeof discountCodeSchema>;

export const lineItemSchema = z.looseObject({
  type: z.string(),
  subtype: z.string().nullish(),
  description: z.string(),
  price: z.number(),
  discount: z.number(),
  total: z.number(),
  quantity: z.number(),
});

/** One charge inside a transaction. A transaction can hold several (e.g. a ticket and a donation). */
export const chargeSchema = z.looseObject({
  id: z.string().optional(),
  amount: z.number().optional(),
  captured: z.boolean().optional(),
  captured_at: givebutterDateTime.nullish(),
  refunded: z.boolean().optional(),
  refunded_at: givebutterDateTime.nullish(),
  line_items: z.array(lineItemSchema).optional(),
});

export const transactionSchema = z.looseObject({
  id: z.string(),
  campaign_id: numericId.nullish(),
  status: z.string(),
  amount: z.number(),
  email: z.string().nullish(),
  first_name: z.string().nullish(),
  last_name: z.string().nullish(),
  payment_method: z.string().nullish(),
  refunded: z.boolean().optional(),
  created_at: givebutterDateTime,
  updated_at: givebutterDateTime.optional(),
  transactions: z.array(chargeSchema).optional(),
});
export type Transaction = z.infer<typeof transactionSchema>;

/** `signature` is the webhook's signing secret. Givebutter returns it null, or leaves it out, on some reads. */
export const webhookSchema = z.looseObject({
  id: z.string(),
  url: z.string(),
  signature: z.string().nullish(),
  name: z.string().nullish(),
  events: z.array(z.string()).optional(),
  enabled: z.boolean().optional(),
});
export type Webhook = z.infer<typeof webhookSchema>;

export const webhookActivitySchema = z.looseObject({
  id: z.string(),
  webhook_id: z.string().optional(),
  status: z.string(),
  status_description: z.string().nullish(),
  event: z.string(),
  url: z.string().optional(),
  payload: z.unknown(),
  response: z.unknown().optional(),
  created_at: givebutterDateTime,
  updated_at: givebutterDateTime.optional(),
});
export type WebhookActivity = z.infer<typeof webhookActivitySchema>;

export type Page<T> = { data: T[]; meta?: z.infer<typeof paginationMeta>; links?: unknown };
