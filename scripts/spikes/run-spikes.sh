#!/usr/bin/env bash
# SP1/SP2/SP4 spike harness (odd-workspaces). Runs the real installed `pi`
# with a scripted provider; no network, no real model, no user config.
# Everything (scratch repos, agent dir, plans, logs) lives under one fresh
# mktemp -d in /tmp, which is printed and kept for inspection.
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
EXT="$HERE/spike-extension.mjs"
SCRATCH="$(mktemp -d /tmp/pi-spikes.XXXXXX)"
echo "SCRATCH=$SCRATCH"
FAIL=0
pass() { echo "PASS: $1"; }
fail() { echo "FAIL: $1"; FAIL=$((FAIL+1)); }
check() { # check <name> <condition...>
  local name="$1"; shift
  if "$@" >/dev/null 2>&1; then pass "$name"; else fail "$name"; fi
}

export PI_CODING_AGENT_DIR="$SCRATCH/agent"
export PI_OFFLINE=1
mkdir -p "$SCRATCH/agent" "$SCRATCH/sessions" "$SCRATCH/repo1" "$SCRATCH/repo2" "$SCRATCH/target/odd/tasks"
(cd "$SCRATCH/repo1" && git init -q && git config user.email spike@invalid && git config user.name spike)
(cd "$SCRATCH/repo2" && git init -q && git config user.email spike@invalid && git config user.name spike)

PI_FLAGS=(--offline --no-extensions --no-mcp --no-context-files --no-skills
  --no-prompt-templates --no-themes --approve
  -e "$EXT" --model spike/scripted-1 --session-dir "$SCRATCH/sessions")

run_print() { # run_print <cwd> <mode> <plan> <log> <out> <prompt> [targetdir]
  local cwd="$1" mode="$2" plan="$3" log="$4" out="$5" prompt="$6" tdir="${7:-}"
  (cd "$cwd" && timeout 60 env SPIKE_MODE="$mode" SPIKE_PLAN="$plan" SPIKE_LOG="$log" \
    SPIKE_TARGET_DIR="$tdir" \
    pi "${PI_FLAGS[@]}" -p --mode json "$prompt" >"$out" 2>"$out.err")
  echo "run_print mode=$mode exit=$? out=$out"
}

count_type() { python3 - "$1" "$2" <<'PY'
import json,sys
n=0
for line in open(sys.argv[1]):
    try:
        if json.loads(line).get("type")==sys.argv[2]: n+=1
    except Exception: pass
print(n)
PY
}

echo "=== SP1 write: rewrite relative odd/tasks/x.md to absolute target ==="
cat > "$SCRATCH/plan-sp1-write.json" <<'JSON'
[{"toolCalls":[{"name":"write","arguments":{"path":"odd/tasks/x.md","content":"HELLO-SP1\n"}}]},{"text":"SP1-WRITE-DONE"}]
JSON
run_print "$SCRATCH/repo1" sp1 "$SCRATCH/plan-sp1-write.json" "$SCRATCH/sp1-write.log" "$SCRATCH/sp1-write.jsonl" "SP1 write the odd file" "$SCRATCH/target"
check "SP1w file lands in rewritten target" test -f "$SCRATCH/target/odd/tasks/x.md"
check "SP1w content in target" grep -q "HELLO-SP1" "$SCRATCH/target/odd/tasks/x.md"
check "SP1w original path NOT written in repo1" test ! -e "$SCRATCH/repo1/odd/tasks/x.md"
echo "--- sp1-write log (relevant lines) ---"
grep -E "path_rewritten|tool_result_seen|provider_call" "$SCRATCH/sp1-write.log" | head -c 3500; echo

echo "=== SP1 edit: oldText exists only in rewritten file ==="
printf 'alpha\nbeta\n' > "$SCRATCH/target/odd/tasks/x.md"
cat > "$SCRATCH/plan-sp1-edit.json" <<'JSON'
[{"toolCalls":[{"name":"edit","arguments":{"path":"odd/tasks/x.md","edits":[{"oldText":"beta","newText":"BETA2"}]}}]},{"text":"SP1-EDIT-DONE"}]
JSON
run_print "$SCRATCH/repo1" sp1 "$SCRATCH/plan-sp1-edit.json" "$SCRATCH/sp1-edit.log" "$SCRATCH/sp1-edit.jsonl" "SP1 edit the odd file" "$SCRATCH/target"
check "SP1e target edited in place" grep -qx "BETA2" "$SCRATCH/target/odd/tasks/x.md"
check "SP1e first line unchanged" grep -qx "alpha" "$SCRATCH/target/odd/tasks/x.md"
check "SP1e original path NOT created in repo1" test ! -e "$SCRATCH/repo1/odd/tasks/x.md"
echo "--- sp1-edit log (relevant lines) ---"
grep -E "path_rewritten|tool_result_seen" "$SCRATCH/sp1-edit.log" | head -c 2500; echo

echo "=== SP2single (print): sole tool call blocked with terminate:true ==="
cat > "$SCRATCH/plan-sp2single.json" <<'JSON'
[{"toolCalls":[{"name":"write","arguments":{"path":"blocked.md","content":"X\n"}}]},{"text":"SHOULD-NOT-BE-CALLED"}]
JSON
run_print "$SCRATCH/repo1" sp2single "$SCRATCH/plan-sp2single.json" "$SCRATCH/sp2single.log" "$SCRATCH/sp2single.jsonl" "SP2 single blocked write"
N=$(count_type "$SCRATCH/sp2single.log" provider_call); echo "provider_calls=$N"
check "SP2single exactly one provider call (loop stopped)" test "$N" = "1"
check "SP2single blocked file absent" test ! -e "$SCRATCH/repo1/blocked.md"

