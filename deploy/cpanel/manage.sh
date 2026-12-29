#!/usr/bin/env bash
# Netvork Business on a shared cPanel server. Run as root (WHM > Terminal).
#
#   manage.sh install    first install, or carry on after a failed one (safe to repeat)
#   manage.sh meta       enter the Meta app ID and app secret (hidden while you type)
#   manage.sh update     get the latest code and rebuild
#   manage.sh restart    restart after editing .env
#   manage.sh status     is it up, inside and through Apache
#   manage.sh logs       the last 100 log lines
#   manage.sh offline    take it off the domain and stop it (code and data are kept)
#
# Other sites live on this server. The rules this script keeps:
#   - the app only listens on 127.0.0.1; it never takes port 80 or 443
#   - Apache is not touched until the app answers on its own port
#   - the Apache lines are tested against the full live config BEFORE they are installed,
#     because installing them (ensure_vhost_includes) restarts Apache
#   - other sites are checked before and after, and the lines are removed again if one breaks
set -euo pipefail

SUB="${NB_SUB:-business}"
ROOT_DOMAIN="${NB_ROOT_DOMAIN:-netvork.app}"
DOMAIN="${SUB}.${ROOT_DOMAIN}"
APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
ENV_FILE="${APP_DIR}/.env"
CONF_NAME=netvork-business.conf
OTHER_SITES="netvork.app next.netvork.app grapme.com app.grapme.com bookmyvessel.com workk.work rupeequest.com training.grapout.com grapout.com new.99gaz.com backups.grapout.com"

say()  { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }
ok()   { printf '    \033[32m%s\033[0m\n' "$*"; }
note() { printf '    %s\n' "$*"; }
warn() { printf '    \033[33m%s\033[0m\n' "$*"; }
die()  { printf '\n\033[1;31mSTOPPED: %s\033[0m\n' "$*" >&2; exit 1; }

# -- Settings (.env) ----------------------------------------------------------
current() { # KEY -> its value, without quotes
  local line
  line="$(grep -m1 "^$1=" "$ENV_FILE" 2>/dev/null || true)"; line="${line#*=}"
  line="${line#\'}"; line="${line%\'}"
  printf '%s' "$line"
}
set_env() { # KEY VALUE
  local tmp
  case "$2" in *"'"*|*$'\n'*) die "$1 cannot contain a quote mark or a line break." ;; esac
  tmp="$(mktemp)"
  { grep -v "^$1=" "$ENV_FILE" || true; printf "%s='%s'\n" "$1" "$2"; } >"$tmp"
  cat "$tmp" >"$ENV_FILE"; rm -f "$tmp"
}
default_env() { if [ -z "$(current "$1")" ]; then set_env "$1" "$2"; fi; }
ask() { # KEY QUESTION PATTERN -> asks until the answer matches, unless already set
  local a
  [ -z "$(current "$1")" ] || return 0
  while true; do
    read -r -p "    $2: " a || die "No answer given."
    if [[ "$a" =~ $3 ]]; then set_env "$1" "$a"; return 0; fi
    warn "That does not look right. Try again."
  done
}

dc() { docker compose --project-directory "$APP_DIR" --env-file "$ENV_FILE" -f "$APP_DIR/deploy/cpanel/compose.yaml" "$@"; }

# -- Finding things -----------------------------------------------------------
owner_of() { awk -F': *' -v d="$1" 'tolower($1)==tolower(d){print $2; exit}' /etc/userdomains; }
vhost_ip() { # the address Apache serves this account on (private, this server is behind NAT)
  local ip
  ip="$(awk '$1=="ip:"{print $2; exit}' "/var/cpanel/userdata/${OWNER}/${DOMAIN}" 2>/dev/null || true)"
  printf '%s' "${ip:-127.0.0.1}"
}
through_apache() { # DOMAIN PATH -> HTTP status, asked from inside the server
  curl -sk -o /dev/null -m 20 -w '%{http_code}' --resolve "$1:443:$(vhost_ip)" "https://$1$2" 2>/dev/null || true
}
inc_files() { local m; for m in std ssl; do echo "/etc/apache2/conf.d/userdata/${m}/2_4/${OWNER}/${DOMAIN}/${CONF_NAME}"; done; }
includes() { /usr/local/cpanel/scripts/ensure_vhost_includes --user="$OWNER" >/dev/null 2>&1 || true; }

