#!/usr/bin/env bash
# Turns a fresh Ubuntu 24.04 server into the Twabibu PILOT (production mode, ADR-020), in one command, as root.
# Real practices and patients: real e-mails (Brevo), real sign-in codes, no demo data, nightly backups.
#   curl -fsSL https://raw.githubusercontent.com/Soudaysse-ia/twabibu/v0.1.0/infra/scripts/pilot-quickstart.sh -o pilot.sh
#   less pilot.sh        # read it first
#   PILOT_DOMAIN=twabibu.km BREVO_API_KEY=xkeysib-… EMAIL_FROM='Twabibu <rendez-vous@twabibu.km>' \
#   ADMIN_EMAIL=prenom.nom@exemple.km bash pilot.sh
# or paste the cloud-init snippet of docs/03-architecture/runbooks/pilote-en-ligne.md when creating the server.
# Running it again keeps .env (secrets, settings) and redeploys the version given.
#
# Required:
#   BREVO_API_KEY   Brevo transactional e-mail key (sign-in codes, confirmations, reminders)
#   EMAIL_FROM      sender, an address verified in Brevo, e.g. « Twabibu <rendez-vous@twabibu.km> »
#   ADMIN_EMAIL     first back-office account (all rights); sign-in with the e-mail code, then an authenticator app
# Optional:
#   PILOT_DOMAIN    site address (default: <ip-with-dashes>.sslip.io); the back-office is admin.<PILOT_DOMAIN>.
#                   With a real domain, its DNS records (domain and admin.domain → server IP) must exist: the
#                   HTTPS certificate is requested as soon as they point here.
#   ADMIN_IPS       addresses allowed on the back-office, space-separated (default: everyone; the e-mail code and
#                   the authenticator app still protect it). Restrict it as soon as the office has a fixed address.
#   SUPPORT_EMAIL   where contact-form messages go (default: ADMIN_EMAIL)
#   ALERT_WEBHOOK_URL / ALERT_EMAIL   server alerts (runbooks/mise-en-production-hetzner.md §9)
#   EMAIL_LATER=1   install without the Brevo key (server created by someone who must not see it): no e-mail is
#                   sent until the key is typed on the server with scripts/set-email-key.sh
#   TWABIBU_VERSION release to install, files and images alike (default: v0.1.0)
#   TWABIBU_DIR     install folder (default: /srv/twabibu)
#   SOURCE_DIR, REGISTRY, SKIP_SETUP=1   tests only (local files, local images, no system setup)
set -euo pipefail

VERSION="${TWABIBU_VERSION:-v0.1.0}"
RAW="https://raw.githubusercontent.com/Soudaysse-ia/twabibu/${VERSION}"
DIR="${TWABIBU_DIR:-/srv/twabibu}"
SCRIPTS=(backup.sh deploy.sh restore.sh rollback.sh server-setup.sh pilot-quickstart.sh watch.sh errors.sh set-email-key.sh)