echo "=== SP2/SP4 setup: create target session file in repo2 ==="
cat > "$SCRATCH/plan-target.json" <<'JSON'
[{"text":"repo2 session created"}]
JSON
run_print "$SCRATCH/repo2" plain "$SCRATCH/plan-target.json" "$SCRATCH/target-session.log" "$SCRATCH/target-session.jsonl" "hello repo2"
TARGET_SESSION=$(python3 - "$SCRATCH/sessions" "$SCRATCH/repo2" <<'PY'
import json,os,sys
root,cwd=sys.argv[1],sys.argv[2]
for dp,_,fns in os.walk(root):
    for fn in sorted(fns):
        p=os.path.join(dp,fn)
        try:
            with open(p) as f: head=json.loads(f.readline())
        except Exception: continue
        if head.get("cwd")==cwd:
            print(p); sys.exit(0)
sys.exit(1)
PY
) && echo "TARGET_SESSION=$TARGET_SESSION" || echo "TARGET_SESSION=NOT-FOUND"

echo "=== SP2/SP4 (RPC): block 2nd call terminate, agent_settled dispatch, switchSession ==="
cat > "$SCRATCH/plan-sp2.json" <<'JSON'
[{"toolCalls":[{"name":"write","arguments":{"path":"a.md","content":"A\n"}},{"name":"write","arguments":{"path":"b.md","content":"B\n"}}]},{"text":"SP2-AFTER-BLOCK"},{"toolCalls":[{"name":"write","arguments":{"path":"after-move.txt","content":"IN-REPO2\n"}}]},{"text":"SP2-IN-NEW-SESSION"}]
JSON
RPC_CMD=$(python3 - "$EXT" "$SCRATCH/sessions" <<'PY'
import json,sys
print(json.dumps(["pi","--mode","rpc","--offline","--no-extensions","--no-mcp","--no-context-files","--no-skills","--no-prompt-templates","--no-themes","--approve","-e",sys.argv[1],"--model","spike/scripted-1","--session-dir",sys.argv[2]]))
PY
)
(cd "$SCRATCH/repo1" && timeout 120 env SPIKE_MODE=sp2 SPIKE_PLAN="$SCRATCH/plan-sp2.json" \
  SPIKE_LOG="$SCRATCH/sp2.log" SPIKE_TARGET_SESSION="$TARGET_SESSION" \
  SPIKE_MARKER="$SCRATCH/dispatched" SPIKE_RPC_OUT="$SCRATCH/sp2-rpc.jsonl" \
  SPIKE_RPC_CMD="$RPC_CMD" SPIKE_PROMPT="SP2 start" \
  python3 "$HERE/run-sp2-rpc.py"); echo "rpc driver exit=$?"
check "SP2 first write a.md executed in repo1" grep -qx "A" "$SCRATCH/repo1/a.md"
check "SP2 blocked write b.md absent everywhere" test ! -e "$SCRATCH/repo1/b.md"
echo "provider_calls=$(count_type "$SCRATCH/sp2.log" provider_call) command_spike_move=$(count_type "$SCRATCH/sp2.log" command_spike_move) with_session=$(count_type "$SCRATCH/sp2.log" with_session)"
echo "--- sp2 log (relevant lines) ---"
grep -E "terminating_block|agent_settled_seen|pending_move|dispatch|command_spike_move|with_session|sent_custom|switch_returned" "$SCRATCH/sp2.log" | head -c 4000; echo
python3 - "$SCRATCH/sp2.log" <<'PYEOF'
import json,sys
ok=False
for line in open(sys.argv[1]):
    try: r=json.loads(line)
    except Exception: continue
    if r.get("type")=="provider_call" and r.get("idx")==2:
        s=json.dumps(r["messages"])
        both=("SPIKE-MOVED triggerTurn=false" in s) and ("SPIKE-MOVED triggerTurn=true" in s)
        print("idx2_has_both_custom_contents=", both)
        print("idx2_roles=", [(m.get("role"),m.get("customType"),m.get("display")) for m in r["messages"] if "SPIKE-MOVED" in json.dumps(m)])
        ok=both
sys.exit(0 if ok else 1)
PYEOF
check "SP4 provider idx2 received both custom contents" test $? = 0
check "SP4 target session JSONL has pi-workspaces.moved" grep -q "pi-workspaces.moved" "$TARGET_SESSION"
python3 - "$TARGET_SESSION" <<'PYEOF'
import json,sys
for line in open(sys.argv[1]):
    try: r=json.loads(line)
    except Exception: continue
    if r.get("type")=="custom_message" and r.get("customType")=="pi-workspaces.moved":
        print("JSONL custom_message:", json.dumps(r)[:400])
PYEOF
check "SP2 after-move.txt executed in repo2" grep -qx "IN-REPO2" "$SCRATCH/repo2/after-move.txt"
check "SP2 after-move.txt NOT in repo1" test ! -e "$SCRATCH/repo1/after-move.txt"

echo "=== DONE scratch kept at $SCRATCH FAIL_COUNT=$FAIL ==="
