#!/usr/bin/env python3
"""SP2/SP4 RPC driver: prompt, wait for 2x agent_settled (pre-move and post-switch
triggerTurn:true turn), then get_state, then EOF shutdown. All stdout saved to
the file given by env SPIKE_RPC_OUT. Env-driven; see run-spikes.sh."""
import json, os, subprocess, sys, threading, time

def main():
    out_path = os.environ["SPIKE_RPC_OUT"]
    timeout = float(os.environ.get("SPIKE_TIMEOUT", "90"))
    cmd = json.loads(os.environ["SPIKE_RPC_CMD"])
    prompt = os.environ.get("SPIKE_PROMPT", "SP2 start")
    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, text=True, bufsize=1)
    settled = {"n": 0}
    deadline = time.time() + timeout
    lines = []
    def reader():
        for line in proc.stdout:
            lines.append(line)
            try:
                rec = json.loads(line)
            except Exception:
                continue
            if rec.get("type") == "agent_settled":
                settled["n"] += 1
    t = threading.Thread(target=reader, daemon=True); t.start()
    time.sleep(0.5)
    proc.stdin.write(json.dumps({"id": "p1", "type": "prompt", "message": prompt}) + "\n"); proc.stdin.flush()
    # wait for second settled, or timeout
    while time.time() < deadline and settled["n"] < 2:
        if proc.poll() is not None:
            break
        time.sleep(0.2)
    state_after = None
    if settled["n"] >= 2:
        try:
            proc.stdin.write(json.dumps({"id": "gs1", "type": "get_state"}) + "\n"); proc.stdin.flush()
            time.sleep(2)
        except BrokenPipeError:
            pass
    try:
        proc.stdin.close()
    except Exception:
        pass
    try:
        rc = proc.wait(timeout=15)
    except subprocess.TimeoutExpired:
        proc.kill(); rc = proc.wait(timeout=10)
    t.join(timeout=5)
    with open(out_path, "w") as f:
        f.writelines(lines)
    for line in lines:
        try:
            rec = json.loads(line)
        except Exception:
            continue
        if rec.get("type") == "response" and rec.get("command") == "get_state":
            state_after = rec
    print(f"settled_count={settled['n']} exit_code={rc}")
    print("get_state_response=" + json.dumps(state_after))
    if settled["n"] < 2:
        err = proc.stderr.read() if proc.stderr else ""
        print("STDERR_TAIL=" + err[-3000:])
        return 1
    return 0

if __name__ == "__main__":
    sys.exit(main())
