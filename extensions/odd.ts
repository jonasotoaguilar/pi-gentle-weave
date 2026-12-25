// @ts-nocheck
// The ODD group as its own extension: `/odd` reads this checkout's `odd/`
// documents in a full-screen two-pane reader, and the session attribution
// records what the session wrote or edited so the ODD rail / future workspace
// surfaces can order a row first and refresh immediately.
//
// Pi loads each entry as an
// independent module instance, so the session record, association and refresh
// request live on the shared process slots (`lib/extension-support/odd-session.ts`
// and `lib/extension-support/process-slot.ts`). The panel itself reaches the
// package's own async git runner and async document reads — no synchronous child
// ever runs on the interactive path, and the overlay opens before discovery
// starts.
//
// `pi-gentle-shell-api` is not a dependency of this package, so the shell rail
// registration is intentionally absent; the pure rail modules are ported under
// `lib/odd-panel/` for the host that wires them.
import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { notGitRepositoryLine } from "../lib/extension-support/checkouts.ts";
import { toolCwd } from "../lib/extension-support/context.ts";
import {
  filesTerminalRows,
  filesTuiHelpers,
  filesSessionWorktreeRoots as sessionWorktreeRootsOf,
  setFilesTuiLoader,
} from "../lib/extension-support/files-seams.ts";
import { openExternalSuspended } from "../lib/extension-support/host-terminal.ts";
import {
  oddAssociatedNames,
  oddSessionRecord,
  replaceOddAssociated,
  requestOddSessionRefresh,
  setOddSessionRefresh,
  startOddSession,
} from "../lib/extension-support/odd-session.ts";
import { registerPiece, runPieces } from "../lib/extension-support/process-slot.ts";
import { requireGentlePi, warnMissingGentlePi } from "../lib/gentle-pi-requirement.ts";
import { resolveRepository } from "../lib/git/repository.ts";
import { runGit } from "../lib/git/runner.ts";
import { ODD_TASKS_SEGMENTS, oddTaskFilePath, oddTaskPathForName } from "../lib/odd/paths.ts";
import { autoIdentityName } from "../lib/odd-panel/odd-auto-identity.ts";
import {
  listOddDocsAsync,
  listOddDocsLocal,
  readOddDocAsync,
  TASKS_DIR,
} from "../lib/odd-panel/odd-docs.ts";
import { groupOddDocs } from "../lib/odd-panel/odd-group.ts";
import { buildListing } from "../lib/odd-panel/odd-listing.ts";
import { associatedFromHistory, createOddSession } from "../lib/odd-panel/odd-session.ts";
import { createOddView, RELOAD_SUPERSEDED } from "../lib/odd-panel/odd-view.ts";
import { parseWorktreePorcelain } from "../lib/odd-panel/worktree-registry.ts";
import { defaultRegistryPath } from "../lib/registry/paths.ts";
import { openExternal } from "../lib/shared/open-external.ts";

const SESSION_WORKTREE_CUSTOM_TYPE = "gentle-pi.session-worktree/v1";

// ---------------------------------------------------------------------------
// Session attribution: the ODD documents THIS session wrote or edited.
// ---------------------------------------------------------------------------
let oddSession = null;
const oddAssociated = oddAssociatedNames();

function createOddSessionRecord() {
  try {
    return createOddSession();
  } catch {
    return null;
  }
}

function appendOddTouchEntry(pi, entry) {
  if (!pi || typeof pi.appendEntry !== "function") return false;
  try {
    pi.appendEntry(entry.customType, entry.data);
    return true;
  } catch {
    return false;
  }
}

function autoNameSessionFromOdd(oddName, pi) {
  try {
    const host = pi && typeof pi === "object" ? pi : null;
    if (host === null || typeof host.setSessionName !== "function") return;
    if (typeof host.getSessionName !== "function") return;
    const next = autoIdentityName(host.getSessionName(), oddName);
    if (next === null) return;
    host.setSessionName(next);
  } catch {
    // Naming is bookkeeping; never fatal.
  }
}

function oddResultToolName(event) {
  if (!event || typeof event !== "object") return undefined;
  const name = event.toolName ?? event.tool ?? event.name;
  return typeof name === "string" ? name : undefined;
}

function oddResultArgs(event) {
  if (!event || typeof event !== "object") return undefined;
  return event.args ?? event.input ?? event.params ?? event.arguments;
}

function oddTouchedPaths(args) {
  const out = [];
  const push = (value) => {
    if (typeof value === "string" && value.length > 0) out.push(value);
  };
  if (typeof args === "string") {
    push(args);
    return out;
  }
  if (!args || typeof args !== "object") return out;
  const direct = args.path ?? args.file ?? args.filePath ?? args.filename ?? args.target;
  if (Array.isArray(direct)) direct.forEach(push);
  else push(direct);
  const plural = args.paths ?? args.files;
  if (Array.isArray(plural)) plural.forEach(push);
  return out;
}

function oddEventCwd(event, ctx) {
  if (ctx && typeof ctx.cwd === "string" && ctx.cwd.length > 0) return ctx.cwd;
  if (event && typeof event.cwd === "string" && event.cwd.length > 0) return event.cwd;
  return process.cwd();
}

function noteOddSessionTouch(event, ctx, pi) {
  try {
    const session = oddSessionRecord();
    if (session === null) return undefined;
    const toolName = oddResultToolName(event);
    const registered = session.note({
      toolName,
      paths: oddTouchedPaths(oddResultArgs(event)),
      cwd: oddEventCwd(event, ctx),
      isError: event && typeof event === "object" ? event.isError === true : false,
    });
    if (registered !== true) return undefined;
    const touch = session.touched()[0];
    if (!touch) return undefined;
    autoNameSessionFromOdd(touch.name, pi);
    for (const recorded of session.touched()) oddAssociated.add(recorded.name);
    appendOddTouchEntry(pi, session.entryOf(touch));
    requestOddSessionRefresh();
  } catch {
    // A tool_result observation is bookkeeping; never breaks the result.
  }
  return undefined;
}

