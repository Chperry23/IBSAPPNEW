#!/bin/bash
# API regression suite for server-tablet.js (tests/api/e2e.js + e2e-extra.js).
#
# Copies this repo to a THROW-AWAY directory, starts the server there on a FRESH
# SQLite DB, runs the suite and stops the server. It never touches ./data of the
# repo or any installed tablet.
#
#   npm run test:api                      # or: bash tests/api/run.sh
#   EXTRA="--patch-schema" npm run test:api   # also add the columns older builds lacked
#   EXTRA="--no-pdf" ...                  # skip the Chromium PDF checks
# Env: APP (copy dir, default $TMPDIR/cabinet-pm-api-test/app), PORT (4310),
#      CHROME / PUPPETEER_EXECUTABLE_PATH (Chromium binary for PDFs),
#      CSV (DeltaV physical-network export to import; default: tests/api/fixtures/deltav-sample.csv,
#      data/sample-deltav-physical-network.csv works too).
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
APP=${APP:-${TMPDIR:-/tmp}/cabinet-pm-api-test/app}
PORT=${PORT:-4310}
EXTRA=${EXTRA:-}
CHROME=${CHROME:-${PUPPETEER_EXECUTABLE_PATH:-}}

mkdir -p "$APP"
APP="$(cd "$APP" && pwd)"
case "$APP/" in
  "$REPO/"*) echo "refusing: APP ($APP) is inside the repo" >&2; exit 2 ;;
esac
[ -f "$APP/../.cabinet-pm-api-test" ] || [ -z "$(ls -A "$APP" 2>/dev/null)" ] || [ -f "$APP/.cabinet-pm-api-test" ] || {
  echo "refusing: $APP is not empty and was not created by this script" >&2; exit 2; }
touch "$APP/.cabinet-pm-api-test"

# fresh copy of the code (node_modules kept between runs)
(cd "$REPO" && tar --exclude=./node_modules --exclude=./frontend-react/node_modules --exclude=./.git \
  --exclude=./dist --exclude='./data/*.db' --exclude='./data/*.db-*' --exclude='./data/backups' -cf - .) | tar -xf - -C "$APP"
cd "$APP" || exit 2
if [ ! -d node_modules ] || ! cmp -s package.json node_modules/.api-test-package.json; then
  PUPPETEER_SKIP_DOWNLOAD=1 npm install --no-audit --no-fund >/dev/null 2>&1 || { echo "npm install failed" >&2; exit 2; }
  cp package.json node_modules/.api-test-package.json
fi
mkdir -p data
rm -f data/cabinet_pm_tablet.db data/cabinet_pm_tablet.db-*
# production serves frontend-react/dist through the SPA catch-all; keep routing identical
[ -f frontend-react/dist/index.html ] || { mkdir -p frontend-react/dist; echo '<!doctype html><title>SPA</title>' > frontend-react/dist/index.html; }

OUT="$(dirname "$APP")/e2e-out"
mkdir -p "$OUT"
PORT=$PORT MONGODB_URI=mongodb://127.0.0.1:1/none PUPPETEER_EXECUTABLE_PATH=$CHROME node server-tablet.js > "$OUT/server.log" 2>&1 &
SRV=$!
trap 'kill $SRV 2>/dev/null; wait $SRV 2>/dev/null' EXIT
for i in $(seq 1 80); do curl -s "localhost:$PORT/api/auth/check" >/dev/null && break; sleep 0.25; done

BASE=http://localhost:$PORT DB="$APP/data/cabinet_pm_tablet.db" NODE_PATH="$APP/node_modules" \
  SERVER_PID=$SRV OUTDIR="$OUT" CSV="${CSV:-$HERE/fixtures/deltav-sample.csv}" \
  node "$HERE/e2e.js" $EXTRA --json "$OUT/last-run.json"
RC=$?
echo "server log: $OUT/server.log   results: $OUT/last-run.json"
exit $RC