preflight() {
  [ "$(id -u)" = 0 ] || die "Run this as root (WHM > Terminal)."
  [ -f /etc/userdomains ] || die "This is not a cPanel server."
  OWNER="$(owner_of "$ROOT_DOMAIN")"
  [ -n "$OWNER" ] || die "No cPanel account here owns ${ROOT_DOMAIN}."
  command -v docker >/dev/null || die "Docker is not installed."
  docker compose version >/dev/null 2>&1 || die "The Docker Compose plugin is missing."
}

# -- Steps of the install -----------------------------------------------------
check_apache_modules() {
  local mods m missing=""
  mods="$(httpd -M 2>/dev/null || true)"
  for m in proxy_module proxy_http_module proxy_wstunnel_module headers_module rewrite_module; do
    grep -q "$m" <<<"$mods" || missing="$missing $m"
  done
  [ -z "$missing" ] || die "Apache is missing:${missing}. Nothing was changed. Add them in WHM > EasyApache 4 first."
  ok "Apache has everything it needs"
}

make_subdomain() {
  say "Address ${DOMAIN}"
  if [ -n "$(owner_of "$DOMAIN")" ]; then
    [ "$(owner_of "$DOMAIN")" = "$OWNER" ] || die "${DOMAIN} belongs to another cPanel account."
    ok "Already exists"
  else
    local out
    out="$(uapi --user="$OWNER" --output=json SubDomain addsubdomain domain="$SUB" rootdomain="$ROOT_DOMAIN" dir="public_html/${DOMAIN}" disallowdot=1 2>&1 || true)"
    grep -q '"status":1' <<<"$out" || die "cPanel did not create ${DOMAIN}: $(head -c 400 <<<"$out")"
    ok "Created, with its DNS record"
  fi
  [ -f "/var/cpanel/userdata/${OWNER}/${DOMAIN}" ] || die "cPanel has no web settings for ${DOMAIN}. Create it in cPanel > Domains, then run this again."
}

write_settings() {
  say "Settings"
  if [ ! -f "$ENV_FILE" ]; then ( umask 077; : >"$ENV_FILE" ); fi
  chmod 600 "$ENV_FILE"
  set_env DOMAIN "$DOMAIN"
  ask BUSINESS_NAME "Your business name (shown on the privacy page)" "^[A-Za-z0-9 .,&()-]{2,80}$"
  ask CONTACT_EMAIL "Public contact email (shown on the privacy page)" "^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$"
  ask SEED_ADMIN_EMAIL "Email you will sign in with as admin" "^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$"
  default_env SEED_ADMIN_PASSWORD "$(openssl rand -hex 10)"
  default_env POSTGRES_PASSWORD "$(openssl rand -hex 24)"
  default_env JWT_SECRET "$(openssl rand -hex 48)"
  default_env ENCRYPTION_KEY "$(openssl rand -base64 32)"
  default_env META_VERIFY_TOKEN "$(openssl rand -hex 16)"
  # The app will not start without a value. A random one means nobody can fake a
  # message from Meta before the real secret is entered with "manage.sh meta".
  default_env META_APP_SECRET "unset-$(openssl rand -hex 24)"
  if [ -z "$(current HTTP_PORT)" ]; then
    local p
    for p in $(seq 4180 4199); do
      if [ -z "$(ss -Hltn "sport = :${p}")" ]; then set_env HTTP_PORT "$p"; break; fi
    done
    [ -n "$(current HTTP_PORT)" ] || die "Ports 4180-4199 are all taken."
  fi
  ok "Saved in ${ENV_FILE} (readable by root only). The app uses 127.0.0.1:$(current HTTP_PORT)"
}

