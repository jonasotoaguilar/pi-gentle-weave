/**
 * Pi extension entry point: wires the Pi-independent core into Pi 1.10.
 *
 * Event usage, per `docs/extensions.md` of the installed package:
 * - `session_start` / `session_shutdown`: bind or release the workspace runtime and lease.
 * - `tool_call`: primary-checkout write guard (argument-free block) and delegation interception
 *   (`event.input` mutation is honoured by Pi; no schema is modified).
 * - `tool_result` / `message_end`: capture and retain a finished delegation's changes and report the
 *   outcome in the tool result (or in the replacement background message), never in the parent tree.
 * - `before_agent_start`: additive, idempotent orchestrator prompt injection.
 * - `registerCommand`: `/workspace` (also `alt+e`) and the read-only `/workspace-status`.
 * - `registerTool`: `candidate_changes`, the codemode-only root parent's decision surface for a
 *   retained worker result (integrate / discard; it never commits), and `comments_audit`, the
 *   codemode-only repo-wide comment audit that writes a dated report and returns a short summary.
 *
 * Every hook is a no-op when the extension is disabled or the runtime could not be built, and no
 * path falls back silently to writing in the primary checkout.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createGentleShellAdapter, nativeDelegationMode } from "../lib/adapter/index.ts";
import {
  type AdoptionHostPort,
  adoptionScanDue,
  scanForAdoptedWorktrees,
} from "../lib/adoption.ts";
import type {
  PiBeforeAgentStartResult,
  PiContext,
  PiContextMessage,
  PiHost,
  PiNotice,
  PiSessionEntry,
  PiToolInfo,
  PiToolResultEvent,
} from "../lib/api.ts";
import { bashBranchSwitchTargets, bashPathMentions, bashWriteTargets } from "../lib/bash-writes.ts";
import { bootstrapSession } from "../lib/bootstrap.ts";
import { registerWorkspaceCommands } from "../lib/commands.ts";
import { resolveConfig } from "../lib/config-host.ts";
import { commentsAuditToolDefinition } from "../lib/content-quality/audit-tool.ts";
import { injectSkillIntoDelegationInput } from "../lib/content-quality/delegation-skill.ts";
import {
  createContentQualityState,
  resetContentQualityState,
} from "../lib/content-quality/feedback/state.ts";
import { contentQualityDeps } from "../lib/content-quality/host-deps.ts";
import {
  type ContentQualityConfig,
  type ContentQualityProfile,
  resolveProfile,
} from "../lib/content-quality/policy/profile.ts";
import { evaluateToolResult } from "../lib/content-quality/run.ts";
import {
  type ContentQualityToggleState,
  effectiveHooksEnabled,
  readContentQualityToggle,
  readGlobalContentQualityDefault,
} from "../lib/content-quality/toggle.ts";
import {
  attachNativeTaskId,
  correlateCompletion,
  delegationToolDescriptors,
  interceptDelegation,
  nativeTaskIdOfResult,
  retireStaleDelegations,
  rollbackRejectedLaunch,
} from "../lib/delegation.ts";
import { oddChildSession } from "../lib/extension-support/context.ts";
import { requireGentlePi, warnMissingGentlePi } from "../lib/gentle-pi-requirement.ts";
import { clearPrincipalBranchCache, primaryBranchFacts } from "../lib/git/branch-state.ts";
import {
  commitReminderText,
  commitRepoDir,
  isGitCommitCommand,
  readHeadCommitLines,
  shouldRemindCommit,
} from "../lib/git/commit-size.ts";
import { isIgnoredPath } from "../lib/git/status.ts";
import {
  evaluateWriteGuard,
  gitIgnoredTargets,
  isWriteCapableTool,
  PRIMARY_CLAIM_WORKTREE_ONLY_REASON,
  type PrimaryClaimGuard,
} from "../lib/guard.ts";
import { homeLease, releaseAllLeases, renewAllLeases } from "../lib/lease-set.ts";
import {
  type MergeCycleOutcome,
  maybeRunMergeCycle,
  type RunMergeCycleInput,
  releaseMergeCycle,
} from "../lib/merge-cycle.ts";
import { type OddWriteHostPort, routeOddWrite } from "../lib/odd-route.ts";
import {
  type PrimaryCheckoutSettlementInput,
  reconcileStalePrimaryClaim,
  releasePrimaryCheckout,
} from "../lib/primary-checkout.ts";
import { orchestratorInjection } from "../lib/prompt-host.ts";
import {
  acquirePrimaryClaim,
  getPrimaryClaim,
  isOwnerAlive,
  processStartMarker,
} from "../lib/registry/index.ts";
import { checkRequirements, type RequirementsResult } from "../lib/requirements.ts";
import { MANAGED_ROLES } from "../lib/roles/index.ts";
import type { RuntimeState } from "../lib/runtime.ts";
import { sessionIdentity } from "../lib/session/identity.ts";
import { registerActiveSession } from "../lib/session/register.ts";
import { errorMessage } from "../lib/shared/errors.ts";
import {
  hiddenSkillForPrompt,
  hiddenSkillNames,
  SUPERSEDED_SKILL_NAMES,
} from "../lib/skills/hidden-skills.ts";
import {
  type SkillFileScope,
  skillFileOwner,
  skillFileScopes,
  skillReadGuardReason,
  stripSkillReadLimits,
} from "../lib/skills/skill-files.ts";
import {
  entryForPath,
  globalRegistryFile,
  isSkillEnabled,
  isSkillHooksEnabled,
  listRegistryEntries,
  manifestsOfRegistry,
  parseRegistry,
  projectRegistryFile,
  readRegistryText,
  type SkillRegistryDocument,
  setSkillFlag,
  updateSkillRegistries,
} from "../lib/skills/skill-registry.ts";
import {
  createTriggerSession,
  freshSkills,
  manifestFileIn,
  noteBashCall,
  noteBashCommand,
  notePrompt,
  noteReadFirstCall,
  noteSkillRead,
  noteToolCall,
  noteToolResult,
  noteUserInput,
  parseTriggersManifest,
  readManifestDefault,
  reminderText,
  type SkillEntry,
  setSkills,
  type TriggerSession,
} from "../lib/skills/skill-triggers.ts";
import { registerSkillsCommand } from "../lib/skills/skills-command.ts";
import { candidateChangesToolDefinition } from "../lib/tool-reconcile.ts";

export interface ExtensionOptions {
  /** Durable state directory; defaults to the registry state dir (`PI_WORKSPACES_STATE_DIR`). */
  stateDir?: string;
  /**
   * Test seam: replace the detached startup merge cycle. Production leaves it unset and runs
   * maybeRunMergeCycle; tests use a controlled promise to prove shutdown/close never waits on it.
   */
  mergeCycle?: (input: RunMergeCycleInput) => Promise<MergeCycleOutcome | null>;
  /**
   * Periodic auto-refresh cadence in milliseconds while a session is open; defaults to
   * {@link DEFAULT_MERGE_CYCLE_AUTO_REFRESH_INTERVAL_MS}. The per-project TTL in the merge
   * cycle still gates real fetch/fast-forward work, so a short interval is safe in tests.
   * A non-positive value disables the timer.
   */
  mergeCycleAutoRefreshIntervalMs?: number;
}

/**
 * How often an open session re-asks the merge cycle to fetch (non-forced): one minute, so
 * the cycle's five-minute per-project TTL gates the actual git work while a PR merged on the
 * remote still lands on local main without a new session or a manual pull.
 */
const DEFAULT_MERGE_CYCLE_AUTO_REFRESH_INTERVAL_MS = 60_000;

export interface InstalledExtension {
  /** Current runtime object, or null while disabled or before `session_start`. */
  state(): RuntimeState | null;
  /** Release the lease and close the registry, as `session_shutdown` does. */
  close(): Promise<void>;
}

/**
 * Sync EXISTING registry entries for the superseded skills with this turn's name toggle:
 * matched by name regardless of path, each entry is persisted `enabled: false`
 * while it is the hidden one and restored to `enabled: true` while it is visible, via
 * {@link setSkillFlag} (which refuses missing/invalid files and absent entries, so no
 * registry file is ever created here). Our own entry is never toggled, so a manual
 * disable of our skill survives; other entries are never touched. A successful sync also
 * updates the passed document in place, so callers holding it (the primary refresh) see
 * the new flags without re-reading the file.
 */
function syncSupersededRegistryFlags(
  registries: readonly { file: string; doc: SkillRegistryDocument | null }[],
  hiddenNames: ReadonlySet<string>,
): void {
  try {
    const supersededNames = new Set<string>(SUPERSEDED_SKILL_NAMES);
    for (const { file, doc } of registries) {
      for (const raw of Object.values(doc ?? {})) {
        if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
        const entry = raw as Record<string, unknown>;
        if (typeof entry.name !== "string" || !supersededNames.has(entry.name)) continue;
        const wantedEnabled = !hiddenNames.has(entry.name);
        if (typeof entry.enabled !== "boolean" || entry.enabled === wantedEnabled) continue;
        if (typeof entry.path !== "string" || entry.path.length === 0) continue;
        if (setSkillFlag(file, entry.path, "enabled", wantedEnabled)) {
          entry.enabled = wantedEnabled;
        }
      }
    }
  } catch {
    // Entry sync is advisory; a failure here never breaks the turn.
  }
}