function sessionBranchEntries(ctx) {
  const sm = ctx && ctx.sessionManager ? ctx.sessionManager : null;
  if (!sm) return undefined;
  if (typeof sm.getBranch === "function") {
    try {
      const branch = sm.getBranch();
      if (Array.isArray(branch)) return branch;
    } catch {
      // Fall through to the append-only answer.
    }
  }
  if (typeof sm.getEntries === "function") {
    try {
      const entries = sm.getEntries();
      if (Array.isArray(entries)) return entries;
    } catch {
      // No answer at all: the caller restores nothing.
    }
  }
  return undefined;
}

function applyOddAssociation(entries) {
  try {
    const next = associatedFromHistory(entries);
    const session = oddSessionRecord();
    if (session !== null) {
      for (const touch of session.touched()) next.add(touch.name);
    }
    replaceOddAssociated(next);
    return true;
  } catch {
    return false;
  }
}

function syncOddAssociation(ctx) {
  try {
    const entries = sessionBranchEntries(ctx);
    if (!Array.isArray(entries)) return false;
    return applyOddAssociation(entries);
  } catch {
    return false;
  }
}

function restoreOddSession(ctx) {
  try {
    const entries = sessionBranchEntries(ctx);
    const session = oddSessionRecord();
    if (session !== null) session.restore(entries);
    replaceOddAssociated([]);
    if (Array.isArray(entries)) applyOddAssociation(entries);
  } catch {
    // An unreadable session manager leaves the record and association empty.
  }
}

// ---------------------------------------------------------------------------
// The ODD readers: checkout root, cheap local scan, awaited ranked scan, groups.
// ---------------------------------------------------------------------------
async function oddSessionCheckoutRootAsync(cwd) {
  try {
    const repo = await resolveRepository(cwd);
    if (repo && typeof repo.topLevel === "string" && repo.topLevel.length > 0) return repo.topLevel;
  } catch {
    // Not a Git checkout, or git is unavailable: fail closed below.
  }
  return null;
}

async function oddDocsOrdered(root) {
  try {
    const listing = await listOddDocsAsync(root);
    if (listing && typeof listing === "object") return listing;
  } catch {
    // A missing or broken lib never opens a viewer over nothing.
  }
  return { ok: false, reason: "no-checkout", docs: [] };
}

async function oddDocsFor(cwd) {
  const root = await oddSessionCheckoutRootAsync(cwd);
  if (!root) return { ok: false, reason: "no-checkout", docs: [] };
  return oddDocsOrdered(root);
}

function oddGroupsFor(repoRoot, roots, all = false) {
  const scope = {};
  if (all === true) scope.all = true;
  else if (Array.isArray(roots)) scope.roots = roots;
  try {
    return Promise.resolve(
      groupOddDocs({
        repoRoot,
        failClosed: true,
        ...scope,
      }),
    ).then(
      (grouped) => (Array.isArray(grouped) ? grouped : null),
      () => null,
    );
  } catch {
    return Promise.resolve(null);
  }
}

// The optional `/odd <target>`: none, an absolute odd/tasks/*.md document, a bare
// ODD name, or the refusal every other argument gets.
function oddTaskDocument(target, cwd) {
  let resolved = null;
  try {
    resolved = path.resolve(
      typeof cwd === "string" && cwd.length > 0 ? cwd : process.cwd(),
      target,
    );
  } catch {
    return null;
  }
  const name = path.basename(resolved);
  if (!/\.md$/i.test(name) || name.startsWith(".")) return null;
  let segments = [...ODD_TASKS_SEGMENTS];
  if (typeof TASKS_DIR === "string" && TASKS_DIR.length > 0) {
    const parts = TASKS_DIR.split(/[\\/]+/).filter((part) => part.length > 0);
    if (parts.length >= 2) segments = parts;
  }
  const dir = path.dirname(resolved);
  if (path.basename(dir) !== segments[segments.length - 1]) return null;
  if (path.basename(path.dirname(dir)) !== segments[segments.length - 2]) return null;
  return resolved;
}

async function oddTaskDocumentExists(target, cwd) {
  const resolved = oddTaskDocument(target, cwd);
  if (resolved === null) return null;
  try {
    const stats = await fs.promises.stat(resolved);
    return stats.isFile() ? resolved : null;
  } catch {
    return null;
  }
}

