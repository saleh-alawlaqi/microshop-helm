#!/usr/bin/env bash
# Each service ships its own copy of shared/lib so it can be built and deployed independently.
# Edit files in shared/lib, then run this script to copy them into every service.
set -euo pipefail
cd "$(dirname "$0")/.."
for s in services/*/; do
  mkdir -p "$s/src/lib"
  if [ "$(basename "$s")" = gateway ]; then
    cp shared/lib/log.js shared/lib/redis.js "$s/src/lib/"   # gateway has no DB
  else
    cp shared/lib/*.js "$s/src/lib/"
  fi
done
echo "shared/lib synced into: $(ls -d services/*/ | xargs -n1 basename | tr '\n' ' ')"