/** Install the extension on a Pi host (the real `ExtensionAPI` or a fake in tests). */
export function install(host: PiHost, options: ExtensionOptions = {}): InstalledExtension {
  let state: RuntimeState | null = null;
  let triggerSession: TriggerSession | null = null;
  let commitReminderFired = false;
  const contentQualityState = createContentQualityState();
  let contentQualityProfile: ContentQualityProfile | null = null;
  // Hooks toggle cache: the resolved config plus the per-repo marker,
  // resolved at session_start for the session cwd and updated in place by
  // `/content-quality`, so the running session sees a toggle at once (the
  // marker is re-read only when a tool result arrives from a different cwd).
  let contentQualityConfig: ContentQualityConfig | null = null;
  let contentQualityPackageEnabled = false;
  let contentQualityMarker: ContentQualityToggleState = "never";
  let contentQualityGlobalDefault: boolean | null = null;
  let contentQualityCwd = "";
  // The last host-loaded skill list `before_agent_start` observed, so `/skills`
  // can refresh both registries from it before loading (skills-panel-redesign S4).
  let lastLoadedSkills: unknown = null;
  // Where the previous turn's idle-completion scan stopped in the entry list, for the state
  // it scanned. A resumed or branch-switched list whose checkpoint entry no longer sits at
  // that index restarts from zero; the (bounded) processed set on the state still decides
  // which already-seen completions are skipped on that rescan.
  let idleScanCheckpoint: {
    state: RuntimeState;
    index: number;
    lastEntryId: string | null;
  } | null = null;
  let skillScopes: SkillFileScope[] = [];
  const runMergeCycle = options.mergeCycle ?? maybeRunMergeCycle;
  let mergeCycleTimer: ReturnType<typeof setInterval> | null = null;

  function emit(ctx: PiContext, notices: readonly PiNotice[]): void {
    for (const notice of notices) ctx.ui.notify(notice.message, notice.kind);
  }

  function notifyOnce(ctx: PiContext, key: string, notice: PiNotice): void {
    if (state === null || state.notified.has(key)) return;
    state.notified.add(key);
    ctx.ui.notify(notice.message, notice.kind);
  }

  /** Tool inventory, read tolerantly: a throwing host inventory is an empty one, never a crash. */
  function safeTools(): readonly PiToolInfo[] {
    try {
      const tools = host.getAllTools();
      return Array.isArray(tools) ? tools : [];
    } catch {
      return [];
    }
  }

  /**
   * Whether this is a delegated child session: children skip the registry refresh, the
   * prompt-phase skill hooks and workspace routing/guards, but still run the non-prompt
   * skill hooks (pretool/read/posttool) and sync existing superseded entries' `enabled`
   * flags (see {@link hideSupersededSkills} and {@link refreshChildSkillTriggers}).
   */
  function isChildSession(): boolean {
    try {
      return oddChildSession();
    } catch {
      return false;
    }
  }

  /**
   * The parent project cwd whose project skills registry a delegated child reads: children
   * use the PARENT's registry, not their own — even when delegated into another worktree.
   * Resolution prefers the parent workspace record (`workspace.parentWorkspaceId` ->
   * `registry.workspaces.get(parentId).path` for the binding's managed/missing workspace),
   * falls back to the repository primary path when there is no parent workspace record
   * (the child shares the parent's cwd, or the parent was the primary checkout), and only
   * then to the given cwd.
   */
  function parentProjectCwd(cwd: string): string {
    try {
      const current = state;
      if (current !== null) {
        const workspace =
          current.binding.kind === "managed" || current.binding.kind === "missing"
            ? current.binding.workspace
            : null;
        const parentId = workspace?.parentWorkspaceId ?? null;
        if (parentId !== null && current.registry !== null) {
          const parent = current.registry.workspaces.get(parentId);
          if (parent !== null && typeof parent.path === "string" && parent.path !== "") {
            return parent.path;
          }
        }
        const primaryPath = current.repository?.primaryPath;
        if (typeof primaryPath === "string" && primaryPath !== "") return primaryPath;
      }
    } catch {
      // Fall through to the given cwd below.
    }
    return cwd;
  }

  /**
   * Name-only skill hiding for sessions without the enabled primary path: when our
   * `pr-strategy` skill is present, clone both superseded skills with
   * `disableModelInvocation` so they leave the agent context. Runs without a trigger
   * session and skips the registry refresh, but still syncs EXISTING registry entries
   * for the superseded skills (by name) to this turn's toggle — `enabled: false` while
   * hidden, `enabled: true` while visible — reading the on-disk documents so no registry
   * file is ever created here (a missing/invalid file simply has nothing to sync).
   */
  function hideSupersededSkills(
    rawSkills: unknown,
    systemPromptOptions: { skills?: unknown } | undefined,
    cwd?: string,
  ): void {
    try {
      if (!Array.isArray(rawSkills) || systemPromptOptions === undefined) return;
      const registries: Array<{
        file: string;
        doc: ReturnType<typeof parseRegistry>;
      }> =
        typeof cwd === "string" && cwd.length > 0
          ? [globalRegistryFile(), projectRegistryFile(parentProjectCwd(cwd))].map((file) => ({
              file,
              doc: parseRegistry(readRegistryText(file)),
            }))
          : [];
      // An emptied catalog (Gentle hides it in package children) must not flip the toggle
      // back on: derive the hidden set from the host list AND the existing registry entries
      // that are actually installed (available and not disabled) — a retained stale or
      // unavailable row never counts as a loaded skill.
      const registrySkills = registries.flatMap(({ doc }) =>
        listRegistryEntries(doc)
          .filter((entry) => entry.available === true && entry.enabled !== false)
          .map((entry) => ({ name: entry.name })),
      );
      const hiddenNames = hiddenSkillNames([...rawSkills, ...registrySkills]);
      if (registries.length > 0) syncSupersededRegistryFlags(registries, hiddenNames);
      if (hiddenNames.size === 0) return;
      systemPromptOptions.skills = rawSkills.map((skill) =>
        typeof skill?.name === "string" && hiddenNames.has(skill.name)
          ? hiddenSkillForPrompt(skill)
          : skill,
      );
    } catch {
      // Hiding is advisory; a failure here never breaks the turn.
    }
  }

  /**
   * Steer a settled-skill reminder into the run and show it apart in the TUI: prompt and posttool
   * hooks get a visible activation line naming the hook kind and skill(s) (pretool stays a tool
   * block reason). A host rejection never breaks the handler.
   */
  function sendSkillHookReminders(
    reminders: Parameters<typeof reminderText>[0],
    trigger: "prompt" | "posttool",
  ): void {
    if (reminders.length === 0) return;
    try {
      const text = reminderText(reminders);
      if (text === "") return;
      const header = `Skill hook \u00b7 ${trigger}`;
      host.sendMessage(
        { customType: "pi-workspaces.skill-hook", content: `${header}\n${text}`, display: true },
        { deliverAs: "steer" },
      );
    } catch {
      // A skill-hook reminder is advisory only; it must never break the run.
    }
  }

  /** One string field of a tool input, or undefined when the input carries none. */
  function inputString(input: unknown, key: string): string | undefined {
    if (typeof input !== "object" || input === null) return undefined;
    const value = (input as Record<string, unknown>)[key];
    return typeof value === "string" ? value : undefined;
  }

  /**
   * Skill pretool rules for one tool call (shared by primary and child sessions): the bash
   * skill-read guard and the before-phase trigger rules. A match refuses this one call with
   * the reminder as the reason and settles the skill, so the next matching call is allowed
   * through. Fail-open: any failure returns undefined and the call proceeds.
   */
  function skillPretoolBlock(
    event: { toolName: string; input: unknown },
    ctx: PiContext,
  ): { block: true; reason: string } | undefined {
    try {
      if (triggerSession === null) return undefined;
      // readFirst gate: every tool name, including nested codemode calls delivered
      // with their real toolName. Refuses without settling, so a repeat call is
      // refused again until SKILL.md was read (unlike pretool, which settles).
      const gated = noteReadFirstCall(triggerSession, event.toolName);
      if (gated.length > 0) {
        const text = reminderText(gated);
        if (text !== "") return { block: true, reason: text };
      }
      let reminders: ReturnType<typeof noteBashCall> = [];
      if (event.toolName === "bash") {
        const command = inputString(event.input, "command");
        if (command !== undefined) {
          for (const mention of bashPathMentions(command, ctx.cwd)) {
            const owner = skillFileOwner(mention, ctx.cwd, skillScopes);
            if (owner !== null) return { block: true, reason: skillReadGuardReason(owner) };
          }
          reminders = noteBashCall(triggerSession, command);
        }
      } else if (
        event.toolName === "read" ||
        event.toolName === "write" ||
        event.toolName === "edit"
      ) {
        const toolPath = inputString(event.input, "path");
        if (toolPath !== undefined) {
          if (event.toolName === "read") {
            stripSkillReadLimits(event.input, toolPath, ctx.cwd, skillScopes);
          }
          reminders = noteToolCall(triggerSession, event.toolName, toolPath, ctx.cwd);
        }
      }
      if (reminders.length > 0) {
        const text = reminderText(reminders);
        if (text !== "") return { block: true, reason: text };
      }
    } catch {
      // A pretool failure falls through to the normal handling below.
    }
    return undefined;
  }

  /**
   * Skill posttool rules for one finished tool call (shared by primary and child sessions):
   * a successful read of a skill's SKILL.md settles it silently, then after-phase rules steer
   * a reminder (they never block). Fail-open throughout.
   */
  function skillPosttool(
    event: { toolName: string; input: unknown; isError?: boolean },
    ctx: PiContext,
  ): void {
    try {
      if (triggerSession === null) return;
      if (event.toolName === "read" && event.isError !== true) {
        const readPath = inputString(event.input, "path");
        if (readPath !== undefined) noteSkillRead(triggerSession, readPath, ctx.cwd);
      }
      if (event.toolName === "bash") {
        const command = inputString(event.input, "command");
        if (command !== undefined) {
          sendSkillHookReminders(noteBashCommand(triggerSession, command), "posttool");
        }
      } else if (
        event.toolName === "read" ||
        event.toolName === "write" ||
        event.toolName === "edit"
      ) {
        const toolPath = inputString(event.input, "path");
        if (toolPath !== undefined) {
          sendSkillHookReminders(
            noteToolResult(triggerSession, event.toolName, toolPath, ctx.cwd),
            "posttool",
          );
        }
      }
    } catch {
      // Posttool reminders are advisory; the tool result handling proceeds regardless.
    }
  }

  /**
   * Content Quality feedback for one finished write-family tool call (shared by primary and
   * child sessions): evaluate only the successful hunk and steer at most one non-blocking
   * message, through the same channel as the commit-size reminder. Gated on the profile cached
   * at session start (null while the package is disabled or inactive). Fail-open throughout:
   * any failure leaves the tool result untouched.
   */
  /** Rebuild the cached profile from the session config + marker (hooks gate only, T13). */
  function refreshContentQualityProfile(): void {
    if (contentQualityConfig === null || !contentQualityPackageEnabled) {
      contentQualityProfile = null;
      return;
    }
    contentQualityGlobalDefault = readGlobalContentQualityDefault();
    const effective = effectiveHooksEnabled({
      marker: contentQualityMarker,
      configEnabled: contentQualityConfig.enabled,
      globalDefault: contentQualityGlobalDefault,
    });
    contentQualityProfile = resolveProfile({ ...contentQualityConfig, enabled: effective });
  }

  /** `contentQuality.enabled` in a settings file, or undefined when absent/unreadable/not a boolean. */
  function settingsContentQualityEnabled(file: string): boolean | undefined {
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as {
        piWorkspaces?: { contentQuality?: { enabled?: unknown } };
      };
      const value = parsed?.piWorkspaces?.contentQuality?.enabled;
      return typeof value === "boolean" ? value : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Resolved hooks config + its layer source, for the `/content-quality`
   * status line. The source names the layer that actually applied: Pi's
   * merged settings (`host.getSettings()`) already ignore an untrusted
   * project's settings, so a project value present only on disk must not
   * be credited when the host verdict says untrusted — and when no verdict
   * is exposed, attribution falls back to whichever layer's value equals
   * the effective merged value.
   */
  function contentQualityInfoFor(
    cwd: string,
    projectTrusted?: boolean,
  ): {
    configEnabled: boolean;
    configSource: string;
  } {
    try {
      const config = resolveConfig(host.getSettings());
      const enabled = config.contentQuality.enabled;
      const project =
        settingsContentQualityEnabled(join(cwd, ".pi", "settings.json")) ??
        settingsContentQualityEnabled(join(cwd, ".gentle-shell", "settings.json"));
      const agentDir = process.env.PI_CODING_AGENT_DIR?.trim();
      const home = process.env.HOME ?? "";
      const globalFile =
        agentDir !== undefined && agentDir !== ""
          ? join(agentDir, "settings.json")
          : home === ""
            ? null
            : join(home, ".pi", "agent", "settings.json");
      const global = globalFile !== null ? settingsContentQualityEnabled(globalFile) : undefined;
      if (projectTrusted === false) {
        // Project settings were ignored: the global layer (or the default)
        // is what applied, whatever the untrusted file says.
        return {
          configEnabled: enabled,
          configSource: global !== undefined ? "global config" : enabled ? "config" : "default off",
        };
      }
      if (projectTrusted === true) {
        if (project !== undefined)
          return { configEnabled: enabled, configSource: "project config" };
        if (global !== undefined) return { configEnabled: enabled, configSource: "global config" };
      } else {
        if (project !== undefined && project === enabled)
          return { configEnabled: enabled, configSource: "project config" };
        if (global !== undefined && global === enabled)
          return { configEnabled: enabled, configSource: "global config" };
      }
      return { configEnabled: enabled, configSource: enabled ? "config" : "default off" };
    } catch {
      return { configEnabled: false, configSource: "default off" };
    }
  }

  /** Cached profile refreshed on cwd change; returns the active profile only. */
  async function activeContentQualityProfile(cwd: string): Promise<ContentQualityProfile | null> {
    if (cwd !== contentQualityCwd) {
      contentQualityCwd = cwd;
      try {
        contentQualityMarker = (await readContentQualityToggle(cwd)).state;
      } catch {
        contentQualityMarker = "never";
      }
      refreshContentQualityProfile();
    }
    const profile = contentQualityProfile;
    return profile !== null && profile.enabled ? profile : null;
  }

  /**
   * Ensure a worker delegation prompt lists the content-quality skill while its hooks are active.
   * Runs after delegation interception so the intercepted prompt path rewrite cannot replace the
   * skill's absolute path; fail-open like every other content-quality hook.
   */
  async function applyContentQualityDelegationSkill(
    event: { toolName: string; input: unknown },
    ctx: PiContext,
  ): Promise<void> {
    try {
      if (state === null) return;
      if ((await activeContentQualityProfile(ctx.cwd)) === null) return;
      const skillPath = resolve(
        dirname(fileURLToPath(import.meta.url)),
        "..",
        "skills",
        "content-quality",
        "SKILL.md",
      );
      if (!existsSync(skillPath)) return;
      const current = state;
      injectSkillIntoDelegationInput({
        toolName: event.toolName,
        toolInput: event.input,
        isWorkerAgent: (agent) => MANAGED_ROLES.includes(current.adapter.classify({ agent })),
        skillPath,
      });
    } catch {
      // Content Quality skill injection is advisory; a failure never alters the delegation.
    }
  }

  async function applyContentQualityFeedback(
    event: PiToolResultEvent,
    ctx: PiContext,
  ): Promise<void> {
    try {
      const profile = await activeContentQualityProfile(ctx.cwd);
      if (profile === null) return;
      if (!isWriteCapableTool(event.toolName)) return;
      if (event.isError === true) return;
      const plan = evaluateToolResult(
        {
          toolName: event.toolName,
          input: event.input,
          isError: event.isError,
          toolCallId: event.toolCallId,
        },
        contentQualityState,
        profile,
        contentQualityDeps(ctx.cwd),
      );
      if (plan.message === null) return;
      host.sendMessage(
        {
          customType: "pi-workspaces.content-quality",
          content: plan.message,
          display: false,
        },
        { deliverAs: "steer" },
      );
    } catch {
      // Content Quality feedback is advisory; a failure never alters the tool result.
    }
  }

  /**
   * Refresh the trigger session for a delegated child session, read-only. Gentle Shell empties
   * `event.systemPromptOptions.skills` for package children and handler order is unknown, so
   * the skill set is built from the host list when present AND from the EXISTING registry
   * documents (global + the PARENT workspace's project registry via {@link parentProjectCwd},
   * never the child's own cwd when a parent cwd is known): `manifestsOfRegistry` derives the manifests
   * and `listRegistryEntries`/`entryForPath` provide name/filePath/baseDir entries. No registry
   * file is ever created or rewritten here and `updateSkillRegistries` never runs in a child
   * (the superseded flag sync in {@link hideSupersededSkills} is the only child write). A
   * skill with no registry entry falls back to its on-disk `hooks/triggers.json` manifest.
   * Hidden (by name, over host + registry names combined) and effectively
   * disabled/unavailable/hooks-disabled names are pruned from the trigger session.
   */
  function refreshChildSkillTriggers(rawSkills: unknown, cwd: string): void {
    try {
      if (triggerSession === null) return;
      const globalDoc = parseRegistry(readRegistryText(globalRegistryFile()));
      const projectDoc = parseRegistry(
        readRegistryText(projectRegistryFile(parentProjectCwd(cwd))),
      );
      const documents = [globalDoc, projectDoc];
      const globalEntries = listRegistryEntries(globalDoc);
      const projectOnlyEntries = listRegistryEntries(projectDoc).filter(
        (candidate) => entryForPath(globalDoc, candidate.path) === null,
      );
      const registrySkills: SkillEntry[] = [...globalEntries, ...projectOnlyEntries].map(
        (entry) => ({ name: entry.name, filePath: entry.path, baseDir: dirname(entry.path) }),
      );
      const hostSkills: SkillEntry[] = [];
      const hostHiddenNames = new Set<string>();
      if (Array.isArray(rawSkills)) {
        for (const raw of rawSkills) {
          if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
          const skill = raw as Record<string, unknown>;
          if (typeof skill.name !== "string" || skill.name === "") continue;
          if (skill.disableModelInvocation === true) {
            hostHiddenNames.add(skill.name);
            continue;
          }
          if (typeof skill.filePath !== "string" || skill.filePath === "") continue;
          hostSkills.push({
            name: skill.name,
            filePath: skill.filePath,
            baseDir:
              typeof skill.baseDir === "string" && skill.baseDir !== ""
                ? skill.baseDir
                : dirname(skill.filePath),
          });
        }
      }
      const loadedRegistrySkills = registrySkills.filter((skill) => {
        const entry =
          entryForPath(globalDoc, skill.filePath) ?? entryForPath(projectDoc, skill.filePath);
        return entry !== null && entry.available === true && entry.enabled !== false;
      });
      const hiddenNames = hiddenSkillNames([...hostSkills, ...loadedRegistrySkills]);
      const owningEntry = (filePath: string) =>
        entryForPath(globalDoc, filePath) ?? entryForPath(projectDoc, filePath);
      const isInactive = (entry: ReturnType<typeof entryForPath>, filePath: string): boolean =>
        entry !== null &&
        (!isSkillEnabled(documents, filePath) ||
          entry.available !== true ||
          !isSkillHooksEnabled(documents, filePath));
      const active: SkillEntry[] = [];
      const activeNames = new Set<string>();
      const inactiveNames = new Set<string>([...hiddenNames, ...hostHiddenNames]);
      for (const skill of hostSkills) {
        if (
          hiddenNames.has(skill.name) ||
          isInactive(owningEntry(skill.filePath), skill.filePath)
        ) {
          inactiveNames.add(skill.name);
          continue;
        }
        active.push(skill);
        activeNames.add(skill.name);
      }
      for (const entry of [...globalEntries, ...projectOnlyEntries]) {
        if (activeNames.has(entry.name)) continue;
        if (
          hostHiddenNames.has(entry.name) ||
          hiddenNames.has(entry.name) ||
          isInactive(entry, entry.path)
        ) {
          inactiveNames.add(entry.name);
          continue;
        }
        active.push({ name: entry.name, filePath: entry.path, baseDir: dirname(entry.path) });
        activeNames.add(entry.name);
      }
      for (const name of inactiveNames) {
        if (activeNames.has(name)) continue;
        triggerSession.pending.delete(name);
        triggerSession.settled.delete(name);
        triggerSession.known.delete(name);
      }
      skillScopes = skillFileScopes(active);
      if (freshSkills(triggerSession, active).length === 0) return;
      const manifests = manifestsOfRegistry(documents);
      for (const name of hiddenNames) delete manifests[name];
      for (const skill of active) {
        if (Object.hasOwn(manifests, skill.name)) continue;
        // A registry entry governs its skill; only a skill with no entry at all
        // (the parent never refreshed it) falls back to its on-disk manifest.
        if (owningEntry(skill.filePath) !== null) continue;
        const disk = parseTriggersManifest(readManifestDefault(manifestFileIn(skill.baseDir)));
        if (disk !== null && disk.enabled !== false) manifests[skill.name] = disk;
      }
      setSkills(triggerSession, active, { manifests });
    } catch {
      // Child skill hooks are advisory; the prompt/catalog behavior above already stands.
    }
  }

  /** Whether the recorded verdict puts this session in degraded mode. */
  function degraded(): boolean {
    return state?.requirements?.degraded === true;
  }

  /**
   * Re-probe Gentle Shell: the adapter's tool inventory can change between turns as
   * extensions load or unload, so the verdict is refreshed here and at session_start.
   * A missing Gentle Shell warns exactly once per session through the notice port.
   */
  function warnGentleShellMissing(ctx: PiContext, result: RequirementsResult): void {
    const missing = result.missing.length === 0 ? "" : ` Missing: ${result.missing.join(", ")}.`;
    notifyOnce(ctx, "gentle-shell-missing", {
      kind: "warning",
      message:
        "pi-workspaces: Gentle Shell was not detected; worktree registration and the agent-status panel are unavailable, so the ODD route and adoption are skipped and writes on the primary checkout's principal branch stay blocked. Install Gentle Shell or run Pi through the Gentle Shell launcher." +
        missing,
    });
  }

  function refreshRequirements(ctx: PiContext): RequirementsResult | null {
    if (state === null) return null;
    const result = checkRequirements({ host, config: state.config });
    state.requirements = result;
    state.adapter.discover(delegationToolDescriptors(safeTools()));
    if (result.degraded) warnGentleShellMissing(ctx, result);
    return result;
  }

  /** Renew every held writer lease; a lost lease drops only its entry and disables writes behind it. */
  function renewLease(ctx: PiContext): void {
    if (state === null || state.registry === null || state.leases.size === 0) return;
    const result = renewAllLeases(state);
    for (const lost of result.lost) {
      notifyOnce(ctx, `lease-lost:${lost.lease.workspaceId}`, {
        kind: "error",
        message: `pi-workspaces: the writer lease was lost or fenced (${lost.reason}). Write-capable tools are blocked; another session may own this workspace.`,
      });
    }
  }

  /** Stop the periodic auto-refresh timer, if one is running for the closing session. */
  function stopMergeCycleTimer(): void {
    if (mergeCycleTimer !== null) {
      clearInterval(mergeCycleTimer);
      mergeCycleTimer = null;
    }
  }

  /** Settlement input for the primary-checkout lifecycle, or null without a repository/registry. */
  function primarySettlementInput(forState: RuntimeState): PrimaryCheckoutSettlementInput | null {
    if (forState.registry === null || forState.repository === null) return null;
    return {
      repositoryId: forState.repository.id,
      primaryPath: forState.repository.primaryPath,
      sessionId: forState.sessionId,
      dbPath: forState.registry.dbPath,
      config: forState.config,
    };
  }

  /** Surface a failed return-to-principal switch; success stays silent. */
  function notifyPrimarySettlement(ctx: PiContext, outcome: { notice: string | null }): void {
    if (outcome.notice !== null) ctx.ui.notify(outcome.notice, "warning");
  }

  /**
   * Release this session's primary-checkout claim and return the checkout to the principal
   * branch. The helper owns the safety invariants: a non-owner releases nothing and
   * switches nothing, and the switch is a normal `git switch`, never forced.
   */
  async function settlePrimaryCheckout(
    forState: RuntimeState,
    ctx: PiContext | undefined,
  ): Promise<void> {
    const input = primarySettlementInput(forState);
    if (input === null) return;
    try {
      const outcome = await releasePrimaryCheckout(input);
      if (ctx !== undefined) notifyPrimarySettlement(ctx, outcome);
    } catch {
      // Settlement is advisory at the lifecycle edges; never block shutdown or routing on it.
    }
  }

  function closeState(): void {
    const closing = state;
    if (closing === null) return;
    stopMergeCycleTimer();
    // Clear the active state first: the detached startup cycle checks against this reference and
    // turns its completion and notification into a no-op once the session is closed.
    state = null;
    triggerSession = null;
    commitReminderFired = false;
    resetContentQualityState(contentQualityState);
    contentQualityProfile = null;
    contentQualityConfig = null;
    contentQualityPackageEnabled = false;
    contentQualityMarker = "never";
    contentQualityGlobalDefault = null;
    contentQualityCwd = "";
    lastLoadedSkills = null;
    skillScopes = [];
    // A session that started outside Git joins every registered project's window too, so its
    // release runs even with no repository of its own.
    releaseMergeCycle(closing.repository?.primaryPath ?? "", closing.sessionId);
    // releaseAllLeases reports failures instead of throwing: a fenced or already released
    // lease must not throw during shutdown.
    releaseAllLeases(closing);
    closing.registry?.close();
  }

  host.on("session_start", async (_event, ctx) => {
    closeState();
    clearPrincipalBranchCache();
    const config = resolveConfig(host.getSettings());
    contentQualityConfig = config.contentQuality;
    contentQualityPackageEnabled = config.enabled;
    contentQualityCwd = typeof ctx.cwd === "string" ? ctx.cwd : "";
    try {
      contentQualityMarker = (
        await readContentQualityToggle(contentQualityCwd === "" ? process.cwd() : contentQualityCwd)
      ).state;
    } catch {
      contentQualityMarker = "never";
    }
    refreshContentQualityProfile();
    if (!config.enabled) return;
    triggerSession = createTriggerSession();
    commitReminderFired = false;
    resetContentQualityState(contentQualityState);

    const adapter = createGentleShellAdapter();
    adapter.discover(delegationToolDescriptors(safeTools()));
    try {
      const boot = await bootstrapSession({
        ctx,
        config,
        adapter,
        settings: host.getSettings(),
        host,
        ...(options.stateDir === undefined ? {} : { stateDir: options.stateDir }),
      });
      state = boot.state;
      if (boot.state.registry !== null) {
        retireStaleDelegations(boot.state.registry);
      }
      emit(ctx, boot.notices);
      // Stale primary-claim reconciliation: a dead owner's claim is reclaimed (returning
      // its leftover branch to the principal when possible), and this session's own claim is
      // dropped when the human already returned the checkout to the principal branch. A live
      // other session's claim is left untouched by the helper.
      const settlementInput = primarySettlementInput(state);
      if (settlementInput !== null) {
        try {
          const outcome = await reconcileStalePrimaryClaim(settlementInput);
          notifyPrimarySettlement(ctx, outcome);
        } catch {
          // Reconciliation is advisory; a failure here never blocks the session start.
        }
      }
      // Bootstrap already probed and recorded the verdict on state; warn once here,
      // through the same once-per-session notice port as the before_agent_start re-probe.
      if (state.requirements?.degraded === true) {
        warnGentleShellMissing(ctx, state.requirements);
      }
      // One shared check per project: fast-forward the base when it is clean, and retire the
      // worktrees whose work already landed. It is detached on purpose: awaiting it here made every
      // session start (and /resume) wait on a git pass per worktree. Deferred to the next tick so
      // the session start resolves first, and skipped when this state was replaced or closed.
      // Shutdown and /resume also never wait for it: closing clears the state reference, so its
      // late outcome and notification become no-ops.
      const booted = state;
      setImmediate(() => {
        if (state !== booted) return;
        runMergeCycle({ state: booted, force: true, fetch: true })
          .then((outcome) => {
            if (state !== booted) return;
            notifyMergeCycle(booted, outcome, (message) => ctx.ui.notify(message, "info"));
          })
          .catch(() => undefined);
      });
      // Periodic auto-refresh: while this session stays open, re-ask the cycle to fetch
      // on an interval so a PR merged on the remote fast-forwards local main without a new
      // session, a manual pull or a tool event. Non-forced, so the per-project TTL gates the
      // real work; detached (`unref`) so it never keeps the process alive, and cleared by
      // closeState on shutdown/restart. The state-identity guard mirrors the startup cycle:
      // a replaced or closed state turns a late tick into a no-op. A session that started
      // outside Git still gets the timer and scans every registered project read-only.
      const intervalMs =
        options.mergeCycleAutoRefreshIntervalMs ?? DEFAULT_MERGE_CYCLE_AUTO_REFRESH_INTERVAL_MS;
      if (Number.isFinite(intervalMs) && intervalMs > 0) {
        mergeCycleTimer = setInterval(() => {
          if (state !== booted) return;
          runMergeCycle({ state: booted, force: false, fetch: true })
            .then((outcome) => {
              if (state !== booted) return;
              notifyMergeCycle(booted, outcome, (message) => ctx.ui.notify(message, "info"));
            })
            .catch(() => undefined);
        }, intervalMs);
        mergeCycleTimer.unref?.();
      }
    } catch (error) {
      closeState();
      ctx.ui.notify(
        `pi-workspaces: session startup failed: ${errorMessage(error)}. Workspace hooks are inactive for this session; nothing was created in the primary checkout.`,
        "error",
      );
    }
  });

  host.on("session_shutdown", async (_event, ctx) => {
    // Return the primary checkout before closing anything: the registry is still open
    // for the claim release here, and closeState afterwards is unchanged.
    if (state !== null) await settlePrimaryCheckout(state, ctx);
    closeState();
  });

  // The extension port does not declare `agent_settled`; the real host fires it when a turn
  // fully settles, which is the documented point to dispatch the move command.
  const onSettled = host.on as unknown as (
    event: string,
    handler: (event: unknown, ctx: PiContext) => unknown,
  ) => void;
  onSettled("agent_settled", async (_event, ctx) => {
    if (state === null) return;
    // Adoption by effect runs first, behind the cheap gate, and never touches a pending
    // move: when both happen in one turn the move still wins and adoption only registers.
    const scanDue = !degraded() && adoptionScanDue(state);
    state.bashTouched = false;
    state.toolTouched = false;
    if (scanDue) {
      try {
        await scanForAdoptedWorktrees({ state, host: adoptionHost(host, ctx), cwd: ctx.cwd });
      } catch {
        // The scan swallows its own failures; a host failure here changes nothing either.
      }
    }
  });

  host.on("before_agent_start", async (event, ctx) => {
    // With no state there is no trigger session or registry refresh to run, but the
    // name-only hiding still applies (disabled primary sessions alike) and existing
    // superseded registry entries still sync to this turn's toggle.
    if (state === null) {
      hideSupersededSkills(event.systemPromptOptions?.skills, event.systemPromptOptions, ctx.cwd);
      return undefined;
    }
    const current = state;
    // The first real user turn is what makes this a conversation: record the session row, its
    // workspace association and its real activity now, never at session_start.
    try {
      await registerActiveSession({ state: current, ctx });
    } catch {
      // A registry that cannot record the conversation must not block the turn.
    }
    if (state !== current) return undefined;
    // Idle background completions are persisted as `custom_message` entries and never reach the
    // extension `message_end` hook. On the wake run, scan entries not yet processed, correlate and
    // retain each one, and expose one displayed integration custom message for this run.
    const integrationBlocks: string[] = [];
    let entries: readonly PiSessionEntry[] = [];
    try {
      entries = ctx.sessionManager.getEntries();
    } catch {
      entries = [];
    }
    current.processedIdleCompletions ??= new Set<string>();
    if (
      idleScanCheckpoint?.state !== current ||
      idleScanCheckpoint.index > entries.length ||
      (idleScanCheckpoint.index > 0 &&
        entries[idleScanCheckpoint.index - 1]?.id !== idleScanCheckpoint.lastEntryId)
    ) {
      idleScanCheckpoint = { state: current, index: 0, lastEntryId: null };
    }
    for (const entry of entries.slice(idleScanCheckpoint.index)) {
      if (entry.type !== "custom_message" || entry.customType !== BACKGROUND_RESULT_TYPE) continue;
      if (current.processedIdleCompletions.has(entry.id)) continue;
      current.processedIdleCompletions.add(entry.id);
      // The set only guards a rescan after the entry list is replaced, so it stays bounded:
      // the checkpoint is what normally keeps processed entries from being visited again.
      while (current.processedIdleCompletions.size > IDLE_COMPLETION_DEDUPE_LIMIT) {
        const oldest = current.processedIdleCompletions.values().next().value;
        if (oldest === undefined) break;
        current.processedIdleCompletions.delete(oldest);
      }
      // The active-run `message_end` path already embedded our block and persisted it.
      if (contentHasCompletionBlock(entry.content)) continue;
      // Older active-run deliveries persisted a marker instead of embedding the block; never
      // correlate such an entry again (Pi restamps the persisted timestamp, so details is the
      // durable marker).
      if (integrationDeliveredEntry(entry)) continue;
      const report = await correlateCompletion({
        state: current,
        toolName: "subagent_run",
        eventKey: `message:${entry.id}`,
        result: {
          details: entry.details,
          content: entry.content,
          isError: false,
        },
      });
      if (report === null) continue;
      integrationBlocks.push(report.block);
      rememberBackgroundBlock(current, entry, report.block);
    }
    idleScanCheckpoint = {
      state: current,
      index: entries.length,
      lastEntryId: entries[entries.length - 1]?.id ?? null,
    };
    if (state !== current) return undefined;
    // A degraded session still gets a prompt section (the shortened one saying writes
    // are unavailable); prompt-host owns that choice, so only lease renewal is skipped.
    const degradedNow = refreshRequirements(ctx)?.degraded === true;
    if (!degradedNow) renewLease(ctx);
    const injected = orchestratorInjection({
      enabled: true,
      degraded: degradedNow,
      config: current.config,
      adapter: current.adapter,
      binding: current.binding,
      hasLease: homeLease(current) !== null,
      systemPrompt: event.systemPrompt,
    });
    const result: PiBeforeAgentStartResult = {};
    if (injected !== null) result.systemPrompt = injected;
    if (integrationBlocks.length > 0) {
      result.message = {
        customType: INTEGRATION_MESSAGE_TYPE,
        content: integrationBlocks.join("\n"),
        display: true,
        details: { count: integrationBlocks.length },
      };
    }
    // Skill hooks: host-loaded skills refresh the skill registries and load their triggers;
    // a user prompt then settles matching skills with a steered reminder. Fail-open throughout:
    // no registry or hook failure may break the turn or its system prompt.
    try {
      // Name-based hiding: when our chained-PR skill is loaded, the superseded skills
      // leave the agent context and their hooks stop firing, matched by name regardless of
      // path. The host entry stays in the list marked `disableModelInvocation` instead of
      // being dropped: dropping it made Gentle Shell's effective-skills block re-advertise
      // the on-disk copy as a skill Pi did not load. Child sessions skip the registry
      // refresh below, so they get this separate filter (no registry refresh ever runs in
      // a child, but existing superseded entries still sync inside it) plus a read-only
      // trigger refresh for the non-prompt hooks (see refreshChildSkillTriggers): child
      // messages come from the parent agent, not the user, so prompt triggers stay off;
      // the primary path derives the same hidden set from the raw list captured here,
      // before any mutation, so `lastLoadedSkills` still replays the unfiltered host list.
      const rawSkills = event.systemPromptOptions?.skills;
      const hiddenNames = Array.isArray(rawSkills)
        ? hiddenSkillNames(rawSkills)
        : new Set<string>();
      if (isChildSession()) {
        hideSupersededSkills(rawSkills, event.systemPromptOptions, ctx.cwd);
        // Non-prompt skill hooks still run in children, built read-only from the host list
        // when present and the existing registry documents (never a registry refresh).
        refreshChildSkillTriggers(event.systemPromptOptions?.skills ?? rawSkills, ctx.cwd);
      } else if (triggerSession !== null) {
        if (Array.isArray(rawSkills)) {
          // Kept unfiltered: the `/skills` refresh replays exactly what the host loaded.
          lastLoadedSkills = rawSkills;
          const skills = rawSkills as SkillEntry[];
          // Refresh both registries on every host-supplied list — even an empty
          // one, so skills Pi no longer loads flip to `available: false` and stop firing.
          const updated = updateSkillRegistries({ cwd: ctx.cwd, loadedSkills: rawSkills });
          const documents = [updated.global, updated.project];
          // Keep the superseded skills' registry entries in sync with the toggle:
          // matched by name regardless of path, each entry is persisted `enabled: false`
          // while it is the hidden one (our `pr-strategy` skill is loaded), and restored
          // to `enabled: true` when ours disappears. Our own entry is never toggled here,
          // so a manual disable of
          // our skill survives. Other entries are never touched. Child and disabled
          // sessions run the same sync over the on-disk documents (see
          // hideSupersededSkills) without this registry refresh.
          syncSupersededRegistryFlags(
            [
              { file: globalRegistryFile(), doc: updated.global },
              { file: projectRegistryFile(ctx.cwd), doc: updated.project },
            ],
            hiddenNames,
          );
          const entryForSkill = (filePath: string) =>
            entryForPath(updated.global, filePath) ?? entryForPath(updated.project, filePath);
          // A skill effectively disabled for this cwd leaves the agent context but
          // stays loaded in Pi: the project override wins over the global entry, while
          // availability/hooks come from the owning entry. An invalid/unreadable document
          // (no boolean anywhere) never hides a skill.
          // Hidden-by-name skills leave the context through `disableModelInvocation`
          // instead of being removed from the host list, so neither Pi nor Gentle Shell's
          // effective-skills block advertises them.
          const keptForContext = skills.filter(
            (skill) =>
              (typeof skill?.filePath !== "string" || isSkillEnabled(documents, skill.filePath)) &&
              !(typeof skill?.name === "string" && hiddenNames.has(skill.name)),
          );
          skillScopes = skillFileScopes(keptForContext);
          if (event.systemPromptOptions !== undefined) {
            event.systemPromptOptions.skills = skills
              .map((skill) => {
                if (typeof skill?.name === "string" && hiddenNames.has(skill.name)) {
                  return hiddenSkillForPrompt(skill);
                }
                if (
                  typeof skill?.filePath === "string" &&
                  !isSkillEnabled(documents, skill.filePath)
                ) {
                  return null;
                }
                return skill;
              })
              .filter((skill) => skill !== null);
          }
          // Prune skills that are no longer trigger-active: the whole skill is
          // effectively disabled for this cwd (project override wins), only its hooks are
          // disabled, or it is no longer available. Removing the name from every trace lets a
          // mid-session re-enable re-index it on the next turn. A loaded skill with no
          // registry entry (invalid document) is never pruned.
          const isInactive = (entry: ReturnType<typeof entryForPath>, filePath: string): boolean =>
            entry !== null &&
            (!isSkillEnabled(documents, filePath) ||
              entry.available !== true ||
              !isSkillHooksEnabled(documents, filePath));
          const activeNames = new Set<string>();
          const inactiveNames = new Set<string>();
          for (const skill of skills) {
            if (typeof skill?.name !== "string" || skill.name === "") continue;
            const entry = typeof skill.filePath === "string" ? entryForSkill(skill.filePath) : null;
            const filePath = typeof skill.filePath === "string" ? skill.filePath : "";
            if (hiddenNames.has(skill.name) || isInactive(entry, filePath))
              inactiveNames.add(skill.name);
            else activeNames.add(skill.name);
          }
          // Registry-only names: the global entry owns a skill that also has a (possibly
          // minimal) project override, so project entries for globally owned paths are the
          // override, not a second skill, and are evaluated through the global entry above.
          for (const entry of [
            ...listRegistryEntries(updated.global),
            ...listRegistryEntries(updated.project).filter(
              (candidate) => entryForPath(updated.global, candidate.path) === null,
            ),
          ]) {
            if (activeNames.has(entry.name)) continue;
            if (hiddenNames.has(entry.name) || isInactive(entry, entry.path))
              inactiveNames.add(entry.name);
          }
          // A hidden name is never trigger-active, even if another trace saw it active.
          for (const name of hiddenNames) {
            inactiveNames.add(name);
            activeNames.delete(name);
          }
          for (const name of inactiveNames) {
            if (activeNames.has(name)) continue;
            triggerSession.pending.delete(name);
            triggerSession.settled.delete(name);
            triggerSession.known.delete(name);
          }
          if (freshSkills(triggerSession, keptForContext).length > 0) {
            const manifests = manifestsOfRegistry(documents);
            for (const name of hiddenNames) delete manifests[name];
            setSkills(triggerSession, keptForContext, { manifests });
          }
        }
        if (event.messageType === "user" && typeof event.prompt === "string") {
          sendSkillHookReminders(notePrompt(triggerSession, event.prompt), "prompt");
        }
      }
    } catch {
      // Skill hooks are advisory; the prompt and integration behavior above already stand.
    }
    return Object.keys(result).length === 0 ? undefined : result;
  });

  host.on("input", (event) => {
    // A `/skill:<name>` invocation settles that skill silently (the host loads it itself);
    // input is never changed, handled, or transformed here.
    try {
      if (state !== null && triggerSession !== null && !isChildSession()) {
        noteUserInput(triggerSession, event.text);
      }
    } catch {
      // Settling is best-effort; the user's input passes through untouched either way.
    }
    return undefined;
  });

  host.on("context", (event) => {
    if (state === null) return undefined;
    const blocks = state.backgroundBlocks;
    if (blocks === undefined || blocks.size === 0) return undefined;
    let changed = false;
    const messages = event.messages.map((message) => {
      if (message.role !== "custom" || message.customType !== BACKGROUND_RESULT_TYPE)
        return message;
      const block = backgroundBlockFor(message, blocks);
      if (block === null) return message;
      if (contentIncludesBlock(message.content, block)) return message;
      changed = true;
      return { ...message, content: messageContent(message.content, block) };
    });
    return changed ? { messages } : undefined;
  });

  host.on("tool_call", async (event, ctx) => {
    // Skill pretool rules run in delegated children too (before skipping everything else):
    // a match refuses this one call with the reminder and settles the skill. Workspace
    // routing, write guards and delegation interception stay primary-only below.
    if (isChildSession()) return skillPretoolBlock(event, ctx);
    if (state === null) return undefined;
    if (event.toolName === "subagent_cancel") {
      const taskId = inputString(event.input, "task_id") ?? inputString(event.input, "taskId");
      if (taskId !== undefined && taskId.trim() !== "") {
        state.pendingCancels ??= new Map<string, string>();
        state.pendingCancels.set(event.toolCallId, taskId.trim());
      }
    }
    // Cheap adoption gate: any tool activity counts for a primary session, and a bash
    // call counts anywhere, because either could have run `git worktree add` this turn.
    state.toolTouched = true;
    if (event.toolName === "bash") state.bashTouched = true;
    renewLease(ctx);
    // Skill pretool rules run before routing: a match refuses this one call with the reminder
    // as the reason and settles the skill, so the next matching call is allowed through.
    const skillBlock = skillPretoolBlock(event, ctx);
    if (skillBlock !== undefined) return skillBlock;
    // The ODD route runs next: a handled call redirects the write into the ODD's worktree before
    // the tool runs, and the guard is skipped for that call.
    const wasPrimaryBound = state.binding.kind === "primary";
    const routed = degraded()
      ? undefined
      : await routeOddWrite({
          state,
          toolName: event.toolName,
          toolInput: event.input,
          toolCallId: event.toolCallId,
          cwd: ctx.cwd,
          sessionFile: ctx.sessionManager.getSessionFile(),
          sessionName: ctx.sessionManager.getSessionName(),
          host: oddWriteHost(host),
        });
    if (routed !== undefined) {
      if (routed.block !== true) {
        await applyOddIdentity(state, host, ctx, routed.workspaceId);
        // Leaving the primary checkout for a worktree releases this session's claim and
        // returns the checkout to the principal branch; a non-primary binding or a
        // non-owner claim is untouched by the settlement helper.
        if (wasPrimaryBound) await settlePrimaryCheckout(state, ctx);
        if (routed.kind === "created") announceOddWorktree(host, state, routed);
      }
      return routed.block ? { block: true, reason: routed.reason } : undefined;
    }
    // Only a primary session needs the branch facts, and only then is Git read: one probe per
    // write, never cached, so a branch switched mid-session is seen at once. A checkout whose
    // directory is gone (project moved or renamed) has no branch to protect: like a directory
    // that is not a repository, there is nothing to guard.
    const primaryMissing =
      state.binding.kind === "primary" &&
      state.repository !== null &&
      !existsSync(state.repository.primaryPath);
    if (primaryMissing) {
      if (!state.notified.has("primary-missing")) {
        state.notified.add("primary-missing");
        ctx.ui.notify(
          `pi-workspaces: the project directory ${state.repository?.primaryPath ?? ""} no longer exists; workspace guards stay inactive for this session.`,
          "warning",
        );
      }
      return undefined;
    }
    // A missing binding still protects the primary checkout: its branch facts are read too,
    // and the guard below refuses primary targets while allowing the missing workspace.
    const branchFacts =
      (state.binding.kind === "primary" || state.binding.kind === "missing") &&
      state.repository !== null
        ? await primaryBranchFacts(state.repository.primaryPath, state.config)
        : null;
    const protectedPaths: string[] = [];
    if (state.repository !== null) {
      protectedPaths.push(state.repository.primaryPath);
      for (const workspace of state.registry?.workspaces.list({
        repositoryId: state.repository.id,
      }) ?? []) {
        protectedPaths.push(workspace.path);
      }
    }
    // Primary-checkout claim: the first session to write or move branches in the primary
    // checkout claims it atomically; a live other holder refuses worktree-only. The resolver is
    // only built with the full context (primary binding, registry, repository, branch facts) —
    // without it the guard keeps its pre-claim behavior and nothing is claimed. It runs only
    // when the guard reaches a primary write/branch action, never for reads or outside writes;
    // re-entering as the owner records the branch currently checked out, so the write after a
    // branch switch updates the claimed branch.
    let primaryClaimResolver: (() => PrimaryClaimGuard | null) | undefined;
    let primaryClaimPeek: (() => PrimaryClaimGuard | null) | undefined;
    if (
      state.binding.kind === "primary" &&
      state.registry !== null &&
      state.repository !== null &&
      branchFacts !== null
    ) {
      const registry = state.registry;
      const repositoryId = state.repository.id;
      const owner = {
        sessionId: state.sessionId,
        pid: process.pid,
        startMarker: processStartMarker(process.pid),
      };
      const branch = branchFacts.primaryBranch ?? undefined;
      primaryClaimResolver = () => {
        const { claim, acquired } = acquirePrimaryClaim(
          { repositoryId, owner, ...(branch === undefined ? {} : { branch }) },
          { dbPath: registry.dbPath },
        );
        return { holderSessionId: claim.sessionId, ownedByCurrentSession: acquired };
      };
      primaryClaimPeek = () => {
        const claim = getPrimaryClaim(repositoryId, { dbPath: registry.dbPath });
        if (claim === null) return null;
        const ownedByCurrentSession = claim.sessionId === owner.sessionId;
        if (
          !ownedByCurrentSession &&
          !isOwnerAlive({ pid: claim.ownerPid, startMarker: claim.ownerStartMarker })
        ) {
          return null;
        }
        return { holderSessionId: claim.sessionId, ownedByCurrentSession };
      };
    }
    // A detected branch switch in the primary checkout claims before the write guard runs: a
    // non-owner is refused worktree-only here, while the owner falls through to the guard,
    // which re-resolves the same claim and lets its own switch on the principal branch through.
    if (
      event.toolName === "bash" &&
      primaryClaimResolver !== undefined &&
      state.repository !== null
    ) {
      const command = inputString(event.input, "command") ?? "";
      const primaryRoot = resolve(state.repository.primaryPath);
      const switchesPrimary = bashBranchSwitchTargets(command, ctx.cwd).some((target) => {
        const base = resolve(target);
        return base === primaryRoot || base.startsWith(`${primaryRoot}${sep}`);
      });
      if (switchesPrimary) {
        const claim = primaryClaimResolver();
        if (claim !== null && claim.holderSessionId !== null && !claim.ownedByCurrentSession) {
          return { block: true, reason: PRIMARY_CLAIM_WORKTREE_ONLY_REASON };
        }
      }
    }
    // Only a primary checkout on its principal branch blocks versioned writes; a target that Git
    // ignores is never versioned, so it is proven ignored here before the guard decides. Bash
    // commands are analyzed once here for their resolved write targets, and only when this branch
    // can block anything, so tools pay no cost on other bindings or branches.
    const branchBlocksWrites =
      branchFacts !== null &&
      branchFacts.primaryBranch !== null &&
      branchFacts.principalBranch !== null &&
      branchFacts.primaryBranch === branchFacts.principalBranch;
    const protectsPrimary = state.binding.kind === "primary" || state.binding.kind === "missing";
    const bashTargets =
      event.toolName === "bash" && protectsPrimary && branchBlocksWrites
        ? bashWriteTargets(inputString(event.input, "command") ?? "", ctx.cwd)
        : null;
    const ignoredTargets =
      protectsPrimary && branchBlocksWrites && (bashTargets === null || bashTargets.length > 0)
        ? await gitIgnoredTargets({
            toolInput: event.input,
            cwd: ctx.cwd,
            roots: protectedPaths,
            isIgnored: isIgnoredPath,
            ...(bashTargets === null ? {} : { targets: bashTargets }),
          })
        : [];
    const guard = evaluateWriteGuard({
      enabled: true,
      toolName: event.toolName,
      binding: state.binding,
      hasLease: homeLease(state) !== null,
      primaryBranch: branchFacts?.primaryBranch ?? null,
      principalBranch: branchFacts?.principalBranch ?? null,
      primaryPath: state.repository?.primaryPath ?? null,
      toolInput: event.input,
      cwd: ctx.cwd,
      protectedPaths,
      ignoredTargets,
      ...(primaryClaimResolver === undefined ? {} : { resolvePrimaryClaim: primaryClaimResolver }),
      ...(primaryClaimPeek === undefined ? {} : { peekPrimaryClaim: primaryClaimPeek }),
    });
    if (guard !== null) return guard;
    const blocked = await interceptDelegation({
      state,
      toolName: event.toolName,
      toolInput: event.input,
      toolCallId: event.toolCallId,
      host: oddWriteHost(host),
      sessionCwd: ctx.cwd,
      ...(branchFacts === null
        ? {}
        : {
            primaryBranch: branchFacts.primaryBranch,
            principalBranch: branchFacts.principalBranch,
          }),
      report: (notice) => {
        notifyOnce(ctx, `delegation:${notice.message}`, notice);
      },
    });
    if (blocked !== null) return blocked;
    await applyContentQualityDelegationSkill(event, ctx);
    return undefined;
  });

  host.on("tool_result", async (event, ctx) => {
    // Skill hooks first, before any state/child early return: a successful read of a skill's
    // SKILL.md settles it silently, then posttool rules steer a reminder (they never block).
    // Everything here is fail-open and leaves the delegation handling below untouched.
    skillPosttool(event, ctx);
    // Content Quality feedback runs before the primary-only state check below so delegated
    // child sessions (the main target) get it too; it never blocks or alters the result.
    await applyContentQualityFeedback(event, ctx);
    if (state === null) return undefined;
    const cancelTaskId = state.pendingCancels?.get(event.toolCallId);
    if (cancelTaskId !== undefined) {
      state.pendingCancels?.delete(event.toolCallId);
      if (event.isError !== true && state.registry !== null) {
        state.adapter.cancel({ registry: state.registry, taskId: cancelTaskId });
      }
    }
    // Commit-size reminder (once per session): a big `git commit` steers a reminder after the
    // fact and never blocks or alters the result.
    try {
      if (event.toolName === "bash" && event.isError !== true && !commitReminderFired) {
        const command = inputString(event.input, "command");
        if (command !== undefined && isGitCommitCommand(command)) {
          const lines = await readHeadCommitLines(commitRepoDir(command, ctx.cwd));
          if (lines !== null && shouldRemindCommit(lines)) {
            commitReminderFired = true;
            try {
              host.sendMessage(
                {
                  customType: "pi-workspaces.commit-reminder",
                  content: commitReminderText(lines),
                  display: true,
                },
                { deliverAs: "steer" },
              );
            } catch {
              // The reminder already counts as fired; a host rejection changes nothing.
            }
          }
        }
      }
    } catch {
      // Measuring a commit must never break the tool result it observed.
    }
    // A bash call can create a worktree (`git worktree add`). Catch it at the tool result, register
    // it for this session through Gentle Shell, and say so in the output so the model knows it
    // does not have to register it by hand.
    if (event.toolName === "bash" && bashMayHaveAddedWorktree(event)) {
      await adoptWorktreesFromBash(state, host, event.toolCallId);
    }
    // A successful bash branch switch in the primary checkout refreshes this session's own
    // claim branch from the live HEAD, right after the switch completes. Only the claim
    // this session already owns is refreshed; another owner's claim is never taken here.
    if (
      event.toolName === "bash" &&
      event.isError !== true &&
      state.binding.kind === "primary" &&
      state.registry !== null &&
      state.repository !== null
    ) {
      try {
        const command = inputString(event.input, "command");
        if (command !== undefined) {
          const primaryRoot = resolve(state.repository.primaryPath);
          const switchesPrimary = bashBranchSwitchTargets(command, ctx.cwd).some((target) => {
            const base = resolve(target);
            return base === primaryRoot || base.startsWith(`${primaryRoot}${sep}`);
          });
          if (switchesPrimary) {
            const registry = state.registry;
            const repositoryId = state.repository.id;
            const existing = getPrimaryClaim(repositoryId, { dbPath: registry.dbPath });
            if (existing !== null && existing.sessionId === state.sessionId) {
              const facts = await primaryBranchFacts(state.repository.primaryPath, state.config);
              if (facts.primaryBranch !== null) {
                acquirePrimaryClaim(
                  {
                    repositoryId,
                    owner: {
                      sessionId: state.sessionId,
                      pid: process.pid,
                      startMarker: processStartMarker(process.pid),
                    },
                    branch: facts.primaryBranch,
                  },
                  { dbPath: registry.dbPath },
                );
              }
            }
          }
        }
      } catch {
        // The refresh is advisory; never alter or break the tool result it observed.
      }
    }
    // Only a command that can move a ref is worth asking the cycle about; anything else does
    // not even look at the project window. The scan covers wrapped/nested tool inputs too:
    // a merge run through a codemode `tools.bash(...)` call has no top-level `bash`
    // tool name, so its input strings are searched for the merge-like command itself.
    if (toolInputMayHaveMerged(event)) {
      // A merge just ran: fetch now and fast-forward local main immediately instead of
      // waiting for the project TTL window, so the merged branch is visible right away.
      const outcome = await runMergeCycle({ state, force: true, fetch: true }).catch(() => null);
      notifyMergeCycle(state, outcome, (message) => ctx.ui.notify(message, "info"));
    }
    const pending = state.pendingLaunches?.get(event.toolCallId);
    const pendingDelegationIds = pending === undefined ? [] : [...pending.delegationIds];
    const nativeTaskId = nativeTaskIdOfResult(event);
    if (pending !== undefined && event.isError && nativeTaskId === null) {
      // The host rejected the call before a native task existed: undo the launch's child and
      // rows instead of attaching anything or reporting a retained result.
      await rollbackRejectedLaunch({ state, toolCallId: event.toolCallId });
      state.toolNotes.delete(event.toolCallId);
      return undefined;
    }
    const attached =
      nativeTaskId === null
        ? null
        : attachNativeTaskId({ state, taskId: nativeTaskId, toolCallId: event.toolCallId });
    const resultPayload = {
      ...nativeTopLevelFields(event),
      details: event.details,
      content: event.content,
      isError: event.isError,
    };
    const report = await correlateCompletion({
      state,
      toolName: event.toolName,
      eventKey: `tool:${event.toolCallId}`,
      result: resultPayload,
    });
    let note = state.toolNotes.get(event.toolCallId);
    if (note !== undefined) state.toolNotes.delete(event.toolCallId);
    if (nativeDelegationMode(resultPayload) === "background") {
      const delegationIds = new Set<string>(pendingDelegationIds);
      if (attached !== null) delegationIds.add(attached.id);
      const paths = new Set<string>();
      for (const delegationId of delegationIds) {
        const delegation = state.registry?.delegations.get(delegationId);
        if (delegation?.childWorkspaceId === null || delegation?.childWorkspaceId === undefined) {
          continue;
        }
        const child = state.registry?.workspaces.get(delegation.childWorkspaceId);
        if (child !== null && child !== undefined && child.kind !== "root") {
          paths.add(child.path);
        }
      }
      const missing = [...paths]
        .map((path) => `pi-workspaces: isolated worktree: ${path}`)
        .filter((line) => note === undefined || !note.includes(line));
      if (missing.length > 0) {
        note = note === undefined ? missing.join("\n") : `${note}\n${missing.join("\n")}`;
      }
    }
    if (report === null && note === undefined) return undefined;
    const appended = [report?.block, note].filter(
      (part): part is string => typeof part === "string" && part !== "",
    );
    // The patched content is what the parent model reads and what the transcript keeps.
    return { content: toolResultContent(event.content, appended.join("\n")) };
  });

  // A call blocked before execution skips `tool_result` but still ends with `tool_execution_end`;
  // an error there rolls back a launch our `tool_call` interception prepared.
  const onExecutionEnd = host.on as unknown as (
    event: string,
    handler: (event: unknown, ctx: PiContext) => unknown,
  ) => void;
  onExecutionEnd("tool_execution_end", async (event) => {
    if (state === null) return undefined;
    const record = event as { toolCallId?: unknown; isError?: unknown };
    if (record.isError !== true || typeof record.toolCallId !== "string") return undefined;
    state.pendingCancels?.delete(record.toolCallId);
    if (state.pendingLaunches?.has(record.toolCallId) !== true) return undefined;
    await rollbackRejectedLaunch({ state, toolCallId: record.toolCallId });
    return undefined;
  });

  // A compaction resets the commit-size reminder and the skill-trigger session, so both can fire
  // again afterwards: a compacted session re-reads its skills.
  onExecutionEnd("session_compact", async () => {
    // Content Quality suppression resets on every compaction, including delegated child
    // sessions whose workspace state is null, so later findings are not silently dropped.
    resetContentQualityState(contentQualityState);
    if (state !== null) {
      commitReminderFired = false;
      triggerSession = createTriggerSession();
    }
    return undefined;
  });

  host.on("message_end", async (event) => {
    if (state === null) return undefined;
    // Gentle Shell reports background completions as a custom message. Pi replaces the finalized
    // message in place, so the retained-result block reaches both the transcript and the model.
    if (event.message.customType !== BACKGROUND_RESULT_TYPE) return undefined;
    const nativeTaskId = nativeTaskIdOfResult(event.message);
    if (nativeTaskId !== null) {
      attachNativeTaskId({ state, taskId: nativeTaskId });
    }
    const report = await correlateCompletion({
      state,
      toolName: "subagent_run",
      ...(event.message.timestamp === undefined
        ? {}
        : { eventKey: `message:${event.message.timestamp}` }),
      result: {
        ...nativeTopLevelFields(event.message),
        details: event.message.details,
        content: event.message.content,
        isError: false,
      },
    });
    if (report === null) return undefined;
    // Active-run completion: Pi replaces the finalized message in place before persisting and
    // painting it. Leading the result content with the block reaches the model in the same turn
    // as the Agent answer (a steered custom message waits for the current turn to finish) and
    // keeps the block visible in the collapsed answer card, whose preview shows the first rows.
    return {
      message: {
        ...event.message,
        content: leadingBlockContent(event.message.content, report.block),
      },
    };
  });

  registerWorkspaceCommands(host, {
    state: () => state,
    contentQualityInfo: (cwd, projectTrusted) => contentQualityInfoFor(cwd, projectTrusted),
    onContentQualityToggle: (cwd, marker) => {
      contentQualityCwd = cwd;
      contentQualityMarker = marker;
      // Re-resolve the cached config too (cheap: the host settings object is
      // already merged), so a status-observed marker change and the cached
      // gate agree even if the config cache is absent or stale.
      try {
        const fresh = resolveConfig(host.getSettings());
        contentQualityConfig = fresh.contentQuality;
        contentQualityPackageEnabled = fresh.enabled;
      } catch {
        // Keep the previous config; the profile refresh below still applies.
      }
      refreshContentQualityProfile();
    },
  });
  registerSkillsCommand(host, {
    refresh: (cwd) => {
      if (Array.isArray(lastLoadedSkills)) {
        updateSkillRegistries({ cwd, loadedSkills: lastLoadedSkills });
      }
    },
  });
  // A delegated child works inside its own isolated worktree and its prompt makes the parent the
  // owner of candidate disposition; the tool is never advertised in a child session. The env
  // marker is set when the child process starts, before install runs.
  if (!isChildSession()) {
    host.registerTool(candidateChangesToolDefinition({ state: () => state }));
  }
  host.registerTool(
    commentsAuditToolDefinition({
      // Package master switch only: `piWorkspaces.enabled=false` disables
      // the audit (nothing is written); `contentQuality.enabled=false`
      // alone never does.
      packageEnabled: () => {
        try {
          return resolveConfig(host.getSettings()).enabled;
        } catch {
          return contentQualityPackageEnabled;
        }
      },
      profile: () => {
        // Never gated by `contentQuality.enabled`, so always an
        // active profile when the package itself is enabled.
        try {
          const config = resolveConfig(host.getSettings());
          return { ...resolveProfile(config.contentQuality), enabled: true };
        } catch {
          return contentQualityProfile !== null
            ? { ...contentQualityProfile, enabled: true }
            : null;
        }
      },
    }),
  );

  return {
    state: () => state,
    close: async () => {
      closeState();
    },
  };
}

/**
 * Host port for the ODD route's Gentle Shell registration: `appendEntry` is a Pi API
 * method, while the change event goes on the Pi event bus (`pi.events.emit` on the real
 * host, `emit` on the fake). Both stay optional so a host without them simply skips
 * registration.
 */
function oddWriteHost(host: PiHost): OddWriteHostPort {
  const bus = host as unknown as {
    events?: { emit?: (name: string, data: unknown) => void };
  };
  return {
    appendEntry: (type, data) => host.appendEntry?.(type, data),
    emit: (name, data) => {
      if (host.emit !== undefined) {
        host.emit(name, data);
        return;
      }
      bus.events?.emit?.(name, data);
    },
  };
}

/** Host port for adoption: Gentle Shell registration plus the UI notice port. */
function adoptionHost(host: PiHost, ctx: PiContext): AdoptionHostPort {
  return {
    ...oddWriteHost(host),
    notify: (notice) => ctx.ui.notify(notice.message, notice.kind),
  };
}

/**
 * Announce a freshly created ODD worktree as its own transcript block: the TUI paints custom
 * messages apart from the tool result, the same way Gentle Shell shows its exploration budget.
 */
function announceOddWorktree(
  host: PiHost,
  state: RuntimeState,
  routed: { workspaceId: string; registrationErrors: readonly string[] },
): void {
  const workspace = state.registry?.workspaces.get(routed.workspaceId) ?? null;
  const path = workspace?.path ?? "";
  const branch = workspace?.branch ?? workspace?.displayName ?? "";
  const oddPath = workspace?.primaryOdd?.path ?? workspace?.activeOdd ?? "";
  // Compact on purpose: every blank line, indent and alignment space is persisted into the
  // transcript and costs model tokens on every later request.
  const lines = ["ODD worktree created and registered"];
  if (oddPath !== "") lines.push(`odd: ${oddPath}`);
  lines.push(`path: ${path}`, `branch: ${branch}`);
  if (routed.registrationErrors.length > 0) {
    lines.push(`registration warning: ${routed.registrationErrors.join("; ")}`);
  }
  lines.push("Work on the ODD there.");
  try {
    host.sendMessage(
      {
        customType: "pi-workspaces.odd-worktree",
        content: lines.join("\n"),
        display: true,
        details: { workspaceId: routed.workspaceId, oddPath, path, branch },
      },
      { deliverAs: "steer", triggerTurn: true },
    );
  } catch {
    // A host that rejects the announcement never fails the write that already succeeded.
  }
}

/** Run the project's merge cycle without blocking the caller and tell the user once if it removed. */
function notifyMergeCycle(
  state: RuntimeState,
  outcome: MergeCycleOutcome | null,
  notify: (message: string) => void,
): void {
  if (outcome === null || outcome.removed.length === 0) return;
  const names = outcome.removed.join(", ");
  const key = `merge-cycle:${names}`;
  if (state.notified.has(key)) return;
  state.notified.add(key);
  notify(
    `pi-workspaces: cleaned ${
      outcome.removed.length === 1
        ? "1 merged worktree"
        : `${outcome.removed.length} merged worktrees`
    } (branch kept): ${names}.`,
  );
}

/**
 * Give the session its identity from the ODD it just started working on, once and only when it has
 * none: Gentle Shell's own title is read first, an existing meaningful name is preserved, and the
 * check settles after one attempt so a later ODD never renames the session.
 */
async function applyOddIdentity(
  state: RuntimeState,
  host: PiHost,
  ctx: PiContext,
  workspaceId: string,
): Promise<void> {
  if (state.registry === null) return;
  try {
    await sessionIdentity({
      sessionId: state.sessionId,
      workspaceId,
      registry: state.registry,
      sessionFile: ctx.sessionManager.getSessionFile(),
      sessionName: ctx.sessionManager.getSessionName(),
      identityApi: {
        getTitle: async () => ctx.sessionManager.getSessionName(),
        setTitle: async (title) => {
          if (host.setSessionName === undefined) return undefined;
          host.setSessionName(title);
          return true;
        },
      },
    });
  } catch {
    // An identity that cannot be read or written never blocks the write it came with.
  }
}

/**
 * A merge-like shell command as it appears inside a command string or nested tool code
 * (`gh pr/stack merge`, `git merge/pull/rebase/cherry-pick/worktree/reset`).
 */
const MERGE_LIKE_COMMAND =
  /\b(?:gh\s+(?:pr|stack)\s+merge|git\s+(?:merge|pull|rebase|cherry-pick|worktree|reset))\b/;

/**
 * Whether any string carried by a tool input, however deeply wrapped (bounded depth),
 * satisfies `test`. Short-circuits on the first match and copies nothing, so a large file
 * content in an ordinary write/edit input is never materialized just to be scanned.
 */
function someInputString(value: unknown, test: (text: string) => boolean, depth = 0): boolean {
  if (depth > 8) return false;
  if (typeof value === "string") return test(value);
  if (Array.isArray(value)) return value.some((item) => someInputString(item, test, depth + 1));
  if (typeof value === "object" && value !== null) {
    return Object.values(value).some((item) => someInputString(item, test, depth + 1));
  }
  return false;
}

/**
 * Whether a tool result may have moved a ref. A direct native `bash` call keeps the broad
 * legacy word scan; any other tool (a wrapped/nested invocation such as `codemode` running
 * `tools.bash({command: "gh stack merge ..."})`) forces only when one of its input strings
 * actually carries a merge-like command, so ordinary unrelated inputs never force a fetch.
 */
function toolInputMayHaveMerged(event: PiToolResultEvent): boolean {
  if (someInputString(event.input, (text) => MERGE_LIKE_COMMAND.test(text))) return true;
  if (event.toolName !== "bash") return false;
  return someInputString(event.input, (text) =>
    /\b(merge|pull|rebase|cherry-pick|worktree|reset)\b/.test(text),
  );
}

/** Whether a bash call looks like it created a worktree; the scan is cheap but not free. */
function bashMayHaveAddedWorktree(event: PiToolResultEvent): boolean {
  return someInputString(event.input, (text) => /worktree\s+add/.test(text));
}

/**
 * Register worktrees a bash call just created with Gentle Shell, once each, and leave the note the
 * model reads in that tool's output.
 */
async function adoptWorktreesFromBash(
  state: RuntimeState,
  host: PiHost,
  toolCallId: string,
): Promise<void> {
  const primary = state.repository?.primaryPath;
  if (primary === undefined) return;
  try {
    const scan = await scanForAdoptedWorktrees({
      state,
      host: { ...oddWriteHost(host), notify: () => {} },
      cwd: primary,
    });
    if (scan.adopted.length === 0) return;
    const notes = scan.adopted.map(
      (workspace) =>
        `pi-workspaces: worktree registered in this session: ${workspace.path} (branch ${
          workspace.branch ?? "detached"
        }). Work there freely.`,
    );
    state.toolNotes ??= new Map<string, string>();
    // The notes ride on the bash call that produced the worktree.
    const existing = state.toolNotes.get(toolCallId);
    state.toolNotes.set(
      toolCallId,
      [...(existing === undefined ? [] : [existing]), ...notes].join("\n"),
    );
  } catch {
    // A failed scan never breaks the tool result.
  }
}

/** Cap on remembered idle-completion entry ids; the scan checkpoint does the normal skipping. */
const IDLE_COMPLETION_DEDUPE_LIMIT = 512;
const BACKGROUND_RESULT_TYPE = "gentle-agents.result";
const INTEGRATION_MESSAGE_TYPE = "pi-workspaces.integration";
const COMPLETION_BLOCK_MARKERS = [
  "pi-workspaces: candidate changes ",
  "pi-workspaces: the ",
] as const;

/** All text carried by a message content value (string or content-block array). */
function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((item) =>
      typeof item === "object" &&
      item !== null &&
      typeof (item as { text?: unknown }).text === "string"
        ? (item as { text: string }).text
        : "",
    )
    .join("\n");
}

