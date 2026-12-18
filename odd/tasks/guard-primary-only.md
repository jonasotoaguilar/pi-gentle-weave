# Guard only for the primary checkout in primary sessions

Feature: `guard-primary-only`. Branch `feat/guard-primary-only`, base `main`.

## Specs

- **S1** — The write guard protects only the primary checkout itself from a primary session whose primary checkout has the principal branch checked out; writes inside any workspace/worktree (ODD worktree, `.pi-worktrees/...`) are allowed even while the primary checkout is on `main`. The guard keeps blocking the primary checkout path when it is on the principal branch, and still allows every branch outside the principal one as before. User: "hay un claro defecto del protector que nose como moierda se te paso, que nos bloqeua que haga comandos en otro cd, en este caso en el worktree." and "si te dije claramente que es para protejer checjout principal y bloqueas el trabajo en los worktrees" and "y solo si ese estaba en main".
- **S2** — Every guard is for the primary session only, never for delegated child sessions (`GENTLE_PI_AGENTS_CHILD` / `oddChildSession()`); a child session is not blocked by the primary-checkout guard. User: "Ademas todos estos guards recuerda que son solo para sesion principal, no para subagente que eran la de variables child o algo asi de gentle shell".
- **S3** — Guard refusal messages are concise and precise for an LLM (short block line + reason + remedy), following `docs/llm-messages.md`, replacing the verbose paragraphs. User: "igual el mensaje es algo larog no crees, no quedamos en hacerlos precisos? para llm, que paso con lo investigado?".
- **S4** — Existing guard contracts stay: gitignored targets of the primary checkout stay exempt, writes outside the repository's checkouts stay allowed, symlinks and relative paths are canonicalized before deciding, and unreadable targets keep failing closed.

## Tasks

| ID | Task | Specs | Route | Commit |
| --- | --- | --- | --- | --- |
| T1 | Guard scope fix (`lib/guard.ts`: primary binding protects only the primary checkout for path and bash writes) + concise refusal messages + tests | S1, S3, S4 | worker | `0fd455c` |
| T2 | Child-session skip in the extension tool_call guard path + tests | S2 | inline | `4229dcc` |
| T3 | Docs (`docs/llm-messages.md`, `docs/design.md`, `docs/architecture.md`) + verification | S1-S4 | inline | docs commit of this PR |

## Log

- **L1** (user): "hay un claro defecto del protector que nose como moierda se te paso, que nos bloqeua que haga comandos en otro cd, en este caso en el worktree. Ademas todos estos guards recuerda que son solo para sesion principal, no para subagente que eran la de variables child o algo asi de gentle shell\nya te dije claramente que es para protejer checjout principal y bloqueas el trabajo en los worktrees\ny solo si ese estaba en main\nigual el mensaje es algo larog no crees, no quedamos en hacerlos precisos? para llm, que paso con lo investigado?"
- **L2** (root cause): `evaluateWriteGuard`/`evaluateBashWriteGuard` used the whole `protectedPaths` list (primary checkout plus every registered workspace) as the block scope for `binding.kind === "primary"`, so an ODD/managed worktree under `.pi-worktrees` was refused while primary was on `main`; the guard also ran for delegated child sessions. Fix: for primary bindings the protected root is only `binding.primaryPath`; the extension skips routing/guard/interception when `isChildSession()`.
- **L3** (evidence): T1 `0fd455c`: guard suites 39/39 incl. new worktree-write regressions and ≤160-char `Blocked: …` messages. T2 `4229dcc`: child session `GENTLE_PI_AGENTS_CHILD=1` skips guards; `tests/pi/guard-ignored.test.ts` 8/8. T3 docs updated. Full suite 141 files / 1463 tests pass; `npm run typecheck` and `npm run lint` clean.