/** Registry workspace (kept branch) owning a vanished ODD path, or null. */
function oddRegistryWorkspaceForDoc(targetPath) {
  try {
    const dbPath = defaultRegistryPath();
    if (!fs.existsSync(dbPath)) return null;
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db
        .prepare("SELECT path, branch, display_name FROM workspaces WHERE branch IS NOT NULL")
        .all();
      const normalized = path.resolve(targetPath);
      let best = null;
      for (const row of rows) {
        if (typeof row.path !== "string" || typeof row.branch !== "string") continue;
        if (row.branch.length === 0 || row.path.length === 0) continue;
        const root = path.resolve(row.path);
        const rel = path.relative(root, normalized).split(path.sep).join("/");
        if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) continue;
        if (!/^odd\/tasks\/[^/]+\.md$/i.test(rel)) continue;
        if (best === null || root.length > best.root.length) {
          best = {
            root,
            branch: row.branch,
            rel,
            displayName:
              typeof row.display_name === "string" && row.display_name.length > 0
                ? row.display_name
                : path.basename(root),
          };
        }
      }
      return best;
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

/** Registered root workspaces mapped by ODD path: where each document was created and worked. */
function oddWorkspaceOrigins(mainRoot) {
  const map = new Map();
  try {
    const dbPath = defaultRegistryPath();
    if (!fs.existsSync(dbPath)) return map;
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db
        .prepare(
          "SELECT w.path, w.display_name, w.primary_odd, w.associated_odds FROM workspaces w JOIN repositories r ON r.id = w.repository_id WHERE r.primary_path = ? AND w.kind = 'root'",
        )
        .all(mainRoot);
      const mainCanonical = path.resolve(mainRoot);
      for (const row of rows) {
        const root =
          typeof row.path === "string" && row.path.length > 0 ? path.resolve(row.path) : "";
        const named =
          typeof row.display_name === "string" && row.display_name.length > 0
            ? row.display_name
            : path.basename(root);
        if (named === "") continue;
        const isMain = root !== "" && root === mainCanonical;
        const oddPaths = [];
        try {
          const primary = row.primary_odd ? JSON.parse(row.primary_odd) : null;
          if (primary && typeof primary === "object" && typeof primary.path === "string")
            oddPaths.push(primary.path);
          else if (typeof primary === "string") oddPaths.push(primary);
        } catch {
          // Ignore malformed legacy JSON.
        }
        try {
          const associated = row.associated_odds ? JSON.parse(row.associated_odds) : [];
          if (Array.isArray(associated)) {
            for (const item of associated) {
              if (item && typeof item === "object" && typeof item.path === "string")
                oddPaths.push(item.path);
              else if (typeof item === "string") oddPaths.push(item);
            }
          }
        } catch {
          // Ignore malformed legacy JSON.
        }
        for (const oddPath of oddPaths) {
          const key = String(oddPath).replace(/^\.\//, "").replace(/\\/g, "/");
          if (key === "") continue;
          const current = map.get(key);
          // The worktree that worked the ODD wins over a primary-checkout record.
          if (current === undefined || (current.isMain && !isMain))
            map.set(key, { name: named, isMain });
        }
      }
    } finally {
      db.close();
    }
  } catch {
    return map;
  }
  return map;
}

function originNameForDoc(mainRoot, origins, doc) {
  const target = doc && typeof doc === "object" ? (doc.docPath ?? doc.path) : "";
  if (typeof target === "string" && target.length > 0) {
    const rel = path.relative(mainRoot, target).split(path.sep).join("/");
    if (rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      const found = origins.get(rel);
      if (found !== undefined) return found.name;
    }
  }
  const name = doc && typeof doc.name === "string" ? doc.name.replace(/\.md$/i, "") : "";
  if (name.length === 0) return "";
  const byName = origins.get(oddTaskPathForName(name));
  return byName === undefined ? "" : byName.name;
}

function oddWithOrigins(groups) {
  if (!Array.isArray(groups)) return groups;
  const mainRoot = oddMainRoot(groups, null);
  if (typeof mainRoot !== "string" || mainRoot.length === 0) return groups;
  const origins = oddWorkspaceOrigins(mainRoot);
  if (origins.size === 0) return groups;
  return groups.map((group) => {
    if (!group || typeof group !== "object" || !Array.isArray(group.docs)) return group;
    return {
      ...group,
      docs: group.docs.map((doc) => {
        if (!doc || typeof doc !== "object") return doc;
        const origin = originNameForDoc(mainRoot, origins, doc);
        return origin === "" ? doc : { ...doc, origin };
      }),
    };
  });
}

/** Read a closed workspace's ODD document from its kept branch blob. */
async function oddClosedBranchDoc(target, cwd) {
  const workspace = oddRegistryWorkspaceForDoc(target);
  if (workspace === null) return null;
  let repoRoot = path.resolve(typeof cwd === "string" && cwd.length > 0 ? cwd : process.cwd());
  try {
    const identity = await resolveRepository(repoRoot);
    if (identity && typeof identity.primaryPath === "string" && identity.primaryPath.length > 0) {
      repoRoot = identity.primaryPath;
    }
  } catch {
    // Keep the session cwd when repository resolution fails.
  }
  const shown = await runGit(repoRoot, ["show", `${workspace.branch}:${workspace.rel}`], {
    allowFailure: true,
  });
  if (
    !shown ||
    shown.code !== 0 ||
    typeof shown.stdout !== "string" ||
    shown.stdout.trim() === ""
  ) {
    return null;
  }
  return {
    kind: "closed",
    target,
    resolved: path.resolve(target),
    text: shown.stdout,
    name: path.basename(target).replace(/\.md$/i, ""),
    checkoutName: `${workspace.displayName} (closed)`,
    checkoutRoot: workspace.root,
    branch: workspace.branch,
  };
}

/** The `odd/tasks/<file>` repo-relative path of one listed document, or null. */
function oddDocRelPath(doc) {
  const target = doc && typeof doc === "object" ? (doc.path ?? doc.docPath) : "";
  if (typeof target !== "string" || target.length === 0) return null;
  const base = path.basename(target);
  if (!/\.md$/i.test(base) || base.startsWith(".")) return null;
  const segments =
    typeof TASKS_DIR === "string" && TASKS_DIR.length > 0
      ? TASKS_DIR.split(/[\\/]+/).filter((part) => part.length > 0)
      : [...ODD_TASKS_SEGMENTS];
  return [...segments, base].join("/");
}

/**
 * The branch/HEAD ref carried on one listed document (from its checkout's
 * porcelain entry), or null when it names none. A main-checkout entry with
 * no ref of its own falls back to HEAD, which `git show` resolves in place.
 */
function oddDocRef(doc) {
  if (!doc || typeof doc !== "object") return null;
  const candidates = [doc.ref, doc.checkoutRef, doc.branch];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.length > 0) {
      if (candidate.startsWith("-")) return null;
      let invalid = false;
      for (const ch of candidate) {
        const code = ch.codePointAt(0) ?? 0;
        if (code <= 32 || "~^:?*[\\".includes(ch)) invalid = true;
      }
      if (invalid) return null;
      return candidate;
    }
  }
  if (doc.checkout === "main" || doc.isMain === true) return "HEAD";
  return null;
}

