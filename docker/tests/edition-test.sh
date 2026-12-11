#!/usr/bin/env bash
# The edition must reach the browser, and must be ABSENT when unset (hosted).
set -euo pipefail
cd "$(dirname "$0")/../.."
export COMPOSE_PROJECT_NAME=gpt-test
export GPT_PORT=18080

fail() { echo "FAIL: $1" >&2; exit 1; }
trap 'docker compose down -v >/dev/null 2>&1 || true' EXIT

docker compose down -v >/dev/null 2>&1 || true
GPT_EDITION=individual docker compose up -d --build >/dev/null 2>&1 \
  || fail "compose up failed"

for i in $(seq 1 60); do
  sleep 2
  [ "$(docker compose ps --format '{{.Health}}' web 2>/dev/null)" = "healthy" ] && break
done

cfg=$(curl -fsS "http://localhost:${GPT_PORT}/gpt/frontend/assets/js/config.js") \
  || fail "config.js is not served"

echo "$cfg" | grep -q "GPT_EDITION" \
  || fail "config.js carries no GPT_EDITION"
echo "$cfg" | grep -q "individual" \
  || fail "config.js does not report the individual edition"

# Verify idempotence: restart and check no duplication
docker compose restart web >/dev/null 2>&1 || fail "restart failed"
for i in $(seq 1 60); do
  sleep 2
  [ "$(docker compose ps --format '{{.Health}}' web 2>/dev/null)" = "healthy" ] && break
done

cfg=$(curl -fsS "http://localhost:${GPT_PORT}/gpt/frontend/assets/js/config.js") \
  || fail "config.js not served after restart"
# Match the block header, not any incidental "GPT_EDITION" text (the
# auto-login script below also references the constant by name).
count=$(echo "$cfg" | grep -cF "container-generated below this line" || true)
[ "$count" -eq 1 ] || fail "after restart, the edition block appears $count times (expected 1)"

# --- auto-login -------------------------------------------------------------
echo "$cfg" | grep -q "gpt-auto-login" \
  || fail "individual edition has no auto-login block"

# config.js is served to anyone who asks, other sites included: it must hold no
# credential. The session comes from /auth/local-session, for this machine only.
api="http://localhost:${GPT_PORT}/gpt/backend/api/v1"
echo "$cfg" | grep -qE "autoPass|password" && fail "config.js carries a password"
secret_pass=$(docker compose exec -T web sh -c '. /run/gpt/secrets.env && printf %s "$GPT_AUTO_PASSWORD"')
[ -n "$secret_pass" ] || fail "no GPT_AUTO_PASSWORD in secrets.env"
echo "$cfg" | grep -qF "$secret_pass" && fail "config.js carries the admin password"
echo "$cfg" | grep -q "auth/local-session" || fail "config.js does not use /auth/local-session"

code=$(curl -s -o /tmp/edition-login.json -w '%{http_code}' -X POST "$api/auth/local-session" \
  -H 'Content-Type: application/json' -H 'Sec-Fetch-Site: same-origin' -d '{}')
[ "$code" = "200" ] || fail "local-session refused a page on this machine (HTTP $code)"
grep -q access_token /tmp/edition-login.json || fail "local-session returned no token"
rm -f /tmp/edition-login.json

# DNS rebinding (a foreign Host), another site (Sec-Fetch-Site, Origin): no session.
for hdr in "Host: rebind.evil.example:${GPT_PORT}" "Sec-Fetch-Site: cross-site" "Origin: https://evil.example"; do
  code=$(curl -s -o /tmp/edition-login.json -w '%{http_code}' -X POST "$api/auth/local-session" \
    -H 'Content-Type: application/json' -H "$hdr" -d '{}')
  [ "$code" = "403" ] || fail "local-session answered HTTP $code to '$hdr' (expected 403)"
  grep -q access_token /tmp/edition-login.json && fail "local-session gave a token to '$hdr'"
done
rm -f /tmp/edition-login.json

# No other site may read the pages or the API, nor frame the app.
curl -sI "http://localhost:${GPT_PORT}/gpt/frontend/assets/js/config.js" -H 'Origin: https://evil.example' \
  | grep -qi '^access-control-allow-origin' && fail "config.js is readable by other sites (CORS)"
curl -s -o /dev/null -D - -X OPTIONS "$api/auth/login" -H 'Origin: https://evil.example' \
  -H 'Access-Control-Request-Method: POST' | grep -qi '^access-control-allow-origin' \
  && fail "the API answers other sites' preflight (CORS)"
