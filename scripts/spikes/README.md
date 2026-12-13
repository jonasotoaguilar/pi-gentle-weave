# Spikes: SP1 / SP2 / SP4 (odd-workspaces)

Throwaway harnesses verifying undocumented-ish behaviours of the real
installed Pi (1.10.0) with a scripted provider — no network, no real model,
no user API keys, no reading of `~/.pi` or `~/.gentle-shell`.

## Files

- `spike-extension.mjs` — registers provider `spike/scripted-1`. Its
  `streamSimple` returns pre-planned assistant messages (text and/or tool
  calls) from a JSON plan file (`SPIKE_PLAN`), indexed by how many
  `provider_call` lines already exist in the evidence log (`SPIKE_LOG`), so
  the sequence survives a session switch (extension reload).
  Behaviour is selected with `SPIKE_MODE`:
  - `sp1`: rewrites `event.input.path` of write/edit from `odd/tasks/x.md`
    to `$SPIKE_TARGET_DIR/odd/tasks/x.md` (absolute).
  - `sp2`: blocks a write to `b.md` with `{block:true, terminate:true}`;
    at `agent_settled` (once, marker-guarded) dispatches
    `pi.sendUserMessage("/spike-move", {expandPromptTemplates:true})`.
    The `/spike-move` command calls `ctx.switchSession($SPIKE_TARGET_SESSION,
    {withSession})`; inside `withSession` it sends two
    `pi-workspaces.moved` custom messages (SP4 probe): first
    `triggerTurn:false`, then `triggerTurn:true`, both `display:true`.
  - `sp2single`: blocks every write with `terminate:true`.
  Every tool_call, tool_result, provider request (summarised messages),
  command/withSession/sendMessage observation is appended to `SPIKE_LOG`.
- `run-sp2-rpc.py` — RPC driver: sends one prompt, waits for two
  `agent_settled` events, sends `get_state`, closes stdin (orderly exit).
- `run-spikes.sh` — end-to-end harness. Creates everything under one fresh
  `mktemp -d` in /tmp (printed as `SCRATCH=...`, kept for inspection):
  two scratch git repos, a target dir, a scratch agent dir
  (`PI_CODING_AGENT_DIR`, also `--session-dir`), plans and logs.

## Run

```bash
./scripts/spikes/run-spikes.sh
```

Pi is never run inside this repository. Print-mode runs (`-p --mode json`)
cover SP1 and SP2single; SP2/SP4 use RPC mode (`--mode rpc`) because the
session switch must happen while the process stays alive. All runs pass
`--offline --no-extensions --no-mcp --no-context-files --no-skills
--no-prompt-templates --no-themes --approve -e spike-extension.mjs
--model spike/scripted-1` (explicit `-e` still loads with `--no-extensions`).

## What each scenario proves

1. SP1-write / SP1-edit (print): relative `odd/tasks/x.md` rewritten to an
   absolute path in a second directory; edit's `oldText` exists only in the
   rewritten file.
2. SP2single (print): sole tool call blocked with `terminate:true`.
3. SP2/SP4 (RPC): first turn emits two writes; the second is blocked with
   `terminate:true` while the first succeeds. At `agent_settled` the
   `/spike-move` command is dispatched, switches to a pre-created session
   file whose header cwd is repo2, `withSession` runs once, sends the two
   custom messages, and the triggered turn's write lands in repo2.

Outputs in `$SCRATCH`: `sp1-write.log`, `sp1-edit.log`, `sp2single.log`,
`sp2.log`, `sp2-rpc.jsonl`, session JSONLs under `sessions/`. The harness
prints PASS/FAIL per check and a final `FAIL_COUNT`.