/**
 * Read one listed document from Git objects (`git show <ref>:<rel>`) without
 * checking out or switching branches. Runs in the primary repository when
 * the checkout that listed it is gone, so a vanished worktree directory
 * never blocks the read. Null when no candidate root and ref name a blob.
 */
async function oddGitObjectText(doc, roots) {
  const ref = oddDocRef(doc);
  const rel = oddDocRelPath(doc);
  if (ref === null || rel === null) return null;
  const seen = new Set();
  for (const root of roots || []) {
    if (typeof root !== "string" || root.length === 0) continue;
    let repoRoot = path.resolve(root);
    if (seen.has(repoRoot)) continue;
    seen.add(repoRoot);
    try {
      const identity = await resolveRepository(repoRoot);
      if (identity && typeof identity.primaryPath === "string" && identity.primaryPath.length > 0) {
        repoRoot = identity.primaryPath;
      }
    } catch {
      // Keep the candidate root when repository resolution fails.
    }
    if (seen.has(`repo:${repoRoot}`)) continue;
    seen.add(`repo:${repoRoot}`);
    try {
      const shown = await runGit(repoRoot, ["show", `${ref}:${rel}`], { allowFailure: true });
      if (shown && shown.code === 0 && typeof shown.stdout === "string") return shown.stdout;
    } catch {
      // Try the next candidate root.
    }
  }
  return null;
}

function oddClosedGroup(request) {
  if (!request || request.kind !== "closed") return null;
  return {
    checkoutName: request.checkoutName,
    checkoutRoot: request.checkoutRoot,
    isMain: false,
    docs: [
      {
        name: request.name,
        docPath: request.resolved,
        path: request.resolved,
        mtimeMs: 0,
      },
    ],
  };
}

function oddWithClosedGroup(groups, request) {
  const group = oddClosedGroup(request);
  if (group === null) return groups;
  const list = Array.isArray(groups) ? groups.slice() : [];
  if (!list.some((candidate) => candidate && candidate.checkoutRoot === group.checkoutRoot)) {
    list.push(group);
  }
  return list;
}

async function oddTargetRequest(raw, cwd) {
  if (raw === "") return { kind: "none" };
  if (raw.startsWith("-")) return { kind: "invalid" };
  if (path.isAbsolute(raw)) {
    const document = oddTaskDocument(raw, cwd);
    if (document === null) return { kind: "invalid" };
    const resolved = await oddTaskDocumentExists(raw, cwd);
    if (resolved !== null) return { kind: "path", target: raw, resolved };
    // A closed workspace keeps its ODD on the branch blob: open that document instead of
    // focusing an unrelated same-named copy under main.
    const closed = await oddClosedBranchDoc(raw, cwd);
    if (closed !== null) return closed;
    return { kind: "path", target: raw, resolved: document, missing: true };
  }
  if (raw.includes("/") || raw.includes(path.sep)) return { kind: "invalid" };
  return { kind: "name", name: raw };
}

function oddReloadSuperseded() {
  return RELOAD_SUPERSEDED;
}

function oddGroupsWithRankedMain(groups, docs) {
  if (!Array.isArray(groups) || !Array.isArray(docs)) return groups;
  return groups.map((group) =>
    group && group.isMain === true ? { ...group, docs: oddElectedMainDocs(group, docs) } : group,
  );
}

function oddElectedMainDocs(group, ranked) {
  const kept = Array.isArray(group.docs) ? group.docs : [];
  const byName = new Map();
  for (const doc of kept) {
    if (!doc || typeof doc !== "object") continue;
    if (typeof doc.name !== "string" || doc.name.length === 0) continue;
    if (!byName.has(doc.name)) byName.set(doc.name, doc);
  }
  const merged = [];
  const placed = new Set();
  for (const entry of ranked) {
    const name = entry && typeof entry.name === "string" ? entry.name : "";
    const doc = name.length === 0 ? undefined : byName.get(name);
    if (doc === undefined || placed.has(doc)) continue;
    placed.add(doc);
    const order = entry.order;
    merged.push(typeof order === "number" && Number.isFinite(order) ? { ...doc, order } : doc);
  }
  for (const doc of kept) {
    if (placed.has(doc)) continue;
    placed.add(doc);
    merged.push(doc);
  }
  return merged;
}

function oddMainRoot(groups, fallback) {
  if (!Array.isArray(groups)) return fallback;
  const main = groups.find((group) => group && group.isMain === true);
  const root = main && typeof main.checkoutRoot === "string" ? main.checkoutRoot : "";
  return root.length > 0 ? root : fallback;
}

function oddModelIsEmpty(groups) {
  if (!Array.isArray(groups)) return true;
  return groups.every((group) => !Array.isArray(group && group.docs) || group.docs.length === 0);
}

function oddListingFor(groups) {
  const empty = { groups: [], menu: [] };
  if (typeof buildListing !== "function") return empty;
  try {
    const listed = buildListing({ groups: Array.isArray(groups) ? groups : [] });
    if (!listed || typeof listed !== "object") return empty;
    return {
      groups: Array.isArray(listed.groups) ? listed.groups : [],
      menu: Array.isArray(listed.menu) ? listed.menu : [],
    };
  } catch {
    return empty;
  }
}