curl -sI "http://localhost:${GPT_PORT}/gpt/frontend/index.html" | tr -d '\r' \
  | grep -qix "content-security-policy: frame-ancestors 'self'" \
  || fail "the individual edition may be framed by other sites"

# With automatic sign-in on there is no password sign-in at all, not even with the right
# password (it signs in when the port is published on the network: see below).
code=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$api/auth/login" -H 'Content-Type: application/json' \
  -d "{\"email\":\"admin@localhost\",\"password\":\"$secret_pass\"}")
[ "$code" = "404" ] || fail "password sign-in exists beside automatic sign-in (HTTP $code)"
docker compose logs web 2>/dev/null | grep -qF "$secret_pass" && fail "the admin password is printed to the log"

# And it must survive a restart, or secrets.env and the DB row diverge.
docker compose restart web >/dev/null 2>&1
for i in $(seq 1 60); do
  sleep 2
  [ "$(docker compose ps --format '{{.Health}}' web 2>/dev/null)" = "healthy" ] && break
done
cfg2=$(curl -fsS "http://localhost:${GPT_PORT}/gpt/frontend/assets/js/config.js")
pass2=$(docker compose exec -T web sh -c '. /run/gpt/secrets.env && printf %s "$GPT_AUTO_PASSWORD"')
[ "$secret_pass" = "$pass2" ] || fail "the admin password changed across a restart"

# Two restarts now: neither block may have accumulated a second copy.
count=$(echo "$cfg2" | grep -cF "container-generated below this line" || true)
[ "$count" -eq 1 ] || fail "after two restarts, the edition block appears $count times (expected 1)"
count=$(echo "$cfg2" | grep -cF "gpt-auto-login" || true)
[ "$count" -eq 1 ] || fail "after two restarts, the auto-login block appears $count times (expected 1)"

