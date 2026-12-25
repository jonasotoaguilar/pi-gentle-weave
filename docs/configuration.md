---
title: Configuration — piWorkspaces settings
owner: TBD
sources:
  - lib/config.ts
  - lib/config-host.ts
  - lib/provision/**
verified: f060f31
status: current
---

# Configuration

Configuration comes from the Pi settings surface this extension owns. Pi merges the global
`~/.pi/agent/settings.json` and the trusted project `.pi/settings.json`; the extension reads one
namespaced key, `piWorkspaces`, from each layer and applies them over the defaults, global layer
first, project layer second. Unknown keys are ignored instead of failing the session.

```json
{
  "piWorkspaces": {
    "strict": true,
    "provisioning": { "allowlist": [".env", "dist/**"], "nodeModules": "clone" }
  }
}
```

Every surface resolves the same configuration, so a workspace created from the `/workspace` panel,
one created by an ODD write and one created by delegation never disagree about it.

## Merge semantics

`resolveConfig` (in `lib/config-host.ts`) builds the effective configuration from the built-in
defaults and then each settings layer in precedence order, global before project. The behaviour
`tests/pi/config.test.ts` pins:

| Rule | Effect |
|---|---|
| Per-field fallback | A field a layer omits keeps the value from the layer below; the defaults are the bottom layer, so a partial nested object never drops its sibling defaults — `{ "retention": { "keepChangesets": false } }` keeps the default `maxConcurrentChildren` |
| Wrong types are ignored | A boolean field given a string, a string field given a number, a non-array `provisioning.allowlist` or `provisioning.dependencyDirs`, or a non-numeric `retention.maxConcurrentChildren` is dropped and the lower value survives. Nothing throws and the session is never failed |
| Unknown enum values are ignored | `adapter`, `provisioning.nodeModules` and every `rolePolicies` entry accept only their documented values; anything else keeps the lower value |
| Unknown keys are ignored | At the top level and inside every section. A key this version does not know, including one a later layer adds, is skipped instead of resetting a sibling |
| `naming.baseRef: null` is a value | `null` means "use the repository's configured base, then `HEAD`", so it overrides a lower layer instead of being treated as invalid. An empty or whitespace string is treated the same way |
| Lists are replaced wholesale | `provisioning.allowlist`, `provisioning.dependencyDirs` and the definition list of one hook name come from a single layer; two layers never concatenate. A string list keeps only its string entries; `dependencyDirs` also drops entries that are not safe basenames |
| Hook names merge one level deep | A layer that defines `before_reconcile` replaces that hook's whole list while an `after_reconcile` list from a lower layer survives. `hooks: {}` (or a `hooks` value that is not an object) leaves the lower layer's hooks alone |
| Malformed hook definitions are dropped | A definition without a non-empty `command` is skipped; `timeoutMs` is kept only when it is a number and `onFailure` only when it is `abort` or `warn` |

A layer without a `piWorkspaces` object contributes nothing, and the helpers never mutate the
layers they read.

## Fields and defaults

### Top level

| Key | Type | Default | Meaning |
|---|---|---|---|
| `enabled` | boolean | `true` | Master switch. When `false` nothing is created, nothing is blocked and every command explains the switch instead of acting |
| `strict` | boolean | `true` | Block a detectable unsupported write-capable delegation instead of warning and letting it run. Only `worker` launches are affected: `verify`, `explore` and every other agent the plugin does not manage are never blocked |
| `adapter` | `"auto"` \| `"off"` | `"auto"` | `auto` discovers the installed delegation tools; `off` leaves delegation untouched and isolation is not advertised |
| `debug` | boolean | `false` | Opt-in debug log. `true` appends bounded lifecycle event lines to `<stateDir>/debug.log`; `false` touches no log file (see [Debug log](#debug-log)) |

### `rolePolicies`

Isolation policy per classified role. Allowed values: `isolated_write`, `isolated_verify`,
`untouched`, `blocked`.

The plugin manages only `worker` launches. Every other agent — `verify`, `explore`, review and
judge agents, and any agent it does not know — is left exactly as the model wrote it: no child
worktree, no delegation row, no lease, no guard and no refusal, whatever `workspace_root` or
`repository_root` it carries. `verify`, `explore` and `unknown` therefore always resolve to
`untouched` whatever their entry says; only the `worker` entry takes effect.

| Key | Default |
|---|---|
| `rolePolicies.worker` | `"isolated_write"` |
| `rolePolicies.verify` | `"untouched"` |
| `rolePolicies.explore` | `"untouched"` |
| `rolePolicies.unknown` | `"untouched"` |

The former value `parent_readonly` is retired in favour of `untouched`. An older settings file that
still carries it is ignored as an unknown enum value, so the layer below keeps its policy; nothing
is downgraded and nothing is silently isolated. `isolated_verify` is still accepted for backwards
compatibility but is inert: configured entries for `verify`, `explore` and `unknown` have no effect.
`untouched` is also accepted for `worker`, which leaves worker launches exactly as the model wrote
them.

### `layout`

| Key | Type | Default | Meaning |
|---|---|---|---|
| `layout.root` | string | `".pi-worktrees"` | Directory that holds every project's worktrees: `<root>/<project>/<slug>-<short-id>` for workspaces and `<root>/<project>/.workers/<id>` for delegated worker worktrees. Relative to the primary checkout's parent unless absolute. A value containing a `..` segment is ignored and the lower layer's value is kept |

### `naming`

| Key | Type | Default | Meaning |
|---|---|---|---|
| `naming.baseRef` | string \| null | `null` | Base ref for new workspaces; `null` uses the repository's configured base and then `HEAD` |

Branch renaming on ODD identification is deliberately not automated: renaming a branch the moment an
ODD identifies a workspace would disturb existing Git and stacked-PR workflows, so a branch is only
renamed by an explicit relocation request, and a published branch is never renamed automatically.

A root workspace's branch derives from its slug plus its short id; no setting changes that.

### `relocation`

| Key | Type | Default | Meaning |
|---|---|---|---|
| `relocation.deferred` | boolean | `true` | `true` changes the display name immediately and records `pendingMove`, applying the physical move only at a safe boundary; `false` moves at once when the prerequisites hold (see [Deferred relocation](#deferred-relocation)) |

#### Deferred relocation

`relocation.deferred` decides when a rename that changes the physical path is applied.

- With `true` (the default) the display name and the recorded intent change immediately and the
  directory move waits: `relocateWorkspace` stores `pendingMove` and it is applied at a safe boundary.
  Startup reconciliation (`reconcileOnStartup`, run by the Pi bootstrap) applies the recorded moves,
  so the move happens without user action the next time Pi starts for the project;
  `applyPendingMoves` is the public entry point for a caller that is not already reconciling.
- With `false` the move happens during the rename, immediately, when the prerequisites hold.

The prerequisites are checked again for every recorded move: no writer lease, no active child
workspace, no pending or integrating integration, no unresolved reconciliation, a supported
`git worktree move`, an existing source directory and a free destination. When any of them fails the
workspace keeps its current path and its `pendingMove` and the operation refuses instead of copying
or deleting anything. Every applied move is journalled (`workspace_relocate`) and reconciled against
the worktree's identity marker, so repeating `applyPendingMoves` is safe and a second run is a
no-op. A published branch is never renamed automatically.

### `provisioning`

| Key | Type | Default | Meaning |
|---|---|---|---|
| `provisioning.allowlist` | string[] | `[".env", ".env.*", ".npmrc", ".yarnrc", ".yarnrc.yml", ".pnpmrc", "config/master.key", "config/credentials/*.key", "GoogleService-Info.plist", "google-services.json"]` | Repository-relative ignored files or globs copied privately into a new workspace when it is created. Entries are validated (no traversal, absolute paths, `.git` or `node_modules`), missing entries are skipped, and a file already present in the workspace wins |
| `provisioning.dependencyDirs` | string[] | `["node_modules", ".venv", "venv", "vendor", "target", "deps", "_build", ".build", ".gradle", ".terraform"]` | Safe basenames of ignored dependency directories auto-detected at any depth in the source worktree and provisioned in the new workspace with the configured strategy. Entries with path separators, `..`, NUL bytes or absolute paths are rejected. Lists are replaced wholesale; an empty list disables dependency provisioning |
| `provisioning.nodeModules` | `"private"` \| `"clone"` \| `"symlink"` | `"symlink"` | Dependency-reuse strategy for a new workspace. `symlink` creates a real dependency directory whose top-level entries (and `@scope` children) link into the source tree, never a single root directory symlink; `clone` probes reflinks and falls back to a private copy; `private` copies. Reuse is validated per directory and falls back automatically to clone then private instead of failing creation |

Root workspaces and ODD workspaces are provisioned on creation from the repository's primary
checkout; delegated worker children are provisioned from their parent worktree. Provisioning runs
before the workspace is reported created, and a provisioning failure marks the creation failed.

The default allowlist copies the common ignored local configuration needed by tests: `.env`,
`.env.*`, `.npmrc`, `.yarnrc`, `.yarnrc.yml`, `.pnpmrc`, `config/master.key`,
`config/credentials/*.key`, `GoogleService-Info.plist` and `google-services.json`. Copies are private
(dereferenced regular files, never symlinks), preserve restrictive modes, and keep rejecting
traversal, symlink escapes and reserved `.git` / `node_modules` entries; missing entries are skipped
and a file already present in the workspace wins.

Dependency provisioning is multi-language: provisioning auto-detects ignored directories whose
basename is in `provisioning.dependencyDirs` at any depth in the source worktree (for example
nested monorepo `node_modules` and root or nested `.venv`, `vendor`, `target`, `deps`, `_build`,
`.build`, `.gradle` and `.terraform`). Discovery uses Git's ignored listing
(`git ls-files --others --ignored --exclude-standard --directory --no-empty-directory`) with a
root-level fallback for non-Git sources; tracked paths are skipped, matched dependency directories
are never descended into, and missing or empty directories are skipped without failing creation.

The `symlink` strategy is aligned with the Gentle Shell verifier preparer: each dependency
directory is a real directory of individually linked top-level entries (with `@scope` directories
kept real and their children linked), and `node_modules` is a real `node_modules` directory of
individually linked top-level entries, so `git ls-files --others --ignored --exclude-standard
--directory --no-empty-directory` reports `node_modules/` and the preparer can discover and mirror
it; raw relative symlink targets in the source tree are preserved and dangling targets are skipped.
Before reusing a source directory, provisioning checks that it is readable and that its platform
marker (when present) matches the current platform and its recorded source identity still
resolves; for `node_modules`, lockfiles, `package.json`, workspace manifests, package manager and
declared dependencies must also match. A platform marker (`.pi-workspaces-platform.json`) is
written per provisioned directory, only in the new workspace's own real directory, recording the
platform signature and source worktree identity; the source worktree and its dependency
directories are never modified. When validation or linking fails, provisioning falls back
automatically to a reflink clone and then a private copy, and records the applied strategy in the
manifest. A missing source dependency directory leaves provisioning without that tree instead of
failing creation, and an existing destination tree wins.

`private` copies the dependency tree without hardlinks. `clone` probes reflink support on the
first file and falls back to a private copy when the filesystem does not support it.

### `hooks`

`hooks` maps a hook name to an ordered list of definitions. An empty object is the default: no hook
runs. Hook commands only run in an explicitly trusted context; a hook from an untrusted checkout is
refused.

| Hook name | When it runs |
|---|---|
| `before_workspace_create` | before a workspace (and its worktree) is created |
| `after_workspace_create` | after a workspace is created |
| `before_agent_start` | before a delegated agent starts |
| `after_agent_finish` | after a delegated agent finishes |
| `before_reconcile` | before a changeset is integrated |
| `after_reconcile` | after a changeset is integrated |
| `on_conflict` | when integration reports a conflict |
| `before_workspace_remove` | before a guarded removal |
| `after_workspace_remove` | after a guarded removal |
| `on_workspace_resume` | when a suspended workspace is resumed |
| `before_workspace_move` | before a physical relocation |
| `after_workspace_move` | after a physical relocation |

A definition has a required `command` (run through the shell) and two optional fields:

| Field | Type | Default | Meaning |
|---|---|---|---|
| `timeoutMs` | number | `30000` | Per-hook timeout; a hook that exceeds it is killed with its process group |
| `onFailure` | `"abort"` \| `"warn"` | `"abort"` | `abort` stops the operation and throws, `warn` records the failure and continues |

```json
{
  "piWorkspaces": {
    "hooks": {
      "before_reconcile": [
        { "command": "npm run lint", "onFailure": "warn", "timeoutMs": 120000 }
      ]
    }
  }
}
```

A hook receives its context both on stdin (a JSON document `{ "hook": …, "context": … }`) and in
the environment: `PI_WORKSPACE_HOOK_NAME`, `PI_WORKSPACE_ROLE`, `PI_WORKSPACE_REPOSITORY_ID`,
`PI_WORKSPACE_PATH`, `PI_WORKSPACE_TRUSTED`, plus `PI_WORKSPACE_ID`,
`PI_WORKSPACE_PARENT_ID`, `PI_WORKSPACE_SESSION_ID`, `PI_WORKSPACE_SNAPSHOT_ID`,
`PI_WORKSPACE_PARENT_PATH` and `PI_WORKSPACE_STATUS` when they apply. The child process otherwise
inherits only a minimal allowlisted base environment (`PATH`, `HOME`, `USER`, `LOGNAME`,
`USERPROFILE`, `SHELL`, `TMPDIR`, `TEMP`, `TMP`, `LANG`, `LC_ALL`, `TERM`, `SystemRoot`, `ComSpec`,
`PATHEXT`, `WINDIR`); other process variables such as API keys or tokens are not passed to hooks.
stdout and stderr are bounded (16 KiB each by default).

### `retention`

| Key | Type | Default | Meaning |
|---|---|---|---|
| `retention.keepChangesets` | boolean | `true` | Keep captured changesets instead of discarding them after integration |
| `retention.maxConcurrentChildren` | number | `4` | Bound on concurrently active child workspaces per parent; creating one beyond the bound fails |

### `contentQuality`

Policy for the Content Quality module: which content surfaces and rules are evaluated and how
much feedback a tool call or a session may produce. The `surfaces` and `rules`
maps merge per key over the layer below, while `exclusions` is replaced as a whole like the
other lists. Unknown surfaces, unknown rule ids and invalid values are ignored, so the lower
layer's value survives.

Only the automatic edit/write feedback hooks are gated by `enabled`
(`lib/content-quality/toggle.ts:effectiveHooksEnabled`); the `content-quality` skill and the
`comments_audit` tool work regardless of it (only the package master switch
`piWorkspaces.enabled=false` disables the audit, writing nothing). The hooks are **off by default**, in layers: the built-in
default is `false` (`defaultContentQualityConfig`); a global user setting can turn them on
for every project; a project setting overrides the global one; and the per-repo
`/content-quality on|off|reset` marker (one managed comment line in the common git
`info/exclude`, shared by linked worktrees, never tracked, via `lib/commands.ts`) overrides
both config directions, with `reset` clearing the marker back to the config value. The
running session picks a toggle up immediately.

| Key | Type | Default | Meaning |
|---|---|---|---|
| `contentQuality.enabled` | boolean | `false` | Opt-in switch for the automatic Content Quality feedback hooks only; `false` (the default) silences edit/write feedback, while the skill and `comments_audit` still work (the audit answers only to the package master switch `piWorkspaces.enabled`). Layers: built-in default off → global config on → project config override → per-repo `/content-quality` marker override |
| `contentQuality.surfaces` | record | `{ "comment": "on", "docstring": "on" }` | On/off switch per content surface (`comment`, `docstring`); a rule on an off surface never produces findings |
| `contentQuality.rules` | record | `{}` | Per-rule enablement override (`"on"` or `"off"`) by rule id such as `CQ-COM-001`; all rules default to `"on"`. Other values (including legacy `"note"`/`"review"`) and unknown ids are ignored. Orthogonal to per-rule severity (`error`/`warning`/`info`), which the catalog assigns and feedback displays |
| `contentQuality.exclusions` | string[] | `[]` | Extra path globs excluded from Content Quality on top of the built-in structural allowlist (license headers, generated files, vendored trees, lockfiles, minified files, snapshots and fixtures, test files and test roots, build/coverage/tool output dirs, i18n catalogs); replaced wholesale per layer |
| `contentQuality.maxFindingsPerToolCall` | number | `3` | Maximum findings reported for one tool call. Must be a positive integer |
| `contentQuality.maxFindingsPerSession` | number | `12` | Maximum findings reported per session. Must be a positive integer |
| `contentQuality.maxContentBytesPerCall` | number | `65536` | Maximum content bytes evaluated per tool call (64 KiB). Must be a positive integer |

## State directory

The durable state directory (registry database and lock files) defaults to `~/.pi/workspaces` and
is overridden with the `PI_WORKSPACES_STATE_DIR` environment variable. Every entry point reads the
same variable, so all of them must agree on it.

## Debug log

`debug: true` turns on the opt-in debug log. Every lifecycle operation appends one line per event to
`<stateDir>/debug.log`, where the state directory is the durable one described above. Two files are
kept at most: `debug.log` and one rotated generation `debug.log.1`.

A line is `<ISO-8601 UTC timestamp> <event> <field>=<value>…` and the events are `create`,
`relocate`, `pending-move`, `remove` and `restore`. The only fields a line may carry, in this order,
are `workspace`, `repository`, `kind`, `path`, `fromPath`, `toPath`, `branch`, `outcome`,
`durationMs` and `reason`. Anything else a caller passes is dropped.

The log never records file contents, diffs, hook commands or payload bodies, credentials, or any
other free-form payload: values are collapsed to a single line, truncated to 200 characters, and a
single line can never exceed the cap. Each file is capped at 64 KiB and rotates instead of growing.
A write failure is swallowed, because the log must never fail the operation being diagnosed. With
`debug: false` the log is a no-op: no file is created and no directory is touched.

## Inspecting the session

`/workspace-status` prints a short read-only report, as `key: value` lines: the writer lease of the
workspace this session is bound to, the pending integrations, the unfinished journal operations
with their recovery action, and a closing `problems:` that lists what needs attention or says
`none`. It does not echo the configuration; read the settings file for that.

`lib/diagnostics/index.ts` builds the report and `renderDiagnostics(report)` renders it as stable
lines.