make_mailbox() {
  [ -z "$(current SMTP_PASS)" ] || return 0
  say "Email account no-reply@${DOMAIN}"
  local pass out host
  pass="$(openssl rand -hex 14)"; host="$(hostname -f)"
  out="$(uapi --user="$OWNER" --output=json Email add_pop email=no-reply domain="$DOMAIN" password="$pass" quota=250 2>&1 || true)"
  if ! grep -q '"status":1' <<<"$out"; then
    grep -qi 'already exists' <<<"$out" || die "cPanel did not create the email account: $(head -c 400 <<<"$out")"
    out="$(uapi --user="$OWNER" --output=json Email passwd_pop email=no-reply domain="$DOMAIN" password="$pass" 2>&1 || true)"
    grep -q '"status":1' <<<"$out" || die "no-reply@${DOMAIN} exists, but its password could not be set."
  fi
  set_env SMTP_HOST "$host"; set_env LOCAL_MAIL_HOST "$host"; set_env SMTP_PORT 465
  set_env SMTP_USER "no-reply@${DOMAIN}"; set_env SMTP_PASS "$pass"
  set_env MAIL_FROM "$(current BUSINESS_NAME | tr -d '(),') <no-reply@${DOMAIN}>"
  ok "Ready (used for invitations and password resets)"
  if ! timeout 8 openssl s_client -connect 127.0.0.1:465 -servername "$host" -verify_hostname "$host" -verify_return_error </dev/null >/dev/null 2>&1; then
    warn "The mail server's certificate for ${host} is not trusted, so emails may fail. The rest works."
  fi
}

wait_until_up() {
  local i code="" port; port="$(current HTTP_PORT)"
  for i in $(seq 1 90); do
    code="$(curl -s -o /dev/null -m 5 -w '%{http_code}' "http://127.0.0.1:${port}/api/health" || true)"
    [ "$code" != 200 ] || return 0
    sleep 2
  done
  return 1
}

build_and_start() {
  say "Building (several minutes the first time)"
  dc config -q || die "The Docker settings are not valid. Nothing was started."
  dc build
  local out
  out="$(dc run --rm --no-deps -T web caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile 2>&1)" \
    || { printf '%s\n' "$out" | tail -n 15; die "The web server settings are not valid. Nothing was started."; }
  say "Starting"
  dc up -d || { dc logs --tail 60; die "It did not start. ${DOMAIN} and the other sites are unchanged."; }
  wait_until_up || { dc logs --tail 60; die "It did not answer in time. ${DOMAIN} and the other sites are unchanged."; }
  # The health check must be the API's own answer, not the home page.
  curl -s -m 10 "http://127.0.0.1:$(current HTTP_PORT)/api/health" | grep -qi '<html' && die "API calls are getting the home page instead of the API."
  ok "The app answers on 127.0.0.1:$(current HTTP_PORT)"
}

own_use_defaults() { # once: closed sign-ups, and each company pays Meta itself
  [ -z "$(current OWN_USE_SET)" ] || return 0
  dc exec -T db psql -q -v ON_ERROR_STOP=1 -U netvork -d netvork_business >/dev/null <<'SQL' || die "Could not turn off public sign-ups, so it was not put online."
INSERT INTO "PlatformSetting" ("key", "value", "updatedAt")
VALUES ('platform', '{"signupsEnabled": false, "defaultMessageBilling": "DIRECT"}', now())
ON CONFLICT ("key") DO UPDATE
SET "value" = "PlatformSetting"."value" || EXCLUDED."value", "updatedAt" = now();
SQL
  set_env OWN_USE_SET yes
  ok "Public sign-ups are off, and companies pay Meta directly"
}

