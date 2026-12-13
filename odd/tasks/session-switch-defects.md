# Session-switch defects found by the W9 verification

Feature: close the three high-severity defects that the independent W9 verification (`odd/tasks/workspace-reconcile.md`, row W9) reproduced on `5b64a16`. Branch `fix/session-switch-defects`.

## Specs

- S1 — A thrown `ctx.switchSession` must not leave the routed session id holding a writer lease for a session that never started. The release is fence-safe: it releases only the generation this call acquired, and a newer owner is never displaced. Evidence (verifier, claim 2): "The throw branch does not release (`lib/routing.ts:187–193`). I reproduced a lease for a routed ID that never started. The PID was still live, so a different session got `LeaseHeldError`, even after startup reconciliation."
- S2 — Resuming a conversation whose recorded session file is gone must refuse before Pi is asked to switch, with its own message and no change to any lease, association or session row. Evidence (verifier, claim 4): "`resumeConversation` itself does not check existence (`lib/routing.ts:200–220`). Pi 1.10.0 opens a nonexistent path as a fresh session using `process.cwd()` … I observed `ok: true` for a deleted path."
- S3 — Starting a conversation in the workspace the session already holds must not report success without the replacement owning the writer lease, and must leave no window in which the target is unowned. A cancelled switch gives the lease back to the session that keeps running. Evidence (verifier, claim 1): "`alreadyHeld` skips acquisition for the same workspace … Bootstrap reported a conflict, but the switch still returned `ok: true` with no writer lease for the replacement."
- S4 — The tests assert the observable ordering: the association and the lease belong to the routed session id *before* Pi is asked to switch, and the cancellation case proves the lease existed and was then released. Evidence (verifier, claim 6): "the association assertion runs after the switch … The cancel test only checks a null lease afterward, so it would also pass if no lease had ever been acquired."
- S5 — A cancelled switch changes nothing that is visible: the routed file is removed, the session row (and its association, by cascade) is removed, the lease is released, and the message says so. A failure reported after Pi invalidated the old context never throws.
- S6 — The fix is verified independently (`gentle-ai-verify`) over the branch, and the project's own commands run from a working `node_modules`.

## Tasks

| ID | Specs | Route | Commit |
|----|-------|-------|--------|
| F0 | — | inline: drop the tracked `node_modules` symlink and ignore the name without the trailing slash | 716a03a |
| F1 | S3 | inline: `transferLease` in `lib/registry/lease.ts` — one transaction swaps the owner of a held lease, refuses with `StaleFenceError` when the expected owner is not current, and bumps the fencing generation | ecf1a50 |
| F2 | S3, S5 | inline: `startConversationInWorkspace` always ends with the routed id owning the lease (acquire, or transfer when the session already holds it), restores the session's own lease when the switch is cancelled or refused, and marks the routed session so its bootstrap does not duplicate the association | c5542b7 |
| F3 | S1 | inline: release the reservation when `ctx.switchSession` throws, swallowing a stale fence, and only when the replacement did not boot in this process | c5542b7 |
| F4 | S2 | inline: `resumeConversation` refuses a session file that is missing or is not a file | c5542b7 |
| F5 | S5 | inline: `/workspace` reports a switch failure through a notify that cannot throw on a stale context | c5542b7 |
| F6 | S4 | inline: RED then GREEN tests for the ordering in S3/S4, the throw in S1, the missing file in S2 and the cancellation cleanup in S5 | c5542b7 |
| F7 | S6 | verify: independent verification of the branch; the interactive TUI check stays the user's | todo |
| F8 | S6 | inline: `npm test`, `npm run typecheck`, `npm run lint` and the W9 row updated with the verdict | todo |

## Log

- L1: user, verbatim: selected "Arreglar los tres ahora", described as "Además de lo anterior, rediseño el handover del lease (siempre adquirir bajo el id nuevo, con restore si se cancela) y lo someto a verificación independiente. Es el arreglo más riesgoso."
- L2: evidence, verbatim from the W9 verifier: "**W9 remains open at `5b64a16`.** The ordinary cross-workspace handoff worked, but I reproduced three failures: a thrown switch can leave a writer lease owned by a session that never started; a same-workspace switch can report success without a writer lease; and resuming a deleted session file can report success in the wrong directory." Medium findings recorded there too: a stale-context notification on a late throw, and a cancelled switch that leaves a routed file and an association behind while saying "nothing changed".
- L3: environment: the primary checkout's `node_modules` was a symlink to itself (created 2026-12-12 23:41), so `npm test`, `tsc` and `biome` died with `spawn ELOOP` and the verifier could not run any command. Removed the symlink and ran `npm ci` from the lockfile; `npm test` then ran 109 files / 1043 tests green, `typecheck` and `lint` clean on `5b64a16` before this branch touched anything.
- L4: the symlink was not only local debris: commit `5b64a16` tracked it, and `.gitignore`'s `node_modules/` never matched a symlink of that name. Fixed in `716a03a` so a fresh checkout installs instead of looping.
- L5: RED first, reproduced on `5b64a16` before the fix: `transfers the lease to the routed session…` (the lease still belonged to the old session at switch entry), `releases the reservation when the switch throws…` (the lease survived), `leaves no routed file, session row, association or lease…` (file, row and association survived), `records one association for a routed session, not two` (two rows), `refuses to resume a conversation whose session file is gone` (`ok: true`). GREEN after `c5542b7`.
- L6: slice boundary — 425 authored changed lines over three commits, past the ~400-line review slice. The split is by surface, not by size: the registry contract (`ecf1a50`), then the switch path and its tests in one commit because the transfer, the rollback, the release and the cleanup are one behavior read in one pass (`c5542b7`), plus the repository hygiene commit (`716a03a`). Delivery shape is the user's call; nothing is pushed.
