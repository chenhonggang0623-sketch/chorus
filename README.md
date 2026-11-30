# Chorus

**Run several Claude Code tasks in parallel on one repository — and only merge the ones that pass tests and a read-only audit.**

Three `claude` terminals in one repo usually end the same way: branches drift, nobody remembers to run the tests, and something broken gets merged at 1 a.m.

Chorus turns that into a queue. Every task gets its own `git worktree` and its own headless Claude Code session. When a session finishes, Chorus runs your test command itself. Green → a second, read-only Claude session audits the diff. `VERDICT: PASS` → `git merge --no-ff`, locally. Anything else lands in an Inbox for you.

You do three things: split the work, resolve conflicts, decide blockers.

> 中文说明见 [README.zh-CN.md](README.zh-CN.md).

**Needs:** Node 24+, git, a logged-in `claude` CLI. No server, no database service, no account — state is one SQLite file inside your repo. Chorus never pushes anything.

### Is this for you?

- You already run Claude Code daily and have 3+ independent changes queued.
- Your repo has a test command that finishes in under 30 minutes. **Without one, Chorus is useless — the gate is the product.**
- You're fine with a local-only tool that stops at "merged locally".

### Quick start (~10 minutes, most of it `npm install`)

```bash
git clone https://github.com/chenhonggang0623-sketch/chorus.git
cd chorus
npm install          # also builds the web console
./scripts/e2e.sh     # scratch repo: session → test → audit → merge
# expect: VERDICT: PASS / merged t1 into dev-ai
```

Then, in your own repo:

```bash
node /path/to/chorus/src/cli.ts init     # writes .chorus/, adds it to .gitignore
node /path/to/chorus/src/cli.ts serve    # http://127.0.0.1:8787
```

**Run chorus from a normal terminal, not from a tool inside Claude Code.** Started from another app's shell, the session reports `Not logged in`: on macOS the node child process cannot reach your keychain credentials.

## How it works

| Step | What happens |
| --- | --- |
| Dev | one worktree per task (`.chorus/worktrees/<id>/`) + one `claude -p`, output streamed to the console |
| Test gate | when the session exits, the server runs the brief's test command itself, output to `test.log` |
| Auto-repair | a red test starts a repair session, max 2 attempts, then `needs-human` |
| Audit | only after the newest test is `pass`: a read-only session writes `audit.md`, first line `VERDICT: PASS\|BLOCK` |
| Rework | `BLOCK` starts one rework session; a second `BLOCK` goes to `needs-human` |
| Merge | only if the test is `pass` **and** a `PASS` audit exists for the same HEAD; rejects empty branches, committed `result.md`, out-of-scope changes (including renames and deletions) |

```
queued → running → auditing → pass | blocked → merged
any state → needs-human
blocked → running (rework)
needs-human → running | auditing | merged (after a human looks)
```

## Writing a task

The boundary is yours to define. All three entry points (console requirement-splitting, the eight-field form, or your editor) produce the same file: `.chorus/tasks/<id>/brief.md`. The file is the only source of truth.

```bash
mkdir -p .chorus/tasks/user-pagination
cp /path/to/chorus/src/templates/brief.md .chorus/tasks/user-pagination/brief.md
$EDITOR .chorus/tasks/user-pagination/brief.md
chorus new user-pagination --confirm
```

Eight fields, all required: `goal`, `non-goals`, `allowed paths`, `acceptance`, `test command`, `base`, `deliverables`, `escalate when`. A draft stays a draft until a `confirmed` marker exists.

The test command must run as-is in that repo. If your baseline is already red, narrow it (for example `mvn test -Dtest=XxxTest`), otherwise the gate can never go green.

```bash
chorus status            # board; --report prints wall-clock and human touches
chorus audit <id>        # read-only audit, writes audit.md
chorus merge <id>        # local --no-ff after PASS
chorus resume <id>       # send a BLOCK back to the same session
```