apache_lines() {
  local port re; port="$(current HTTP_PORT)"; re="${DOMAIN//./\\.}"
  cat <<EOF
# Netvork Business. Written by ${APP_DIR}/deploy/cpanel/manage.sh
ProxyRequests Off
ProxyPreserveHost On
RequestHeader set X-Forwarded-Proto "https"
RewriteEngine On
RewriteCond %{REQUEST_URI} !^/\.well-known/
RewriteCond %{HTTPS} !=on [OR]
RewriteCond %{HTTP_HOST} !^${re}(:[0-9]+)?\$ [NC]
RewriteRule ^/?(.*) https://${DOMAIN}/\$1 [R=301,L]
RewriteCond %{HTTP:Upgrade} websocket [NC]
RewriteRule ^/ws(.*) ws://127.0.0.1:${port}/ws\$1 [P,L]
# cPanel proves it owns the domain through /.well-known when it renews the certificate
ProxyPass /.well-known !
ProxyPass / http://127.0.0.1:${port}/ retry=0 timeout=300
ProxyPassReverse / http://127.0.0.1:${port}/
EOF
}

sites_snapshot() { local d; for d in $OTHER_SITES; do [ -z "$(owner_of "$d")" ] || echo "$d $(through_apache "$d" /)"; done; }

remove_lines() {
  local f
  while read -r f; do rm -f "$f"; done < <(inc_files)
  includes
}

connect_apache() {
  say "Connecting ${DOMAIN}"
  local new f before after d was now same=1 broken=""
  new="$(mktemp /root/netvork-business.XXXXXX)"; apache_lines >"$new"
  while read -r f; do cmp -s "$new" "$f" || same=0; done < <(inc_files)
  if [ "$same" = 1 ]; then rm -f "$new"; ok "Already connected"; return 0; fi

  apachectl configtest >/dev/null 2>&1 || { rm -f "$new"; die "Apache's current settings already have an error (run: apachectl configtest). Nothing was changed."; }
  # Test our lines together with the live settings, without installing them.
  if ! httpd -t -c "Include ${new}" >/dev/null 2>&1; then
    httpd -t -c "Include ${new}" || true
    rm -f "$new"; die "Apache would reject these lines, so they were not installed. Every site is as it was."
  fi
  ok "Apache accepts the new lines"

  before="$(sites_snapshot)"
  while read -r f; do mkdir -p "$(dirname "$f")"; install -m 644 "$new" "$f"; done < <(inc_files)
  rm -f "$new"
  includes   # restarts Apache
  sleep 4

  if ! apachectl configtest >/dev/null 2>&1 || [ -z "$(ss -Hltn 'sport = :443')" ]; then broken="Apache itself"; fi
  if [ -z "$broken" ]; then
    after="$(sites_snapshot)"
    while read -r d was; do
      [ -n "$d" ] || continue
      now="$(awk -v d="$d" '$1==d{print $2}' <<<"$after")"
      if [ "$was" != "$now" ]; then sleep 5; now="$(through_apache "$d" /)"; fi
      if [ "$was" != "$now" ]; then broken="$broken $d($was->$now)"; fi
    done <<<"$before"
  fi
  if [ -n "$broken" ]; then
    remove_lines
    /usr/local/cpanel/scripts/restartsrv_httpd >/dev/null 2>&1 || true
    die "Changed after connecting: ${broken}. The new lines were removed and Apache restarted. Check your sites now."
  fi
  ok "Connected. The other sites answer exactly as before:"
  awk 'NF{printf "      %-24s %s\n", $1, $2}' <<<"$before"
}

certificate() {
  say "HTTPS certificate"
  if echo | timeout 8 openssl s_client -connect "$(vhost_ip):443" -servername "$DOMAIN" 2>/dev/null | openssl x509 -noout -checkhost "$DOMAIN" 2>/dev/null | grep -q 'does match'; then
    ok "Valid for ${DOMAIN}"; return 0
  fi
  /usr/local/cpanel/bin/autossl_check --user="$OWNER" >/dev/null 2>&1 || true
  if echo | timeout 8 openssl s_client -connect "$(vhost_ip):443" -servername "$DOMAIN" 2>/dev/null | openssl x509 -noout -checkhost "$DOMAIN" 2>/dev/null | grep -q 'does match'; then
    ok "Issued for ${DOMAIN}"
  else
    warn "Not ready yet. cPanel usually issues it within a few hours. To try again: cPanel > SSL/TLS Status > Run AutoSSL."
  fi
}

