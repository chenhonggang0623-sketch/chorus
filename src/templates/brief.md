# <task-id>

## goal
One paragraph. What must be true when this task is done.

## non-goals
What this task must not change. Keeps the session from wandering.

## allowed paths
- path/to/module/**
- path/to/module/test/**

Whitelist only. Any file outside this list is a defect, not a bonus.
result.md is the deliverable artifact, written at the worktree root; it never
needs to appear here.

## acceptance
Executable, judgeable criteria. "GET /users?page=2 returns 10 items" beats "pagination works".

## test command
mvn -pl <module> test
(or npm test / cargo test / uv run pytest ...)

## base
dev-ai

## deliverables
result.md with: change summary, tests run and their output, open questions.

## escalate when
Stop and ask a human when: an API contract must change, a migration is needed,
two tasks touch the same file, or the acceptance criteria are ambiguous.
