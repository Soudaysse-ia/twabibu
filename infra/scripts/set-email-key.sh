#!/usr/bin/env bash
# Enters (or replaces) the Brevo e-mail key on the server, without it ever appearing on screen, in the shell history
# or anywhere but /srv/twabibu/.env (chmod 600). For a server installed with EMAIL_LATER=1, or after a key rotation.
#   bash /srv/twabibu/scripts/set-email-key.sh                 # asks for the key
#   bash /srv/twabibu/scripts/set-email-key.sh 'Twabibu <rendez-vous@exemple.km>'   # also changes the sender
set -euo pipefail
cd "$(dirname "$0")/.."
[ "$(id -u)" = 0 ] || [ "$(id -un)" = deploy ] || { echo "run as root or deploy" >&2; exit 1; }
[ -f .env ] || { echo "no .env here: install first" >&2; exit 1; }

set_env() {
  KEY="$1" VALUE="$2" awk 'BEGIN { k = ENVIRON["KEY"]; v = ENVIRON["VALUE"]; done = 0 }
    index($0, k "=") == 1 { print k "=" v; done = 1; next } { print } END { if (!done) print k "=" v }' .env > .env.tmp
  cat .env.tmp > .env && rm -f .env.tmp
}

printf 'Clé API Brevo (commence par xkeysib-, rien ne s’affiche pendant la saisie) : '
IFS= read -rs key
echo
key="$(printf '%s' "$key" | tr -d '[:space:]')"
[[ "$key" =~ ^[A-Za-z0-9_-]{20,}$ ]] || { echo "Cette clé ne ressemble pas à une clé Brevo : rien n’a changé." >&2; exit 1; }
set_env EMAIL_PROVIDER brevo
set_env EMAIL_API_KEY "$key"
if [ -n "${1:-}" ]; then
  [[ "$1" != *$'\n'* && "$1" != *'"'* && "$1" == *@*.* ]] || { echo "Expéditeur invalide : $1" >&2; exit 1; }
  set_env EMAIL_FROM "$1"
fi
chmod 600 .env
echo "Redémarrage de l’API…"
if [ "$(id -u)" = 0 ]; then runuser -u deploy -- docker compose up -d --wait api; else docker compose up -d --wait api; fi
echo "C’est fait. Ouvrez le back-office et demandez un code de connexion : il doit arriver par e-mail."