# --- provider keys at rest ----------------------------------------------------
# An install from before API_KEYS_SECRET: an admin key in the clear and a user key
# in the legacy format (under JWT_SECRET). After a restart both are stored in the
# v2 format, and the app still reads them (the admin screen shows the key itself).
q() { docker compose exec -T db mysql -ugpt -pgpt gpt_chatbot -N -B -e "$1" 2>/dev/null; }
jwt=$(docker compose exec -T web sh -c '. /run/gpt/secrets.env && printf %s "$JWT_SECRET"')
legacy=$(docker compose exec -T web php -r '$k = hash("sha256", $argv[1], true); $iv = random_bytes(16);
  echo base64_encode($iv . openssl_encrypt("sk-user-legacy-1", "AES-256-CBC", $k, OPENSSL_RAW_DATA, $iv));' "$jwt")
[ -n "$legacy" ] || fail "could not make a legacy-format key"
admin_id=$(q "SELECT id FROM users WHERE email='admin@localhost';")
q "UPDATE system_llm_settings SET api_key='sk-admin-clear-1' WHERE provider_key='claude';"
q "DELETE FROM user_api_keys WHERE user_id=$admin_id AND provider='openai';"
q "INSERT INTO user_api_keys (user_id, provider, api_key, created_at, updated_at) VALUES ($admin_id, 'openai', '$legacy', NOW(), NOW());"
docker compose restart web >/dev/null 2>&1
for i in $(seq 1 60); do
  sleep 2
  [ "$(docker compose ps --format '{{.Health}}' web 2>/dev/null)" = "healthy" ] && break
done
[ "$(q "SELECT LEFT(api_key,3) FROM system_llm_settings WHERE provider_key='claude';")" = "v2:" ] \
  || fail "the admin key is not stored encrypted after a restart"
[ "$(q "SELECT LEFT(api_key,3) FROM user_api_keys WHERE user_id=$admin_id AND provider='openai';")" = "v2:" ] \
  || fail "the legacy user key was not moved to the v2 format"
q "SELECT api_key FROM system_llm_settings" | grep -q "sk-admin-clear-1" && fail "a provider key is still in the clear"
tok=$(curl -s -X POST "$api/auth/local-session" -H 'Content-Type: application/json' -H 'Sec-Fetch-Site: same-origin' -d '{}' \
  | sed -n 's/.*"access_token":"\([^"]*\)".*/\1/p')
curl -s "$api/admin/llm-settings/claude" -H "Authorization: Bearer $tok" | grep -q '"api_key":"sk-admin-clear-1"' \
  || fail "the admin screen does not get the decrypted admin key back"
docker compose logs web 2>/dev/null | grep -qE "sk-admin-clear-1|sk-user-legacy-1" && fail "a provider key reached the log"
docker compose exec -T web sh -c '. /run/gpt/secrets.env && [ -n "$API_KEYS_SECRET" ]' \
  || fail "no API_KEYS_SECRET in secrets.env"
echo "PASS: provider keys are encrypted at rest and still read back"

# --- every call needs the session; there is no sign-in ------------------------
# The browser's session comes from local-session. Credential sign-in does not
# exist (404), and nothing else answers without the session, except the callers
# that bring their own token.
st() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
for route in auth/login auth/register auth/firebase webauthn/challenge setup/admin; do
  c=$(st -X POST "$api/$route" -H 'Content-Type: application/json' -d '{"email":"admin@localhost","password":"x"}')
  [ "$c" = "404" ] || fail "POST /$route answered HTTP $c (expected 404: no sign-in in this edition)"
done
[ "$(st "$api/setup/status")" = "404" ] || fail "setup/status still answers"
for action in login register sso_exchange; do
  c=$(st -X POST "$api/auth" -H 'Content-Type: application/json' -d "{\"action\":\"$action\",\"email\":\"admin@localhost\",\"password\":\"x\"}")
  [ "$c" = "404" ] || fail "legacy auth action $action answered HTTP $c (expected 404)"
done
[ "$(st "$api/models/catalog")" = "401" ] || fail "models/catalog answers without the session"
[ "$(st "$api/models/catalog" -H "Authorization: Bearer $tok")" = "200" ] || fail "models/catalog refuses the session"
[ "$(st -X POST "$api/auth" -H 'Content-Type: application/json' -d '{"action":"verify"}')" = "401" ] \
  || fail "the legacy auth route answers without the session"
[ "$(st "$api/mcp/app?server=http://mcps:8790/x&resource=ui://x")" = "401" ] || fail "mcp/app answers without a ticket"
[ "$(st -X POST "$api/mcp/app-ticket" -H 'Content-Type: application/json' -d '{"server":"http://x","resource":"ui://x"}')" = "401" ] \
  || fail "mcp/app-ticket answers without the session"
echo "PASS: no sign-in, and every call needs the session"

# --- upgrade path: a volume from before GPT_AUTO_PASSWORD existed -----------
# secrets.env on a volume created by an earlier version holds only
# JWT_SECRET and APP_KEY_SECRET. `set -u` used to turn the missing
# GPT_AUTO_PASSWORD into "unbound variable" -> exit 1 -> restart-loop, with
# `down -v` at the top of every other test meaning nothing else in this suite
# could ever see it. Strip the key back out of the running volume and reboot
# to reproduce that exact shape, then require the container to reach healthy.
web_cid=$(docker compose ps -q web)
[ -n "$web_cid" ] || fail "web container not found for the upgrade-path check"
docker compose exec -T web sh -c \
  "grep -v '^GPT_AUTO_PASSWORD=' /run/gpt/secrets.env > /run/gpt/secrets.env.old && mv /run/gpt/secrets.env.old /run/gpt/secrets.env" \
  || fail "could not roll back secrets.env to its pre-upgrade shape"
docker compose exec -T web grep -q '^GPT_AUTO_PASSWORD=' /run/gpt/secrets.env \
  && fail "secrets.env still has GPT_AUTO_PASSWORD after stripping it"

docker compose restart web >/dev/null 2>&1 || fail "restart failed (upgrade-path check)"
healthy=0
for i in $(seq 1 60); do
  sleep 2
  [ "$(docker compose ps --format '{{.Health}}' web 2>/dev/null)" = "healthy" ] && { healthy=1; break; }
done
# A crash-looping container ("unbound variable" -> exit 1 -> restart:
# unless-stopped) never reports a Health value at all -- it just keeps
# restarting -- so failing to reach "healthy" within the loop above is
# exactly the regression this test exists to catch.
[ "$healthy" -eq 1 ] || fail "web did not reach healthy after an upgrade-shaped secrets.env (state: $(docker compose ps --format '{{.State}}' web 2>/dev/null))"
docker compose exec -T web grep -q '^GPT_AUTO_PASSWORD=' /run/gpt/secrets.env \
  || fail "GPT_AUTO_PASSWORD was not backfilled into secrets.env"

echo "PASS: an upgrade-shaped secrets.env (no GPT_AUTO_PASSWORD) still boots healthy"

# --- registration is unavailable off-hosted ---------------------------------
login_html=$(curl -fsS "http://localhost:${GPT_PORT}/gpt/frontend/login.html")
echo "$login_html" | grep -q "gpt-edition-hide-register" \
  || fail "login.html has no edition-aware register suppression"

reg_html=$(curl -fsS "http://localhost:${GPT_PORT}/gpt/frontend/register.html")
echo "$reg_html" | grep -q "gpt-edition-guard" \
  || fail "register.html has no edition guard"

echo "PASS: the edition reaches the browser"

# --- published beyond localhost: automatic sign-in is off -------------------
# Headers are the only thing local-session can check, and a client that is not
# a browser forges them: on a network-facing port nobody gets a free session.
GPT_EDITION=individual GPT_BIND=0.0.0.0 docker compose up -d web >/dev/null 2>&1 \
  || fail "compose up with GPT_BIND=0.0.0.0 failed"
for i in $(seq 1 60); do
  sleep 2
  [ "$(docker compose ps --format '{{.Health}}' web 2>/dev/null)" = "healthy" ] && break
done
cfg3=$(curl -fsS "http://localhost:${GPT_PORT}/gpt/frontend/assets/js/config.js")
echo "$cfg3" | grep -q "gpt-auto-login" && fail "GPT_BIND=0.0.0.0 still writes the auto-login block"
code=$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://localhost:${GPT_PORT}/gpt/backend/api/v1/auth/local-session" \
  -H 'Content-Type: application/json' -H 'Sec-Fetch-Site: same-origin' -d '{}')
[ "$code" = "404" ] || fail "GPT_BIND=0.0.0.0: local-session answered HTTP $code (expected 404)"
# ...and the password is then the way in: login must exist (a wrong password is refused, not unknown)
code=$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://localhost:${GPT_PORT}/gpt/backend/api/v1/auth/login" \
  -H 'Content-Type: application/json' -d '{"email":"admin@localhost","password":"wrong"}')
[ "$code" = "401" ] || fail "GPT_BIND=0.0.0.0: login answered HTTP $code (expected 401 for a wrong password)"
# The admin's password is the one secrets.env held when the admin was created ($secret_pass): the
# upgrade test above stripped GPT_AUTO_PASSWORD and the entrypoint backfilled a fresh one, which no
# account has (a volume from before GPT_AUTO_PASSWORD keeps the password printed at its creation).
code=$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://localhost:${GPT_PORT}/gpt/backend/api/v1/auth/login" \
  -H 'Content-Type: application/json' -d "{\"email\":\"admin@localhost\",\"password\":\"$secret_pass\"}")
