#!/bin/bash
# add-sms-user.sh — add a phone number to the SMS gateway allowlist.
#
# Usage: ./add-sms-user.sh +13105551234
#
# Reads ALLOWLIST_PATH from /root/.sms-gateway.env if present, else defaults
# to /root/.sms-allowlist.json. Creates the file as a JSON array if missing.

set -euo pipefail

NUM="${1:-}"
if [[ -z "$NUM" ]]; then
  echo "Usage: $0 +1XXXXXXXXXX" >&2
  exit 1
fi

# Normalize: keep leading + and digits only.
NUM="$(printf '%s' "$NUM" | tr -cd '0-9+')"
if [[ "$NUM" != +* ]]; then
  NUM="+$NUM"
fi

ENV_FILE="/root/.sms-gateway.env"
ALLOWLIST="/root/.sms-allowlist.json"
if [[ -f "$ENV_FILE" ]]; then
  # shellcheck disable=SC1090
  ALLOWLIST="$(grep -E '^ALLOWLIST_PATH=' "$ENV_FILE" | tail -n1 | cut -d= -f2- || true)"
  ALLOWLIST="${ALLOWLIST:-/root/.sms-allowlist.json}"
fi

if [[ ! -f "$ALLOWLIST" ]]; then
  echo "[]" > "$ALLOWLIST"
fi

node - "$ALLOWLIST" "$NUM" <<'NODE'
const fs = require('fs');
const [file, num] = process.argv.slice(2);
let list = [];
try { list = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { list = []; }
if (!Array.isArray(list)) list = [];
if (list.includes(num)) {
  console.log(`${num} already on the allowlist.`);
} else {
  list.push(num);
  fs.writeFileSync(file, JSON.stringify(list, null, 2));
  console.log(`Added ${num}. Allowlist now has ${list.length} number(s).`);
}
NODE