function oddLabelledGroups(groups) {
  if (!Array.isArray(groups)) return null;
  const byPath = new Map();
  for (const group of oddListingFor(groups).groups) {
    for (const entry of group.entries) byPath.set(path.resolve(entry.path), entry.label);
  }
  return groups.map((group) => {
    if (!group || typeof group !== "object" || !Array.isArray(group.docs)) return group;
    return {
      ...group,
      docs: group.docs.map((doc) => {
        if (!doc || typeof doc !== "object") return doc;
        const target =
          typeof doc.docPath === "string"
            ? doc.docPath
            : typeof doc.path === "string"
              ? doc.path
              : "";
        const label = target.length === 0 ? undefined : byPath.get(path.resolve(target));
        return label === undefined ? doc : { ...doc, label };
      }),
    };
  });
}

function oddMainListing(mainRoot, ranked) {
  if (typeof mainRoot !== "string" || mainRoot.length === 0) return { groups: [], menu: [] };
  const handed = Array.isArray(ranked) ? ranked : null;
  const scanned = handed === null ? listOddDocsLocal(mainRoot) : null;
  const source =
    handed !== null ? handed : Array.isArray(scanned && scanned.docs) ? scanned.docs : [];
  const docs = [];
  for (const doc of source) {
    if (!doc || typeof doc.path !== "string") continue;
    let mtimeMs = 0;
    try {
      const stats = fs.statSync(doc.path);
      if (Number.isFinite(stats.mtimeMs)) mtimeMs = stats.mtimeMs;
    } catch {
      // An unreadable time is the oldest instant there is.
    }
    const row = { path: doc.path, name: doc.name, mtimeMs };
    docs.push(handed === null ? row : { ...row, order: docs.length });
  }
  return oddListingFor([{ checkoutName: "main", checkoutRoot: mainRoot, isMain: true, docs }]);
}

async function oddMenuListing(groups, mainRoot, listed) {
  const model = Array.isArray(groups) ? groups : null;
  const root = oddMainRoot(model, mainRoot);
  const ranked = await oddDocsOrdered(root);
  if (!ranked || ranked.ok !== true || !Array.isArray(ranked.docs) || ranked.docs.length === 0)
    return listed;
  const ordered = ranked.docs.map((doc, order) => ({ ...doc, order }));
  if (model === null) return oddMainListing(root, ordered);
  return oddListingFor(oddGroupsWithRankedMain(model, ordered));
}

function oddDocumentRealPath(target) {
  try {
    if (typeof fs.realpathSync.native === "function") return fs.realpathSync.native(target);
    return fs.realpathSync(target);
  } catch {
    return null;
  }
}

function oddListedEntry(listed, target, groups) {
  const written = path.isAbsolute(target) ? target : path.resolve(target);
  const normalized = path.resolve(written);
  // Match the exact path first (closed-workspace entries live only in the model, not on disk).
  for (const group of listed.groups) {
    for (const entry of group.entries) {
      if (typeof entry.path === "string" && path.resolve(entry.path) === normalized) return entry;
    }
  }
  const real = oddDocumentRealPath(written);
  if (real === null) return null;
  for (const group of listed.groups) {
    for (const entry of group.entries) {
      if (typeof entry.path === "string" && oddDocumentRealPath(entry.path) === real) return entry;
    }
  }
  // A worktree's copy of an ODD identical to main's can be dropped by the
  // one-copy-per-name election; the path still identifies that worktree's ODD,
  // so open the listed ODD of the same name when the target really sits at
  // `odd/tasks/<name>.md` inside one of the grouped checkouts.
  if (!Array.isArray(groups)) return null;
  const base = path.basename(real);
  const insideCheckout = groups.some((group) => {
    const root = group && typeof group.checkoutRoot === "string" ? group.checkoutRoot : "";
    if (root.length === 0) return false;
    const rootReal = oddDocumentRealPath(root);
    if (rootReal === null) return false;
    const rel = path.relative(rootReal, real).split(path.sep).join("/");
    return rel === oddTaskFilePath(base);
  });
  if (!insideCheckout) return null;
  const name = base.replace(/\.md$/i, "");
  for (const group of listed.groups) {
    for (const entry of group.entries) {
      if (entry.name === name) return entry;
    }
  }
  return null;
}

function oddListedName(listed, name) {
  for (const group of listed.groups) {
    for (const entry of group.entries) {
      if (entry.name === name) return entry.name;
    }
  }
  return null;
}

async function oddPrincipalRootAsync(cwd) {
  try {
    const listed = await runGit(cwd, ["worktree", "list", "--porcelain", "-z"], {
      allowFailure: true,
    });
    if (listed.code === 0) {
      const entries = parseWorktreePorcelain(listed.stdout);
      const main = entries.find(
        (entry) =>
          entry && entry.bare !== true && typeof entry.path === "string" && entry.path.length > 0,
      );
      if (main) return path.resolve(main.path);
    }
    const identity = await resolveRepository(cwd);
    if (identity && typeof identity.primaryPath === "string" && identity.primaryPath.length > 0)
      return identity.primaryPath;
  } catch {
    // Not a checkout, or git cannot answer: no main root.
  }
  return null;
}

async function runOddFallback(ctx, listed) {
  const notify = ctx && ctx.ui ? ctx.ui.notify : undefined;
  const select = ctx && ctx.ui ? ctx.ui.select : undefined;
  const menu = listed && Array.isArray(listed.menu) ? listed.menu : [];
  if (menu.length === 0) {
    if (typeof notify === "function")
      notify("odd: no documents under odd/tasks/ in this checkout", "info");
    return;
  }
  if (typeof select !== "function") {
    if (typeof notify === "function") {
      notify(
        `odd: ${menu.length} document(s) under odd/tasks/ (the viewer needs an interactive session)`,
        "info",
      );
    }
    return;
  }
  const labels = menu.map((entry) => entry.label);
  let picked = null;
  try {
    picked = await select("Odd documents", labels);
  } catch {
    picked = undefined;
  }
  if (picked === undefined || picked === null) return;
  const index = labels.indexOf(picked);
  if (index < 0) return;
  const entry = menu[index];
  if (!entry) return;
  if (typeof notify === "function") notify(entry.path, "info");
}

