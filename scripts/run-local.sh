#!/usr/bin/env bash
# Runs the whole stack WITHOUT Docker, using local postgres + redis binaries.
# Useful for development and for CI machines without Docker.
#   ./scripts/run-local.sh          # start everything (Ctrl+C stops it all)
# Env overrides: PG_PORT (default 5433), REDIS_PORT (default 6380), GATEWAY_PORT (default 8080)
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT=$(pwd)
RUN=${RUN_DIR:-$ROOT/.local-run}
PG_PORT=${PG_PORT:-5433}
REDIS_PORT=${REDIS_PORT:-6380}
GATEWAY_PORT=${GATEWAY_PORT:-8080}
mkdir -p "$RUN/logs"

PG_BIN=$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1 || true)
[ -n "$PG_BIN" ] || PG_BIN=$(dirname "$(command -v initdb)")

pids=()
cleanup() {
  echo "stopping..."
  for p in "${pids[@]:-}"; do kill "$p" 2>/dev/null || true; done
  "$PG_BIN/pg_ctl" -D "$RUN/pgdata" stop -m fast >/dev/null 2>&1 || true
  redis-cli -p "$REDIS_PORT" shutdown nosave >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM

# --- Postgres ---
if [ ! -d "$RUN/pgdata" ]; then
  "$PG_BIN/initdb" -D "$RUN/pgdata" -U app --auth=trust >/dev/null
fi
"$PG_BIN/pg_ctl" -D "$RUN/pgdata" -o "-p $PG_PORT -k $RUN -c listen_addresses=127.0.0.1" -l "$RUN/logs/postgres.log" start >/dev/null
for db in users_db products_db orders_db notifications_db; do
  psql -h 127.0.0.1 -p "$PG_PORT" -U app -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname='$db'" | grep -q 1 \
    || psql -h 127.0.0.1 -p "$PG_PORT" -U app -d postgres -qc "CREATE DATABASE $db"
done

# --- Redis ---
redis-server --port "$REDIS_PORT" --save "" --appendonly no --daemonize yes --logfile "$RUN/logs/redis.log"

# --- Services ---
export REDIS_URL="redis://127.0.0.1:$REDIS_PORT"
export JWT_SECRET=${JWT_SECRET:-local-dev-jwt-secret}
export INTERNAL_TOKEN=${INTERNAL_TOKEN:-local-dev-internal-token}
export ADMIN_EMAIL=${ADMIN_EMAIL:-admin@shop.local} ADMIN_PASSWORD=${ADMIN_PASSWORD:-admin123}
PG="postgres://app@127.0.0.1:$PG_PORT"

for d in services/*/ tests/; do [ -d "$d/node_modules" ] || (cd "$d" && npm install --silent --no-audit --no-fund); done

start() { # name port db
  local name=$1 port=$2 db=${3:-}
  (cd "services/$name" && PORT=$port DATABASE_URL="$PG/$db" exec node src/index.js) >"$RUN/logs/$name.log" 2>&1 &
  pids+=($!)
}
start user-service 3001 users_db
start product-service 3002 products_db
PRODUCT_SERVICE_URL=http://127.0.0.1:3002 start order-service 3003 orders_db
start notification-service 3004 notifications_db
USER_SERVICE_URL=http://127.0.0.1:3001 PRODUCT_SERVICE_URL=http://127.0.0.1:3002 \
ORDER_SERVICE_URL=http://127.0.0.1:3003 NOTIFICATION_SERVICE_URL=http://127.0.0.1:3004 \
FRONTEND_DIR="$ROOT/frontend" start gateway "$GATEWAY_PORT"

echo "waiting for services..."
for i in $(seq 1 60); do
  if curl -sf "http://127.0.0.1:$GATEWAY_PORT/api/health" >/dev/null; then
    echo "✅ all services healthy — open http://localhost:$GATEWAY_PORT  (logs in $RUN/logs)"
    break
  fi
  sleep 1
  [ "$i" = 60 ] && { echo "❌ services did not become healthy; see $RUN/logs"; exit 1; }
done

if [ "${1:-}" = "--test" ]; then
  (cd tests && GATEWAY_URL="http://127.0.0.1:$GATEWAY_PORT" REDIS_URL="$REDIS_URL" \
     DATABASE_BASE_URL="$PG" node --test --test-concurrency=1 e2e.test.js)
  exit $?
fi
wait