# -- Commands -----------------------------------------------------------------
cmd_install() {
  say "Checking the server"
  check_apache_modules
  ok "$(docker --version)"
  ok "${ROOT_DOMAIN} belongs to the cPanel account ${OWNER}"
  make_subdomain
  write_settings
  make_mailbox
  build_and_start
  own_use_defaults
  connect_apache
  certificate
  cmd_status
  say "Installed"
  note "Admin page:  https://${DOMAIN}/admin   (sign in as $(current SEED_ADMIN_EMAIL))"
  note "Password:    run this, and do not share what it prints:"
  note "             grep SEED_ADMIN_PASSWORD ${ENV_FILE}"
  note "Also copy ENCRYPTION_KEY from that file into your password manager."
}

cmd_meta() {
  [ -f "$ENV_FILE" ] || die "Install it first."
  local id secret
  say "Meta app (developers.facebook.com > your app > App settings > Basic)"
  read -r -p "    App ID: " id
  [[ "$id" =~ ^[0-9]{8,20}$ ]] || die "The App ID is a long number."
  read -r -s -p "    App secret (hidden while you type): " secret; echo
  [[ "$secret" =~ ^[0-9a-f]{32}$ ]] || die "The app secret is 32 letters and digits."
  set_env META_APP_ID "$id"; set_env META_APP_SECRET "$secret"
  cmd_restart
  say "Now in Meta: WhatsApp > Configuration > Webhook"
  note "Callback URL:  https://${DOMAIN}/api/webhooks/whatsapp"
  note "Verify token:  $(current META_VERIFY_TOKEN)"
}

cmd_restart() {
  say "Restarting"
  dc up -d
  wait_until_up || { dc logs --tail 60; die "It is not answering."; }
  ok "Running"
}

cmd_update() {
  local before after user home
  user="$(stat -c %U "$APP_DIR")"; home="$(getent passwd "$user" | cut -d: -f6)"
  say "Getting the latest code"
  before="$(runuser -u "$user" -- env HOME="$home" git -C "$APP_DIR" rev-parse --short HEAD)"
  runuser -u "$user" -- env HOME="$home" git -C "$APP_DIR" pull --ff-only
  after="$(runuser -u "$user" -- env HOME="$home" git -C "$APP_DIR" rev-parse --short HEAD)"
  build_and_start
  ok "${before} -> ${after}"
}

cmd_status() {
  say "Status"
  dc ps --format '    {{.Service}}: {{.Status}}'
  note "App on this server:  $(curl -s -o /dev/null -m 10 -w '%{http_code}' "http://127.0.0.1:$(current HTTP_PORT)/api/health" || true)   (200 is right)"
  note "Through Apache:      $(through_apache "$DOMAIN" /api/health)   (200 is right)"
  note "Privacy page:        $(through_apache "$DOMAIN" /privacy)   (200 is right)"
}

cmd_offline() {
  local sure
  read -r -p "    Take ${DOMAIN} offline? Code and data are kept. Type yes: " sure
  [ "$sure" = yes ] || { note "Nothing changed."; return 0; }
  remove_lines
  dc stop
  ok "${DOMAIN} is offline. To bring it back: manage.sh install"
}

main() {
  local cmd="${1:-help}"
  case "$cmd" in help|-h|--help) sed -n '2,10p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; return 0 ;; esac
  preflight
  case "$cmd" in
    install) cmd_install ;;
    meta) cmd_meta ;;
    update) cmd_update ;;
    restart) cmd_restart ;;
    status) cmd_status ;;
    logs) dc logs --tail 100 ;;
    offline) cmd_offline ;;
    *) die "Unknown command: ${cmd}" ;;
  esac
}
# bash reads all of main before running it, so an update that changes this file is safe.
main "$@"; exit
