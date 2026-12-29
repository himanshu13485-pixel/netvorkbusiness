# Netvork Business on the shared cPanel server

For our own use at `business.netvork.app`. The app runs in Docker on `127.0.0.1` and the
server's Apache passes the domain to it. `docker-compose.prod.yml` is for a server of its own:
it takes ports 80 and 443, so **never run it on the shared server**.

All commands run as root in WHM > Terminal.

| Command | What it does |
|---|---|
| `bash deploy/cpanel/manage.sh install` | First install. Safe to repeat |
| `... meta` | Enter the Meta app ID and secret, and show the webhook details |
| `... update` | Get the latest code and rebuild |
| `... restart` | Restart after editing `.env` |
| `... status`, `... logs` | Check on it |
| `... offline` | Take it off the domain. Code and data are kept |

- Settings are in `.env` in the repo folder, readable by root only. Keep a copy of
  `ENCRYPTION_KEY` elsewhere: without it, WhatsApp has to be reconnected.
- Public sign-ups are turned off, and companies pay Meta directly, before it goes online.
- `/privacy` and `/data-deletion` come from `deploy/cpanel/pages`. Read them once and correct
  anything that does not match how you work.
- Data is in the Docker volumes `netvork-business_db`, `_redis` and `_uploads`. Check that the
  server backup includes them.
- If messages from customers never arrive, look for blocked requests to
  `/api/webhooks/whatsapp` in WHM > ModSecurity Tools.