log() { printf '\n== %s\n' "$*"; }
fail() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }
[ "$(id -u)" = 0 ] || fail "run as root"
[[ "$VERSION" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "TWABIBU_VERSION must look like v0.1.0 (got: $VERSION)"

fetch() {
  local from="$1" to="$2"
  if [ -n "${SOURCE_DIR:-}" ]; then cp "${SOURCE_DIR}/${from}" "$to"; else curl -fsSL --retry 3 "${RAW}/${from}" -o "$to"; fi
}

public_ipv4() {
  local ip
  ip="$(curl -fsS --max-time 2 http://169.254.169.254/hetzner/v1/metadata/public-ipv4 2>/dev/null || true)"
  if ! [[ "$ip" =~ ^[0-9]+(\.[0-9]+){3}$ ]]; then
    ip="$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for (i = 1; i < NF; i++) if ($i == "src") print $(i + 1)}')"
  fi
  [[ "$ip" =~ ^[0-9]+(\.[0-9]+){3}$ ]] || return 1
  [[ "$ip" =~ ^(10\.|127\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.) ]] && return 1
  echo "$ip"
}

set_env() {
  local key="$1" value="$2"
  if grep -qE "^${key}=" "$DIR/.env"; then
    KEY="$key" VALUE="$value" awk 'BEGIN { k = ENVIRON["KEY"]; v = ENVIRON["VALUE"] } index($0, k "=") == 1 { print k "=" v; next } { print }' "$DIR/.env" > "$DIR/.env.tmp"
    mv "$DIR/.env.tmp" "$DIR/.env"
  else
    printf '%s=%s\n' "$key" "$value" >> "$DIR/.env"
  fi
}
get_env() { grep -E "^$1=" "$DIR/.env" | head -1 | cut -d= -f2- || true; }

email_ok() { [[ "$1" =~ ^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$ ]]; }

# Checked before anything is installed: a half-configured production server is worse than none.
if [ ! -f "$DIR/.env" ] && [ "${EMAIL_LATER:-}" = 1 ]; then
  [ -z "${BREVO_API_KEY:-}" ] || fail "EMAIL_LATER=1 and BREVO_API_KEY together: choose one"
  EMAIL_FROM="${EMAIL_FROM:-Twabibu <rendez-vous@twabibu.km>}"
  sender="$(printf '%s' "$EMAIL_FROM" | sed -E 's/.*<([^>]+)>.*/\1/')"
  email_ok "$sender" || fail "EMAIL_FROM has no valid address: $EMAIL_FROM"
elif [ ! -f "$DIR/.env" ]; then
  [ -n "${BREVO_API_KEY:-}" ] || fail "BREVO_API_KEY is required (Brevo > SMTP & API > API keys), or EMAIL_LATER=1"
  [[ "${BREVO_API_KEY}" =~ ^[A-Za-z0-9_-]{20,}$ ]] || fail "BREVO_API_KEY does not look like a Brevo key"
  [ -n "${EMAIL_FROM:-}" ] || fail "EMAIL_FROM is required, e.g. 'Twabibu <rendez-vous@twabibu.km>' (an address verified in Brevo)"
  sender="$(printf '%s' "$EMAIL_FROM" | sed -E 's/.*<([^>]+)>.*/\1/')"
  email_ok "$sender" || fail "EMAIL_FROM has no valid address: $EMAIL_FROM"
  [[ "$EMAIL_FROM" != *$'\n'* && "$EMAIL_FROM" != *'"'* ]] || fail "EMAIL_FROM must be one line without quotes"
fi
[ -n "${ADMIN_EMAIL:-}" ] || fail "ADMIN_EMAIL is required (first back-office account)"
email_ok "$ADMIN_EMAIL" || fail "invalid ADMIN_EMAIL: $ADMIN_EMAIL"
[ -z "${SUPPORT_EMAIL:-}" ] || email_ok "$SUPPORT_EMAIL" || fail "invalid SUPPORT_EMAIL: $SUPPORT_EMAIL"
if [ -n "${ADMIN_IPS:-}" ]; then
  for cidr in $ADMIN_IPS; do
    [[ "$cidr" =~ ^[0-9a-fA-F:.]+/[0-9]{1,3}$ ]] || fail "ADMIN_IPS must list addresses like 41.223.10.20/32 (got: $cidr)"
  done
fi

if [ "${SKIP_SETUP:-}" != 1 ]; then
  log "System setup (packages, Docker, deploy user, firewall, scheduled backups and watch)"
  fetch infra/scripts/server-setup.sh /tmp/twabibu-server-setup.sh
  bash /tmp/twabibu-server-setup.sh
fi
id deploy > /dev/null 2>&1 || fail "no deploy user: run without SKIP_SETUP"
install -d -m 750 -o deploy -g deploy "$DIR" "$DIR/scripts" "$DIR/certs" "$DIR/backups"

log "Application files (${SOURCE_DIR:-GitHub ${VERSION}})"
fetch infra/docker/docker-compose.prod.yml "$DIR/docker-compose.yml"
fetch infra/caddy/Caddyfile "$DIR/Caddyfile"
for s in "${SCRIPTS[@]}"; do fetch "infra/scripts/$s" "$DIR/scripts/$s"; done
chmod 750 "$DIR"/scripts/*.sh

if [ -f "$DIR/.env" ]; then
  log "Keeping the existing .env (secrets, address and e-mail settings unchanged)"
  [ "$(get_env APP_ENV)" = production ] || fail "$DIR/.env is not a production configuration: this server holds something else"
else
  log "Configuration"
  if [ -n "${PILOT_DOMAIN:-}" ]; then
    domain="$PILOT_DOMAIN"
  else
    ip="$(public_ipv4)" || fail "no public IPv4 address found: set PILOT_DOMAIN to a name that points to this server"
    domain="${ip//./-}.sslip.io"
  fi
  [[ "$domain" =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$ ]] || fail "invalid domain: $domain"
  fetch infra/env/production.env.example "$DIR/.env"
  set_env APP_ENV production
  set_env APP_URL "https://${domain}"
  set_env ADMIN_URL "https://admin.${domain}"
  set_env SITE_DOMAIN "$domain"
  set_env ADMIN_DOMAIN "admin.${domain}"
  set_env ADMIN_ALLOWED_IPS "${ADMIN_IPS:-0.0.0.0/0 ::/0}"
  set_env TLS_MODE acme
  set_env TAG "$VERSION"
  [ -z "${REGISTRY:-}" ] || set_env REGISTRY "$REGISTRY"
  # Generated here, never sent anywhere. ENCRYPTION_KEY protects the medical notes: copy it to the password manager.
  for key in POSTGRES_PASSWORD SESSION_SECRET ENCRYPTION_KEY; do set_env "$key" "$(openssl rand -hex 32)"; done
  set_env EMAIL_PROVIDER brevo
  # Placeholder accepted at start-up but refused by Brevo: nothing is e-mailed until scripts/set-email-key.sh.
  set_env EMAIL_API_KEY "${BREVO_API_KEY:-pending-run-scripts-set-email-key}"
  set_env EMAIL_FROM "$EMAIL_FROM"
  set_env SUPPORT_EMAIL "${SUPPORT_EMAIL:-$ADMIN_EMAIL}"
  set_env SMS_PROVIDER fake
  set_env ALLOW_INDEXING false
  set_env ALERT_WEBHOOK_URL "${ALERT_WEBHOOK_URL:-}"
  set_env ALERT_EMAIL "${ALERT_EMAIL:-}"
fi
chown -R deploy:deploy "$DIR"
chmod 600 "$DIR/.env"

log "Deployment ${VERSION} (images, backup, migrations, reference data, start)"
runuser -u deploy -- "$DIR/scripts/deploy.sh" "$VERSION"

log "Back-office account ${ADMIN_EMAIL}"
(cd "$DIR" && runuser -u deploy -- docker compose run --rm --no-deps api node_modules/tsx/dist/cli.mjs prisma/create-admin.ts "$ADMIN_EMAIL" SUPERADMIN)

site="$(get_env APP_URL)"
admin="$(get_env ADMIN_URL)"
log "Waiting for the HTTPS certificate"
ready=0
for _ in $(seq 1 30); do
  if curl -fs --max-time 5 -o /dev/null "${site}/api/ready" 2> /dev/null; then ready=1; break; fi
  sleep 5
done
if [ -n "$(get_env ALERT_WEBHOOK_URL)$(get_env ALERT_EMAIL)" ]; then
  runuser -u deploy -- "$DIR/scripts/watch.sh" --test || true
fi

cat <<EOF

=================================================================
 Twabibu pilot $([ "$ready" = 1 ] && echo "is online" || echo "is started (HTTPS not answering yet: check the DNS records, then wait a few minutes)")
   Site:          ${site}
   Twabibu Pro:   ${site}/pro   (practices sign up here; you verify them in the back-office)
   Back-office:   ${admin}  (${ADMIN_EMAIL}: e-mail code, then scan the authenticator QR code)
 $([ "$(get_env EMAIL_API_KEY)" = pending-run-scripts-set-email-key ] && echo "E-MAILS NOT SENT YET: on the server run  bash ${DIR}/scripts/set-email-key.sh")
 Now, from your own computer:
   1. Save ${DIR}/.env in your password manager (ENCRYPTION_KEY above all):
        ssh root@<server> cat ${DIR}/.env
   2. In Brevo, authenticate the sender domain (SPF and DKIM records), or codes land in spam.
   3. Set up off-site backups (runbooks/mise-en-production-hetzner.md §8).
 Logs:            cd ${DIR} && docker compose logs -f api
 Update later:    TWABIBU_VERSION=v0.1.1 ADMIN_EMAIL=${ADMIN_EMAIL} bash ${DIR}/scripts/pilot-quickstart.sh
=================================================================
EOF
