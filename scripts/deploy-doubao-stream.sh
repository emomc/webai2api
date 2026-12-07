#!/usr/bin/env bash
set -Eeuo pipefail

candidate=/opt/webai/src/backend/adapter/doubao_text.stream-check.mjs
target=/opt/webai/src/backend/adapter/doubao_text.js
node=/opt/webai-runtime/node/bin/node
test -f "$candidate"
"$node" --check "$candidate"

queue_idle() {
  python3 - <<'PY'
import json
from pathlib import Path
import sqlite3
import urllib.request

token = Path('/var/lib/webai-bridge/operator-token').read_text().strip()
request = urllib.request.Request(
    'http://127.0.0.1:3000/admin/queue',
    headers={'Authorization': 'Bearer ' + token},
)
with urllib.request.urlopen(request, timeout=10) as response:
    queue = json.load(response)
if any(type(queue.get(key)) is not int for key in ('processing', 'waiting', 'total')):
    raise SystemExit('AI queue status is invalid; release was not applied')
if any(queue[key] != 0 for key in ('processing', 'waiting', 'total')):
    raise SystemExit('AI queue is busy; release was not applied')
with sqlite3.connect(
    'file:/var/lib/chaoxing-backend/service.sqlite3?mode=ro', uri=True, timeout=10,
) as db:
    active = db.execute(
        "SELECT count(*) FROM answers WHERE state IN ('queued','running')",
    ).fetchone()[0]
if active:
    raise SystemExit('Backend AI work is pending; release was not applied')
print('Both AI queues are idle')
PY
}

queue_idle
backup=$(mktemp -d /var/backups/doubao-stream-20261019-XXXXXX)
chmod 0700 "$backup"
cp -p "$target" "$backup/doubao_text.js"
systemctl show chaoxing-backend xingguang-remote \
  --property=Id,MainPID,ActiveEnterTimestamp > "$backup/unchanged-services.txt"
restarted=0
rollback() {
  trap - ERR
  install -o webai -g webai -m 0644 "$backup/doubao_text.js" "$target.next"
  mv -f "$target.next" "$target"
  if test "$restarted" = 1; then
    systemctl restart webai-bridge
  fi
  echo "Release failed; previous adapter restored. Backup: $backup"
  exit 1
}
trap rollback ERR
queue_idle
install -o webai -g webai -m 0644 "$candidate" "$target.next"
mv -f "$target.next" "$target"
restarted=1
systemctl restart webai-bridge

python3 - <<'PY'
import json
from pathlib import Path
import time
import urllib.request

token = Path('/var/lib/webai-bridge/operator-token').read_text().strip()
deadline = time.monotonic() + 180
while time.monotonic() < deadline:
    try:
        request = urllib.request.Request(
            'http://127.0.0.1:3000/admin/browser-windows',
            headers={'Authorization': 'Bearer ' + token},
        )
        with urllib.request.urlopen(request, timeout=8) as response:
            windows = json.load(response)['windows']
        if len(windows) == 2 and all(window['available'] for window in windows):
            print('Both AI workers are ready')
            break
    except Exception:
        pass
    time.sleep(3)
else:
    raise SystemExit('AI worker readiness check failed')
PY
systemctl show chaoxing-backend xingguang-remote \
  --property=Id,MainPID,ActiveEnterTimestamp > "$backup/after-services.txt"
cmp "$backup/unchanged-services.txt" "$backup/after-services.txt"
systemctl is-active webai-bridge xingguang-remote chaoxing-backend
echo "Stream adapter deployed. Course jobs were not modified. Backup: $backup"
