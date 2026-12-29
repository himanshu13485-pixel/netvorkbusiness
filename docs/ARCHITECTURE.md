# How it works

`apps/api` NestJS, PostgreSQL (Prisma), Redis (BullMQ). `apps/web` React. One codebase runs as `APP_ROLE=api`, `worker` or `all`.

**Company isolation.** `ctx.db` (`core/prisma.ts`) adds the company filter to every query on models with `tenantId`. Use it in controllers. Use the plain `db` only with an explicit `tenantId`. Ids sent by a client must be looked up through `ctx.db` before being stored.

**Sending** (`whatsapp/messaging.ts`). Every message goes through `queue()`: subscription, plan limit, consent, 24-hour window, template, wallet hold. The worker claims a message *before* calling Meta, so a crash can lose one but never send it twice. If Meta gives no answer, the message is not resent; the status webhook, matched by our own id in `biz_opaque_callback_data`, or the hourly sweep decides.

**Receiving** (`whatsapp/inbound.ts`). Verify the signature, store the raw event, answer, then process in a queue. Meta has no replay, so stored events can be processed again from *Admin > System health*. Customers are identified by business-scoped user id first, because WhatsApp users with a username may have no visible phone number.

**Money** (`wallet.ts`, `billing.ts`). `balance` minus `held` is spendable. Send holds, delivery charges, failure releases; Meta's `pricing.type` decides if a message was free. Every movement has a unique `idemKey`. `Billing.fulfil()` is the only place a payment becomes value.

**Credit line** (`whatsapp/credit.ts`). `creditProblem()` is checked when a message is queued and again before it is sent. A wallet company needs `creditStatus = SHARED`; a direct company must not have our line. Revocation goes through `REVOKE_PENDING`, which a job retries until Meta confirms.

**Campaigns** (`campaigns.ts`). Recipients are frozen at launch and released in batches of 200, so pause and cancel act quickly. Meta's daily limit is counted per business portfolio; when reached, sending waits and continues by itself.

**Chatbots** (`flows.ts`). A graph run step by step, one at a time per conversation. An agent's reply stops the bot.

**Company-supplied URLs** (`core/net.ts`). Checked at connection time so they cannot reach private addresses.

## Not included

Creating Facebook ads (ad conversations *are* tracked), WhatsApp calling, WhatsApp Flows forms, product catalogs, automatic card renewal, reseller/white-label accounts, and S3 storage (`Storage` in `core/services.ts` is the one class to replace; needed before running the API on several servers).
