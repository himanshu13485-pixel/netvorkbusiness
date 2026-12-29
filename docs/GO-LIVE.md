# Go live

## 1. How messages are paid

**You pay Meta, and companies pay you from a prepaid wallet.** This is the platform default. Meta calls this a **Solution Partner** and names you the "Bill To Party": you owe Meta for everything your customers send, whether or not they have paid you. The platform protects you:

- Your credit line is attached when a company connects with Facebook. Nothing can be sent until Meta confirms that your line, and not another payment method, pays for that account.
- Money is reserved before each template is sent, charged on delivery and returned on failure. An empty wallet stops sending.
- Replies are charged only when Meta charges you (each number has 1,000 free replies a month). A wallet can go slightly below zero through replies already on their way, then replies stop too.
- Countries without a price are refused, so you never pay for something you cannot charge.
- The credit line is revoked when a company disconnects, is closed, removes you at Meta, or switches to paying Meta itself. Failed revocations are retried every 10 minutes and shown in *Admin > System health*.
- **Suspending** a company stops sending from here, but keeps your credit line on its account. Revoke it on the company page if you do not trust them.

Do this before the first customer:

1. Apply to Meta to become a **Solution Partner** and get a **line of credit** in INR. A Tech Provider account alone is not enough. This is Meta's decision and can take time, so start here.
2. In Meta Business Suite create a **system user** with the *Admin* role on your business, and generate a token with `business_management`, `whatsapp_business_management` and `whatsapp_business_messaging`.
3. Fill in `META_SYSTEM_TOKEN`, `META_SYSTEM_USER_ID` and `META_CREDIT_LINE_ID` (Billing Hub > Credit lines). Until all three are set, companies cannot connect a number.
4. *Admin > Settings*: set **your markup**. It starts at 0%, which means you earn nothing on messages.
5. *Admin > Message prices*: load Meta's official INR rate card. The seeded India prices come from published summaries, not from Meta. Meta can change prices each quarter, and new cards take effect on 1 January 2027.

Meta adds tax to its own invoice to you. Ask your accountant how that and the GST you charge on top-ups fit together.

**Exception for one company.** On its admin page you can switch it to *pay Meta directly*. Use this to test with your own number before Meta approves you: only such companies can connect with an access token.

## 2. Meta app

1. At developers.facebook.com create a **Business** app, add **WhatsApp**, and complete Business Verification.
2. Apply as a Solution Partner (see above).
3. Request **advanced access** through App Review for `whatsapp_business_management` and `whatsapp_business_messaging`.
4. **Facebook Login for Business > Settings**: turn on Client OAuth, Web OAuth, Enforce HTTPS, Embedded Browser OAuth, Strict Mode and Login with the JavaScript SDK. Add your domain to *Allowed domains* and *Valid OAuth redirect URIs*.
5. **Facebook Login for Business > Configurations**: create one with the *WhatsApp Embedded Signup* variation and the Cloud API product. Copy its ID.
6. **WhatsApp > Configuration > Webhook**: callback `https://YOUR-DOMAIN/api/webhooks/whatsapp`, verify token = `META_VERIFY_TOKEN`. Subscribe to: `messages`, `message_template_status_update`, `message_template_quality_update`, `template_category_update`, `phone_number_quality_update`, `phone_number_name_update`, `account_update`, `business_capability_update`, `user_preferences`.
7. Fill in `META_APP_ID`, `META_APP_SECRET`, `META_CONFIG_ID`, `META_VERIFY_TOKEN`.

Before App Review finishes, test with your own number: switch your company to *pay Meta directly* on its admin page, then use *WhatsApp numbers > Enter details* with a system user token.

## 3. Payments, email, AI

- **Razorpay**: `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`. Webhook `https://YOUR-DOMAIN/api/webhooks/razorpay`, event `payment.captured`, secret in `RAZORPAY_WEBHOOK_SECRET`.
- **Stripe**: `STRIPE_SECRET_KEY`. Webhook `https://YOUR-DOMAIN/api/webhooks/stripe`, events `checkout.session.completed` and `checkout.session.async_payment_succeeded`, secret in `STRIPE_WEBHOOK_SECRET`.
- Plans are renewed by paying each period; reminders go out 7, 3 and 1 days before. Cards are not charged automatically.
- **Email**: `SMTP_*` and `MAIL_FROM`. Required in production.
- **AI assistant**: `ANTHROPIC_API_KEY`. `AI_MODEL` picks the Claude model; smaller ones cost less. The key is yours, so you pay for all companies' AI use.
- *Admin > Settings*: legal name, address, state, GSTIN. GST is only added once a GSTIN is set.

## 4. Server

A Linux server with Docker and a domain pointing at it.

1. Copy `.env.example` to `.env`. Set `DOMAIN`, `POSTGRES_PASSWORD` (letters and digits), `JWT_SECRET`, `ENCRYPTION_KEY`, `SEED_ADMIN_EMAIL`, `SEED_ADMIN_PASSWORD` and the keys above. Use new secrets, not the ones from your PC.
   - `openssl rand -hex 48` for `JWT_SECRET`, `openssl rand -base64 32` for `ENCRYPTION_KEY`
2. `docker compose -f docker-compose.prod.yml up -d --build`
3. Sign in at `https://DOMAIN/admin`, turn on two-step sign-in, check *System health*.

The API refuses to start in production with unsafe settings and says which. HTTPS certificates are automatic.

**Back up** the `db` and `uploads` volumes daily, and keep `ENCRYPTION_KEY` somewhere else: without it, every company has to reconnect WhatsApp.

## 5. Before the first paying customer

- [ ] One test company connected with Facebook shows *Your credit line: Attached* on its admin page
- [ ] A disconnect shows *Revoked*, and Meta Billing Hub agrees
- [ ] Real send, delivery, reply and media test with your own number
- [ ] One real Razorpay payment, then refund it in Razorpay
- [ ] Plan prices and limits set in *Admin > Plans* (the seeded ones are examples)
- [ ] Terms, privacy policy and a data deletion page on your website (Meta asks for them)
- [ ] A backup restored once, to prove it works
