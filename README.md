# Netvork Business

WhatsApp marketing and customer messaging for many companies, built on Meta's official WhatsApp Business Platform (Cloud API). You run the platform and sell subscriptions; each company gets its own numbers, contacts, team and data.

## Start on this PC

Double-click `start-dev.bat`. The first run sets everything up.

Needs Node 22+, Redis 6.2+ on port 6379 (Memurai works) and PostgreSQL installed. It uses its own private database in `.data/pg` on port 5544 and does not touch your other databases.

| | Address | Sign in |
|---|---|---|
| Dashboard | http://localhost:5200 | `owner@demo.local`, `manager@demo.local`, `agent@demo.local` (password: `DEMO_PASSWORD` in `apps/api/src/seed.ts`) |
| Admin panel | http://localhost:5200/admin | `admin@netvork.local` (password: `SEED_ADMIN_PASSWORD` in `.env`) |

The demo company uses a **sandbox number**. Nothing reaches WhatsApp: deliveries and replies are simulated through the same code that handles real webhooks. Open *WhatsApp numbers > Send a test message in* to play the customer. Recipients ending in `0000` always fail.

## Roles

- **Super admin / sub-admin**: your staff. Sub-admins get only the permissions you tick.
- **Owner, Admin, Manager, Agent, custom roles**: people inside each company.

## Commands

| | |
|---|---|
| `npm test` | API tests against a throwaway database and a mock of Meta |
| `npm run test:ui` | Opens every page in Edge or Chrome, desktop and phone |
| `npm run typecheck` | Types |
| `npm run build` | Production build |

## More

- [Go live](docs/GO-LIVE.md): Meta setup, payments, server
- [How it works](docs/ARCHITECTURE.md): design decisions worth knowing before changing code
