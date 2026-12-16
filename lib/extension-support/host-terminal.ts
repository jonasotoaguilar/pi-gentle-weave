// Handing the host's terminal to a child process and taking it back: the one suspend/resume the
// file picker's `ctrl+e` and the ODD viewer's `o` both need. Stateless — it wraps the shared
// `lib/shared/open-external.ts` (fixed argv, honest failure result) with the terminal lifecycle.
//
// The opener is handed IN, not required here: this module sits outside an entry's own import graph
// in the test fixture, so a `libRequire` in here would be a second lib-seam instance whose first
// read purges the require cache the entry already bound.
import { spawn } from "node:child_process";

// `o` hands the terminal to `$VISUAL`/`$EDITOR`, so Pi has to give it up
// first. Without the handover the TUI keeps its stdin listener and its
// renderer: Escape reaches the odd view as well as nvim (the overlay closes
// behind nvim, so the two screens overlap), frames paint over the editor, and
// keystrokes are split between the two processes.
//
// `tui.stop()` is the host's own suspend (the call Pi's interactive `!` command
// makes): it restores cooked mode, shows the cursor and detaches terminal input.
// It carries `preserveScreen: true`, exactly like Pi's own fullscreen suspend,
// because a BARE stop on the alternate screen prints the whole last frame into
// the normal buffer and that frame would sit in scrollback above the editor.
// `tui.start()` plus a forced repaint take the terminal back — and only after the
// editor has EXITED, because the opener resolves when the child SPAWNS. So the
// child's exit is what the open waits for; without it Pi would resume painting
// under a running nvim.
//
// A host that offers no `stop()` (a stub, a non-TUI session) simply spawns the
// editor. `opener` is the shared `lib/shared/open-external.ts` module, read by the
// CALLER through its own lib seam (see the header).
export function openExternalSuspended(hostTui: any, target: any, opener: any) {
  let childExited: Promise<void> | null = null;
  const spawnImpl = (bin: any, args: any, options: any) => {
    const child = spawn(bin, args, options);
    if (child && typeof child.once === "function") {
      childExited = new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          resolve();
        };
        child.once("exit", finish);
        child.once("error", finish);
      });
    }
    return child;
  };
  let suspended = false;
  const resume = () => {
    if (!suspended) return;
    suspended = false;
    try {
      if (hostTui && typeof hostTui.start === "function") hostTui.start();
    } catch {
      // A host that cannot restart still gets the repaint attempt below.
    }
    try {
      if (hostTui && typeof hostTui.requestRender === "function") hostTui.requestRender(true);
    } catch {
      // A repaint failure never breaks the open.
    }
  };
  try {
    if (hostTui && typeof hostTui.stop === "function") {
      hostTui.stop({ preserveScreen: true });
      suspended = true;
    }
  } catch {
    suspended = false;
  }
  return Promise.resolve()
    .then(() => opener.openExternal(target, { spawnImpl }))
    .then(async (result) => {
      if (result && result.ok === true && childExited) {
        // The opener unrefs the child so a DETACHED editor can never hold a
        // session open. Here the session must stay alive until the editor
        // exits, because the terminal is released for exactly that long, so
        // the wait holds a ref'd timer. Without it an idle session could exit
        // with nvim still on screen.
        const keepAlive = setInterval(() => {}, 2 ** 30);
        try {
          await childExited;
        } catch {
          // The exit that released the terminal is already the resume trigger.
        } finally {
          clearInterval(keepAlive);
        }
      }
      return result;
    })
    .catch((err) => ({ ok: false, error: err?.message || "open failed" }))
    .finally(resume);
}