function filesSessionWorktreeRoots(ctx) {
  return sessionWorktreeRootsOf(ctx, SESSION_WORKTREE_CUSTOM_TYPE);
}

// ---------------------------------------------------------------------------
// `/odd`: the two-pane panel, with instant mount and async discovery.
// ---------------------------------------------------------------------------
let lastOddContext = null;

async function executeOdd(rawArgs, ctx) {
  if (ctx) lastOddContext = ctx;
  const notify = ctx && ctx.ui ? ctx.ui.notify : undefined;
  const raw = String(rawArgs ?? "").trim();
  const cwd = toolCwd(ctx);
  const request = await oddTargetRequest(raw, cwd);
  if (request.kind === "invalid") {
    if (typeof notify === "function") notify(`Unknown option "${raw}". Use /odd.`, "error");
    return;
  }
  // No overlay surface: load and answer with the degraded menu below.
  if (!ctx?.ui || typeof ctx.ui.custom !== "function") {
    const checkoutRoot = await oddSessionCheckoutRootAsync(cwd);
    if (!checkoutRoot) {
      if (request.kind === "name") {
        if (typeof notify === "function") notify(`ODD not found: "${raw}"`, "error");
        return;
      }
      if (typeof notify === "function") notify(notGitRepositoryLine(cwd), "info");
      return;
    }
    const groups = oddWithClosedGroup(await oddGroupsFor(checkoutRoot, undefined, true), request);
    const mainRoot = Array.isArray(groups)
      ? oddMainRoot(groups, null)
      : await oddPrincipalRootAsync(checkoutRoot);
    const listed = Array.isArray(groups) ? oddListingFor(groups) : oddMainListing(mainRoot);
    if (request.kind === "path" || request.kind === "closed") {
      const entry = oddListedEntry(listed, request.target, groups);
      if (entry === null && request.missing !== true) {
        if (typeof notify === "function") notify(`ODD not found: "${raw}"`, "error");
        return;
      }
    }
    if (request.kind === "name" && oddListedName(listed, request.name) === null) {
      if (typeof notify === "function") notify(`ODD not found: "${raw}"`, "error");
      return;
    }
    await runOddFallback(ctx, await oddMenuListing(groups, mainRoot, listed));
    return;
  }

  const helpers = await filesTuiHelpers();
  // Everything below runs INSIDE the overlay: the panel mounts at once, paints
  // its loading row, and the discovery lands asynchronously through applyGroups.
  let liveView = null;
  let liveGroups = null;
  let closed = false;
  let checkoutRoot = null;
  let mainRoot = null;
  let oddGeneration = 0;
  const appliedScope = { all: true };
  const beginOddLoad = () => (oddGeneration += 1);
  const oddLoadIsLatest = (generation) => generation === oddGeneration;

  const applyOddLoad = (generation, load) => {
    if (!oddLoadIsLatest(generation)) return;
    if (!load || !Array.isArray(load.groups)) return;
    liveGroups = oddWithOrigins(load.groups);
    const labelled = () => oddLabelledGroups(liveGroups) ?? liveGroups;
    if (load.scope === null || load.scope === undefined) {
      if (liveView && typeof liveView.applyGroups === "function") liveView.applyGroups(labelled());
      return;
    }
    appliedScope.all = load.scope.all === true;
    if (liveView && typeof liveView.applyGroups === "function") {
      liveView.applyGroups(labelled(), { all: appliedScope.all });
    }
  };

  const oddRequestedScope = () => {
    if (liveView && typeof liveView.requestedAll === "function") {
      try {
        const asked = liveView.requestedAll();
        if (asked === true || asked === false) return asked;
      } catch {
        // Fall back to the applied scope.
      }
    }
    return appliedScope.all;
  };

  const registeredRootsNow = () => filesSessionWorktreeRoots(ctx);

  const oddRankedMain = async (generation, groups, fallbackMain) => {
    const root = oddMainRoot(groups, fallbackMain);
    const ranked = await oddDocsOrdered(root);
    if (!oddLoadIsLatest(generation)) return null;
    if (!ranked || ranked.ok !== true || !Array.isArray(ranked.docs)) return groups;
    return oddGroupsWithRankedMain(groups, ranked.docs);
  };

  let closeOverlay = null;
  try {
    await ctx.ui.custom(
      (hostTui, theme, _keybindings, done) => {
        closeOverlay = () => {
          try {
            if (typeof done === "function") done(null);
          } catch {
            // A settled overlay is not a failed command.
          }
        };
        const closedText = new Map();
        if (request.kind === "closed") closedText.set(path.resolve(request.resolved), request.text);
        const view = createOddView({
          groups: [],
          docs: [],
          initialDoc:
            request.kind === "path" || request.kind === "closed"
              ? request.missing === true
                ? null
                : request.resolved
              : request.kind === "name"
                ? request.name
                : null,
          loading: true,
          initialAll: true,
          checkoutName: path.basename(cwd),
          openExternal: (target) => openExternalSuspended(hostTui, target, { openExternal }),
          loadDoc: async (doc) => {
            const location = doc && (doc.path || doc.docPath);
            if (typeof location === "string") {
              const text = closedText.get(path.resolve(location));
              if (typeof text === "string") return { ok: true, text };
            }
            const read = await readOddDocAsync(doc);
            if (read.ok === true) return read;
            // A path that is actually available (e.g. a shared-odd symlink
            // whose target exists under the primary) is read normally above;
            // never git-show a path that can be read from disk.
            const missing =
              read.ok === false &&
              typeof read.error === "string" &&
              /(?:ENOENT|no such file)/i.test(read.error);
            if (!missing) return read;
            // Deleted between listing and read (or its worktree root is
            // gone): read the branch/HEAD blob without switching branches.
            const blob = await oddGitObjectText(doc, [mainRoot, checkoutRoot, cwd]);
            if (blob !== null) return { ok: true, text: blob };
            // Never committed / branch deleted: gone, never a raw path error.
            // The view drops the row on reload (or shows its neutral state).
            return { ok: false, error: "gone", gone: true };
          },
          onToggleAll: (all) => {
            const scope = all === true;
            const generation = beginOddLoad();
            const load = async () => {
              if (checkoutRoot === null) checkoutRoot = await oddSessionCheckoutRootAsync(cwd);
              if (checkoutRoot === null) return false;
              const next = oddWithClosedGroup(
                await oddGroupsFor(checkoutRoot, scope ? undefined : registeredRootsNow(), scope),
                request,
              );
              if (!oddLoadIsLatest(generation)) return undefined;
              if (!Array.isArray(next)) return false;
              const groups =
                scope || liveGroups === null
                  ? next
                  : await oddRankedMain(generation, next, mainRoot);
              if (groups === null || !oddLoadIsLatest(generation)) return undefined;
              mainRoot = oddMainRoot(groups, mainRoot);
              applyOddLoad(generation, { groups, scope: { all: scope } });
              return true;
            };
            return load().catch(() => false);
          },
          reloadDocs: async () => {
            const generation = beginOddLoad();
            const scopeAll = oddRequestedScope();
            if (checkoutRoot === null) checkoutRoot = await oddSessionCheckoutRootAsync(cwd);
            if (checkoutRoot === null) return null;
            const next = oddWithClosedGroup(
              await oddGroupsFor(
                checkoutRoot,
                scopeAll ? undefined : registeredRootsNow(),
                scopeAll,
              ),
              request,
            );
            if (!oddLoadIsLatest(generation)) return oddReloadSuperseded();
            if (!Array.isArray(next)) return null;
            mainRoot = oddMainRoot(next, mainRoot);
            const flat = await oddDocsOrdered(mainRoot);
            if (!oddLoadIsLatest(generation)) return oddReloadSuperseded();
            if (flat && flat.ok === true) {
              applyOddLoad(generation, {
                groups: oddGroupsWithRankedMain(next, flat.docs),
                scope: { all: scopeAll },
              });
            }
            return flat;
          },
          helpers,
          theme,
          rowsAvailable: () => filesTerminalRows(hostTui),
          requestRender: () => {
            try {
              if (hostTui && typeof hostTui.requestRender === "function") hostTui.requestRender();
            } catch {
              // A repaint failure never breaks navigation.
            }
          },
          done: (result) => {
            closed = true;
            try {
              if (typeof done === "function") done(result);
            } catch {
              // A settled overlay is not a failed command.
            }
          },
        });
        liveView = view;

        // Discovery starts AFTER the overlay exists, so the first frame is
        // painted immediately with the loading state.
        const generation = beginOddLoad();
        (async () => {
          try {
            checkoutRoot = await oddSessionCheckoutRootAsync(cwd);
            if (closed || !oddLoadIsLatest(generation)) return;
            if (!checkoutRoot) {
              if (typeof notify === "function") notify(notGitRepositoryLine(cwd), "info");
              if (view && typeof view.setLoading === "function") view.setLoading(false);
              return;
            }
            const groups = oddWithClosedGroup(
              await oddGroupsFor(checkoutRoot, undefined, true),
              request,
            );
            if (closed || !oddLoadIsLatest(generation)) return;
            mainRoot = Array.isArray(groups)
              ? oddMainRoot(groups, null)
              : await oddPrincipalRootAsync(checkoutRoot);
            if (closed || !oddLoadIsLatest(generation)) return;
            const listed = Array.isArray(groups) ? oddListingFor(groups) : oddMainListing(mainRoot);
            let initialDoc = null;
            if (request.kind === "path" || request.kind === "closed") {
              const entry = oddListedEntry(listed, request.target, groups);
              if (entry === null && request.missing !== true) {
                if (typeof notify === "function") notify(`ODD not found: "${raw}"`, "error");
                if (typeof view.setLoading === "function") view.setLoading(false);
                return;
              }
              initialDoc = entry === null ? null : entry.path;
            } else if (request.kind === "name") {
              const known = oddListedName(listed, request.name);
              if (known === null) {
                if (typeof notify === "function") notify(`ODD not found: "${raw}"`, "error");
                if (typeof view.setLoading === "function") view.setLoading(false);
                return;
              }
              initialDoc = known;
            }
            if (
              request.kind === "none" &&
              Array.isArray(groups) &&
              listed.menu.length === 0 &&
              oddModelIsEmpty(groups)
            ) {
              if (typeof notify === "function") {
                notify("No odd documents under odd/tasks/ in this checkout.", "info");
              }
            }
            const firstGroups = Array.isArray(groups)
              ? oddWithClosedGroup(oddLabelledGroups(groups) ?? groups, request)
              : oddWithClosedGroup(
                  oddLabelledGroups(
                    oddMainListing(mainRoot).groups.length > 0
                      ? [
                          {
                            checkoutName: "main",
                            checkoutRoot: mainRoot,
                            isMain: true,
                            ref: "HEAD",
                            docs: oddMainListing(mainRoot).groups[0].entries.map((entry) => ({
                              name: entry.name,
                              docPath: entry.path,
                              mtimeMs: entry.mtimeMs,
                              label: entry.label,
                              ref: "HEAD",
                            })),
                          },
                        ]
                      : [],
                  ),
                  request,
                );
            applyOddLoad(generation, { groups: firstGroups, scope: { all: true } });
            if (initialDoc !== null && typeof view.focusDocument === "function") {
              view.focusDocument(initialDoc);
            }
            // The startup rank replaces main's cheap order on the live view; a
            // newer `a`/`r` generation supersedes it and drops it whole.
            const ranked = await oddDocsFor(mainRoot);
            if (closed || !oddLoadIsLatest(generation)) return;
            if (ranked && ranked.ok === true && Array.isArray(ranked.docs)) {
              const base = Array.isArray(groups) ? groups : liveGroups;
              if (Array.isArray(base)) {
                applyOddLoad(generation, {
                  groups: oddWithClosedGroup(oddGroupsWithRankedMain(base, ranked.docs), request),
                  scope: null,
                });
              } else if (typeof view.applyDocs === "function") {
                view.applyDocs(ranked.docs);
              }
            }
          } catch (err) {
            if (closed || !oddLoadIsLatest(generation)) return;
            if (typeof notify === "function") {
              const message = String((err && err.message) || err).split("\n")[0];
              notify(`odd: the documents could not be loaded: ${message}`, "error");
            }
            if (view && typeof view.setLoading === "function") view.setLoading(false);
          }
        })();
        return view;
      },
      {
        overlay: true,
        overlayOptions: { anchor: "center", width: "100%", maxHeight: "100%", margin: 0 },
      },
    );
  } catch {
    // A host that rejects the overlay degrades to the menu.
    const fallbackRoot = checkoutRoot ?? (await oddSessionCheckoutRootAsync(cwd));
    if (!fallbackRoot) {
      if (typeof notify === "function") notify(notGitRepositoryLine(cwd), "info");
      return;
    }
    const groups = await oddGroupsFor(fallbackRoot, undefined, true);
    const root = Array.isArray(groups)
      ? oddMainRoot(groups, null)
      : await oddPrincipalRootAsync(fallbackRoot);
    const listed = Array.isArray(groups) ? oddListingFor(groups) : oddMainListing(root);
    await runOddFallback(ctx, await oddMenuListing(groups, root, listed));
  }
  return closeOverlay;
}