[ "$code" = "200" ] || fail "GPT_BIND=0.0.0.0: the password in secrets.env does not sign in (HTTP $code)"
GPT_EDITION=individual docker compose up -d web >/dev/null 2>&1   # back to localhost
echo "PASS: automatic sign-in is off on a network-facing port"

# --- hosted: GPT_EDITION unset must take NO new code path -------------------
# Every frontend branch in this feature tests for GPT_EDITION being present,
# so production (which never sets it) must serve a config.js byte-identical
# to the example -- not merely "look right". A stray "individual" default
# picked up from a leftover .env, or an edition block that renders even when
# the variable is blank, both need to fail here.
docker compose down -v >/dev/null 2>&1 || true
GPT_EDITION= docker compose up -d --build >/dev/null 2>&1 \
  || fail "compose up failed (hosted)"

for i in $(seq 1 60); do
  sleep 2
  [ "$(docker compose ps --format '{{.Health}}' web 2>/dev/null)" = "healthy" ] && break
done

hosted_cfg=/tmp/edition-hosted-config.js
curl -fsS "http://localhost:${GPT_PORT}/gpt/frontend/assets/js/config.js" -o "$hosted_cfg" \
  || fail "config.js is not served (hosted)"

cmp -s "$hosted_cfg" frontend/assets/js/config.example.js \
  || fail "hosted config.js differs from config.example.js -- the edition path leaked into production"
hapi="http://localhost:${GPT_PORT}/gpt/backend/api/v1"
[ "$(curl -s -o /dev/null -w '%{http_code}' "$hapi/models/catalog")" = "200" ] || fail "hosted: models/catalog needs a session"
code=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$hapi/auth/login" -H 'Content-Type: application/json' -d '{"email":"nobody@x","password":"wrong"}')
[ "$code" = "401" ] || fail "hosted: login answered HTTP $code (expected 401)"

sentinel_count=$(grep -cF "container-generated below this line" "$hosted_cfg" || true)
[ "$sentinel_count" -eq 0 ] \
  || fail "hosted config.js carries the container-generated sentinel ($sentinel_count occurrences)"

rm -f "$hosted_cfg"

echo "PASS: hosted (GPT_EDITION unset) config.js is byte-identical to config.example.js"