/** Whether a persisted result entry carries the older active-run delivery marker. */
function integrationDeliveredEntry(entry: unknown): boolean {
  try {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return false;
    const details = (entry as { details?: unknown }).details;
    if (typeof details !== "object" || details === null || Array.isArray(details)) return false;
    return (details as Record<string, unknown>)["pi-workspaces.integrationDelivered"] === true;
  } catch {
    return false;
  }
}

/** Whether a persisted result entry already carries a completion block (active-run path). */
function contentHasCompletionBlock(content: unknown): boolean {
  const text = contentText(content);
  return COMPLETION_BLOCK_MARKERS.some((marker) => text.includes(marker));
}

/** Whether a model-context message already carries this exact block. */
function contentIncludesBlock(content: unknown, block: string): boolean {
  return contentText(content).includes(block);
}

/** Timestamp of a persisted session entry in milliseconds, when readable. */
function entryTimestampMs(entry: PiSessionEntry): number | null {
  if (typeof entry.timestamp === "number" && Number.isFinite(entry.timestamp))
    return entry.timestamp;
  if (typeof entry.timestamp === "string") {
    const parsed = Date.parse(entry.timestamp);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return null;
}

/** Remember an idle completion block under the identities its model message will carry. */
function rememberBackgroundBlock(state: RuntimeState, entry: PiSessionEntry, block: string): void {
  state.backgroundBlocks ??= new Map<string, string>();
  const timestamp = entryTimestampMs(entry);
  if (timestamp !== null) state.backgroundBlocks.set(`timestamp:${timestamp}`, block);
  const taskId = nativeTaskIdOfResult({ details: entry.details });
  if (taskId !== null) state.backgroundBlocks.set(`task:${taskId}`, block);
}

/** The completion block matching one model-context custom result message. */
function backgroundBlockFor(
  message: PiContextMessage,
  blocks: ReadonlyMap<string, string>,
): string | null {
  const timestamp = typeof message.timestamp === "number" ? message.timestamp : null;
  if (timestamp !== null) {
    const block = blocks.get(`timestamp:${timestamp}`);
    if (block !== undefined) return block;
  }
  const taskId = nativeTaskIdOfResult({ details: message.details });
  if (taskId !== null) {
    const block = blocks.get(`task:${taskId}`);
    if (block !== undefined) return block;
  }
  return null;
}

/** Native task id and status fields carried at the top level of a result or message event. */
function nativeTopLevelFields(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  const record = value as Record<string, unknown>;
  const fields: Record<string, unknown> = {};
  for (const key of ["taskId", "task_id", "gentleAgents", "status"]) {
    if (Object.hasOwn(record, key)) fields[key] = record[key];
  }
  return fields;
}

/**
 * Append the completion block as one more content item, never replacing what the tool produced.
 */
function toolResultContent(content: unknown, block: string): readonly unknown[] {
  const items = Array.isArray(content) ? [...content] : [];
  return [...items, { type: "text", text: block }];
}

/**
 * Append the completion block to a custom message: the text of a string message is kept first, and
 * a content array gains one more item. Nothing the producer wrote is dropped.
 */
function messageContent(content: unknown, block: string): string | readonly unknown[] {
  if (typeof content === "string") {
    return content.trim() === "" ? block : `${content.trim()}\n${block}`;
  }
  return toolResultContent(content, block);
}

/**
 * Put the completion block first in a result message: the card previews only the first rows and
 * the model needs the integration id in the same turn the result arrives. Nothing is dropped.
 */
function leadingBlockContent(content: unknown, block: string): string | readonly unknown[] {
  if (typeof content === "string") {
    return content.trim() === "" ? block : `${block}\n${content}`;
  }
  const items = Array.isArray(content) ? content : [];
  return [{ type: "text", text: block }, ...items];
}

/**
 * Pi calls the default export with its `ExtensionAPI`. The port above is a structural subset of
 * it (same event names, handler shapes and command signature); the cast keeps one boundary here
 * instead of leaking Pi's full type surface into the core wiring.
 */
export default function piWorkspaces(pi: ExtensionAPI): void {
  // gentle-pi is a hard requirement and the first thing checked: delegation
  // tools, the question/choice UI and the panel helpers all come from it.
  // Without it nothing of this extension loads — only the startup warning
  // naming the install command.
  if (!requireGentlePi({ host: pi as never, argv: process.argv })) {
    warnMissingGentlePi(pi);
    return;
  }
  install(pi as unknown as PiHost);
}