// Open `/odd` focused on one ODD document path — the seam the workspace panel
// uses for its `o` key (follow-up). The command handler itself also accepts the
// absolute path as its argument.
export function openOddPanel(oddPath, ctx) {
  const context = ctx ?? lastOddContext;
  if (ctx) lastOddContext = ctx;
  return executeOdd(oddPath, context);
}

function registerOddCommand(pi) {
  if (typeof pi?.registerCommand !== "function") return;
  pi.registerCommand("odd", {
    description:
      "Read this checkout's odd documents: list on the left, styled markdown on the right; one optional target — an ODD name, or the absolute odd/tasks/*.md document of main or of any worktree with an ODD",
    handler: async (args, ctx) => {
      await executeOdd(args, ctx);
    },
  });
}

/** Bind `alt+o` to the same command path as `/odd`, no direct overlay duplicate. */
function bindOddShortcut(pi) {
  try {
    if (typeof pi?.registerShortcut !== "function") return;
    const handler = (...args) => {
      const ctx = args.length > 0 ? args[args.length - 1] : undefined;
      try {
        void executeOdd("", ctx);
      } catch {
        // A key never breaks the host.
      }
    };
    pi.registerShortcut("alt+o", {
      description: "Open the ODD panel: read this checkout's odd documents",
      handler,
    });
  } catch {
    // The key is a convenience; a host without shortcut support stays silent.
  }
}

