# first-prompt-routing — implement PRD 4.1/4.2 session routing as specified

Corrective phase after PR #2 (merged at 89e8208). The shipped plugin replaced the PRD's lazy
first-prompt routing with a launcher plus a write guard and registered extra commands. This feature
brings the runtime back to `PRD.md`. Source of truth: `PRD.md` sections 4.1, 4.2 and 4.6.

## Specs

- S1: PRD 4.1, verbatim — "The primary checkout is protected. Opening Pi from the primary checkout starts an unbound, empty conversation and does not create a worktree. The user may browse `/workspace`, resume an existing conversation or select an existing workspace before submitting a prompt. On the first submitted prompt that would start agent execution, hold that prompt, create and provision a provisional persistent workspace, acquire its writer lease, bind the session and rebuild the runtime for its cwd before submitting the prompt exactly once."
- S2: PRD 4.1, verbatim — "No model turn, agent tool or agent-side project initialization that can write may run in the primary checkout. Do not replay the prompt after an ambiguous delivery failure."
- S3: PRD 4.1, verbatim — "If Pi cannot safely intercept and defer the first prompt, validate a supported alternative (including eager provisional creation with safe unused cleanup); never silently fall back to the primary checkout."
- S4: PRD 4.2, verbatim — "A resumed conversation must be routed to its correct workspace before any tool executes. If native resume cannot be intercepted safely, provide safe routing through `/workspace` and clearly document the native limitation; never silently resume in a wrong checkout."
- S5: PRD 4.6, verbatim — "Implement one user-facing popup following Gentle Shell visual conventions" and "Workspace creation and new-session actions must acquire target lease before switching; release old lease only after successful transition. Preserve old conversation when starting a new one."
- S6: User, verbatim — "porque 5 comandos, el diseno no era todo en una tui cetralizada, el panel workspace?" — `/workspace` is the single user-facing entry; its actions are keys in the panel, not extra commands.
- S7: User, verbatim — "si algo no sabes o no es posible te paras y me reportas, no me lo cambias porque si" — an unverified Pi capability is reported, never worked around silently.
- S8: Verified mechanism (spike against Pi 1.10.0, RPC mode): the `input` handler can return `{action:"handled"}`; its context has no `switchSession`; `pi.sendUserMessage("/cmd", {expandPromptTemplates:true})` from it runs an extension command whose context has `ctx.switchSession`; `switchSession` to a session file whose header cwd is the workspace emits `session_shutdown` (reason `resume`) then `session_start` (reason `resume`) with the new cwd, and tool cwd follows; the held prompt delivered from `withSession` runs once. A hand-written session file holding only the header line `{"type":"session","version":3,"id":<uuid>,"timestamp":...,"cwd":<workspace>,"parentSession":<old file>}` is accepted by `switchSession`: the new session id equals the header id and the held prompt runs once. Open: interactive TUI mode.
- S9: Docs stay honest — `docs/compatibility.md`, `docs/testing.md`, `docs/architecture.md` and README describe what is implemented and what is verified, and never claim the lazy routing is unsupported once it is.

## Tasks

| ID | Specs | Work | Route | Status |
|---|---|---|---|---|
| A1 | S1, S8 | Port types and fake host: `input` event, `sendUserMessage`, command context with `switchSession`/`newSession`/`withSession` | inline | todo |
| A2 | S1, S8 | Core: write the routed session file (header only, workspace cwd, parentSession) next to the repository session directory | worker | todo |
| A3 | S1, S2, S3 | First-prompt router: hold the prompt, create + provision the provisional workspace, acquire the lease, switch, deliver once, never replay after an ambiguous failure, never fall back to the primary checkout | worker | todo |
| A4 | S2, S3 | Session start after a switch: bootstrap uses the new cwd and session id, lease handover (old released only after the transition), notices not repeated; guard texts rewritten | worker | todo |
| A5 | S4, S5, S6 | `/workspace` actions switch the session (new workspace, move conversation, resume, new conversation); fold status and restore into the panel; `/workspace` is the only command | worker | todo |
| A6 | S9 | Correct `docs/compatibility.md`, `docs/testing.md`, `docs/architecture.md`, README and the launcher header comment; the launcher stays an optional convenience | inline | todo |
| B0 | — | Retained integration instead of automatic merge: separate ODD `odd/tasks/retained-integration.md`, blocked on a user decision about the integration mechanism | — | blocked |

## Log

- L1: "pues arregla la wea, me entragaste algo nada que ver, te di la prd para implementar el proyecto y me cambiaste todas las specs y disenos, te pase hasta un documento de reshearch por si necesitabas data o ejemplos de similares, para la wea, como te desviaste tanto"
- L2: "si algo no sabes o no es posible te paras y me reportas, no me lo cambias porque si, mas aun cambiaste todo y la prd quedo igual, contradiciendo todo el proyecto de la propuesta"
- L3: "porque 5 comandos, el diseno no era todo en una tui cetralizada, el panel workspace?"
- L4: decision after the spike report: "Implementar el PRD §4.1 completo" (hold the first prompt, create the workspace, switch the session, deliver once; `/workspace` as the single command; launcher secondary; correct the docs).
