#!/usr/bin/env bash
# End-to-end rehearsal: one real task through new -> audit -> merge.
# Run it from a normal terminal (not from inside an agent session).
set -euo pipefail

CLI="${CLI:-$(cd "$(dirname "$0")/.." && pwd)/src/cli.ts}"
REPO="${REPO:-/tmp/chorus-e2e}"

rm -rf "$REPO"
mkdir -p "$REPO"
cd "$REPO"
git init -q -b dev-ai
git config user.email t@t.local
git config user.name tester
printf 'base\n' > a.txt
git add .
git commit -qm init

node "$CLI" init
mkdir -p .chorus/tasks/t1
cat > .chorus/tasks/t1/brief.md <<'BRIEF'
## goal
Append the line "feature" to a.txt.

## non-goals
Do not touch any other file.

## allowed paths
- a.txt

## acceptance
a.txt contains the word feature.

## test command
grep -q feature a.txt

## base
dev-ai

## deliverables
result.md with a short summary and the test output.

## escalate when
Anything outside a.txt must change.
BRIEF

# new confirms the brief, runs the session in the foreground and runs the tests.
node "$CLI" new t1 --confirm
echo 'waiting for the session to finish...'
for _ in $(seq 1 300); do
  grep -q '"type":"result"' .chorus/tasks/t1/session.log 2>/dev/null && break
  sleep 3
done

if ! node -e "const fs=require('fs');const ls=fs.readFileSync('.chorus/tasks/t1/session.log','utf8').trim().split('\n');for(let i=ls.length-1;i>=0;i--){try{const j=JSON.parse(ls[i]);if(j.type==='result'){process.exit(j.is_error?1:0)}}catch(e){}}process.exit(0)"; then
  echo 'session failed:'
  tail -1 .chorus/tasks/t1/session.log | cut -c1-300
  exit 1
fi

node "$CLI" status
node "$CLI" audit t1 || true
node "$CLI" status
node "$CLI" merge t1 || true
node "$CLI" status --report