// ---------------------------------------------------------------------------
// The session pieces and the two observation events (tool_result / message_end).
// ---------------------------------------------------------------------------
function registerOddPieces() {
  registerPiece("odd-worktree/odd/session_start", {
    id: "odd-session-boundary",
    priority: 10,
    run: (_event, ctx) => {
      restoreOddSession(ctx);
    },
  });
  registerPiece("odd-worktree/odd/session_shutdown", {
    id: "odd-session-teardown",
    priority: 10,
    run: () => {
      setOddSessionRefresh(null);
      replaceOddAssociated([]);
    },
  });
}

function registerOddEntry(pi) {
  oddSession = createOddSessionRecord();
  startOddSession(oddSession);
  try {
    registerOddCommand(pi);
    bindOddShortcut(pi);
    registerOddPieces();
    if (typeof pi?.on !== "function") return;
    pi.on("session_start", (event, ctx) => {
      if (ctx) lastOddContext = ctx;
      return runPieces("odd-worktree/odd/session_start", [event, ctx]);
    });
    pi.on("session_shutdown", (event, ctx) => {
      try {
        return runPieces("odd-worktree/odd/session_shutdown", [event, ctx]);
      } finally {
        setOddSessionRefresh(null);
        replaceOddAssociated([]);
      }
    });
    pi.on("tool_result", (event, ctx) => noteOddSessionTouch(event, ctx, pi));
    pi.on("message_end", (event, ctx) => {
      try {
        const message = event && typeof event === "object" ? event.message : null;
        if (!message || typeof message !== "object" || message.role !== "custom") return;
        if (message.customType !== "gentle-agents.result") return;
        if (syncOddAssociation(ctx) !== true) return;
        requestOddSessionRefresh();
      } catch {
        // A subagent report never breaks the host.
      }
    });
  } catch {
    // Whatever the host refused, every other entry of this package still loads.
  }
}

export default function oddExtension(pi) {
  // gentle-pi is a hard requirement: without it the whole package stays off.
  if (!requireGentlePi({ host: pi as never, argv: process.argv })) {
    warnMissingGentlePi(pi);
    return;
  }
  registerOddEntry(pi);
}

// Test seams and the rail-compatible surface, matching the source module's exports.
export function setOddTuiLoader(loader) {
  setFilesTuiLoader(loader);
}
export { oddAssociated, oddSession, setOddSessionRefresh };