**A session has exactly one owner.** With `chorus serve` running, `new / resume / audit` hand the work to the server over local HTTP and the CLI returns immediately. Without it, the CLI owns the session and waits in the foreground. Either way `session.pid` is written, so a restarted server can adopt a session that is still alive.

## Configuration

`.chorus/config.json`:

```json
{
  "permissionMode": "bypassPermissions",
  "model": "",
  "effort": "high",
  "auditEffort": "xhigh",
  "maxConcurrent": 3,
  "split": { "maxBriefs": 4 },
  "budget": { "perTaskUsd": null, "perRunUsd": null, "onExceed": "warn" }
}
```

- `model` is passed to `claude --model` verbatim; leave it empty to use your CLI default. The value depends on your own model routing.
- `permissionMode` defaults to `bypassPermissions`: a headless session has nobody to answer permission prompts. Deny rules still apply — `git push`, `git reset --hard`, `rm -rf` are blocked. Use `acceptEdits` for a more conservative mode.
- `maxConcurrent` is enforced across processes, and a human `resume` or manual `audit` keeps one extra slot so a new job cannot take your seat.
- Task-level settings (`model`, `effort`, `permissionMode`, timeouts, budget) are frozen into the task when it is created; changing the config later only affects new sessions. A changed policy invalidates the old audit and the merge gate requires them to match.

## Security contract

- Deny rules are guardrails, not a boundary. Common forms of `git push`, `git reset --hard` and `rm -rf` are blocked; prefix variants (`command git push`, `sh -c '…'`) are not. The real boundary is who can reach the port.
- The console has no login: anyone who can reach the port is equivalent to running commands in your repo. It binds `127.0.0.1` by default, validates `Host`/`Origin`, and rejects cross-site `text/plain` writes. Binding a non-loopback address requires an explicit `--allow-remote`.
- `allowed paths` is a whitelist checked before tests, before the audit and before the merge. Renames no longer hide a deleted old path; untracked files never enter a merge, and test artifacts do not block it.
- The audit result is bound to the commit it judged. If the branch moves while the audit runs, that audit is void and the task goes to a human.
- `bypassPermissions` does not defend against prompt injection. Use it only on trusted repos, on your own machine or in an isolated environment. From the Claude Code docs: "`bypassPermissions` offers no protection against prompt injection or unintended actions."
- `test.log` is written by the server, but a session in bypass mode could rewrite it. It guards against model hallucination, not deliberate cheating.
- Chorus never pushes. When to push to CI is your call.

## Known limitations

- Requires Node 24+ (it runs `.ts` directly and uses the built-in `node:sqlite`), which is still marked experimental.
- Audit and dev sessions use the same model by default, so they share the same blind spots. For anything important, read `audit.md` yourself.
- `chorus new` / `chorus resume` occupy the terminal in the foreground when no server is running. Start `chorus serve` to work in the background.
- Background sessions may ignore the bypass request (look for "Bypass permissions was requested at launch and ignored"). Add `"skipDangerousModePermissionPrompt": true` to `~/.claude/settings.json`, or switch to `acceptEdits`.
- It does not go as far as "merge means shipped": splitting, conflict resolution and pushing are still your job.

## Development

```bash
npm test            # node --test
npm run build:web   # console bundle into src/web/dist
npm run dev:web     # Vite on 5273, /api proxied to 8787
./scripts/e2e.sh    # full pipeline in a scratch repo
```

| Path | Responsibility |
| --- | --- |
| `src/core/` | task state, worktrees, session launch, audit, merge, config, budget, splitting, log streaming |
| `src/server/` | Hono app, SSE log streaming, pid file and entry point |
| `src/web/` | built console assets (served by `serve`) |
| `web/` | console source: React 19 + Vite + Tailwind 4 |
| `test/` | `node:test` unit tests |

Full walkthrough: [docs/tutorial.md](docs/tutorial.md) (Chinese).

## License

MIT — see [LICENSE](LICENSE).
