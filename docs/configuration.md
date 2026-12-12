# Configuration

Configuration comes from the Pi settings surface this extension owns. Pi merges the global
`~/.pi/agent/settings.json` and the trusted project `.pi/settings.json`; the extension reads one
namespaced key, `piWorkspaces`, from each layer and applies them over the defaults, global layer
first, project layer second. Unknown keys are ignored instead of failing the session.

```json
{
  "piWorkspaces": {
    "strict": true,
    "provisioning": { "allowlist": ["dist/**"], "nodeModules": "clone" }
  }
}
```

The launcher (`pi-workspaces`) and the extension resolve the same surface, so a workspace created
by the launcher and a session routed by the extension never disagree about the configuration.

## Merge semantics

`resolveConfig` (in `src/pi/config.ts`) builds the effective configuration from the built-in
defaults and then each settings layer in precedence order, global before project. The behaviour
`tests/pi/config.test.ts` pins:

| Rule | Effect |
|---|---|
| Per-field fallback | A field a layer omits keeps the value from the layer below; the defaults are the bottom layer, so a partial nested object never drops its sibling defaults — `{ "layout": { "provisionalDir": "x" } }` keeps the default `identifiedDirSuffix` and `childRoot` |
| Wrong types are ignored | A boolean field given a string, a string field given a number, a non-array `provisioning.allowlist` or a non-numeric `retention.maxConcurrentChildren` is dropped and the lower value survives. Nothing throws and the session is never failed |
| Unknown enum values are ignored | `adapter`, `provisioning.nodeModules` and every `rolePolicies` entry accept only their documented values; anything else keeps the lower value |
| Unknown keys are ignored | At the top level and inside every section. A key this version does not know, including one a later layer adds, is skipped instead of resetting a sibling |
| `naming.baseRef: null` is a value | `null` means "use the repository's configured base, then `HEAD`", so it overrides a lower layer instead of being treated as invalid. An empty or whitespace string is treated the same way |
| Lists are replaced wholesale | `provisioning.allowlist` and the definition list of one hook name come from a single layer; two layers never concatenate. A string list keeps only its string entries |
| Hook names merge one level deep | A layer that defines `before_reconcile` replaces that hook's whole list while an `after_reconcile` list from a lower layer survives. `hooks: {}` (or a `hooks` value that is not an object) leaves the lower layer's hooks alone |
| Malformed hook definitions are dropped | A definition without a non-empty `command` is skipped; `timeoutMs` is kept only when it is a number and `onFailure` only when it is `abort` or `warn` |

A layer without a `piWorkspaces` object contributes nothing, and the helpers never mutate the
layers they read.

## Fields and defaults

### Top level

| Key | Type | Default | Meaning |
|---|---|---|---|
| `enabled` | boolean | `true` | Master switch. When `false` nothing is created, nothing is blocked and every command explains the switch instead of acting |
| `strict` | boolean | `true` | Block a detectable unsupported write-capable delegation instead of warning and letting it run. Only `worker` and `verify` launches are affected: an agent the plugin does not manage is never blocked |
| `adapter` | `"auto"` \| `"off"` | `"auto"` | `auto` discovers the installed delegation tools; `off` leaves delegation untouched and isolation is not advertised |
| `debug` | boolean | `false` | Opt-in debug log. `true` appends bounded lifecycle event lines to `<stateDir>/debug.log`; `false` touches no log file (see [Debug log](#debug-log)) |

### `rolePolicies`

Isolation policy per classified role. Allowed values: `isolated_write`, `isolated_verify`,
`untouched`, `blocked`.

The plugin manages only `worker` and `verify` launches. Every other agent — `explore`, review and
judge agents, and any agent it does not know — is left exactly as the model wrote it: no child
worktree, no delegation row, no lease and no refusal, whatever `workspace_root` or
`repository_root` it carries. `explore` and `unknown` therefore resolve to `untouched` whatever
their entry says; only the `worker` and `verify` entries take effect.

| Key | Default |
|---|---|
| `rolePolicies.worker` | `"isolated_write"` |
| `rolePolicies.verify` | `"isolated_verify"` |
| `rolePolicies.explore` | `"untouched"` |
| `rolePolicies.unknown` | `"untouched"` |

The former value `parent_readonly` is retired in favour of `untouched`. An older settings file that
still carries it is ignored as an unknown enum value, so the layer below keeps its policy; nothing
is downgraded and nothing is silently isolated. `untouched` is also accepted for `worker` or
`verify`, which leaves those launches exactly as the model wrote them.

### `layout`

| Key | Type | Default | Meaning |
|---|---|---|---|
| `layout.provisionalDir` | string | `".pi-worktrees"` | Directory under the primary checkout's parent that holds unnamed provisional workspaces |
| `layout.identifiedDirSuffix` | string | `"-worktrees"` | Suffix appended to the project name for identified workspaces: `<parent>/<project>-worktrees/<slug>-<short-id>` |
| `layout.childRoot` | string | `".pi-worktrees/.children"` | Root for temporary worker and verify worktrees, relative to the primary checkout's parent unless absolute |

### `naming`

| Key | Type | Default | Meaning |
|---|---|---|---|
| `naming.provisionalBranchPrefix` | string | `"workspace/"` | Branch prefix of a new workspace |
| `naming.baseRef` | string \| null | `null` | Base ref for new workspaces; `null` uses the repository's configured base and then `HEAD` |

Branch renaming on ODD identification is deliberately not automated: renaming a branch the moment an
ODD identifies a workspace would disturb existing Git and stacked-PR workflows, so a branch is only
renamed by an explicit relocation request, and a published branch is never renamed automatically.

The former `naming.renameBranchOnIdentify` key is removed, not merely inert. An earlier version
documented it as an opt-in to rename the branch when an ODD first identified a workspace, but no
code ever read it, so it promised a behaviour that did not exist. It is now an unknown key: if it is
still present in a settings file it is ignored without error and cannot enable automatic branch
renaming, which keeps the no-automatic-second-ODD-rename invariant intact
(`tests/pi/config.test.ts`, `tests/core/naming/naming.test.ts`).

### `relocation`

| Key | Type | Default | Meaning |
|---|---|---|---|
| `relocation.deferred` | boolean | `true` | `true` changes the display name immediately and records `pendingMove`, applying the physical move only at a safe boundary; `false` moves at once when the prerequisites hold (see [Deferred relocation](#deferred-relocation)) |

#### Deferred relocation

`relocation.deferred` decides when a rename that changes the physical path is applied.

- With `true` (the default) the display name and the recorded intent change immediately and the
  directory move waits: `relocateWorkspace` stores `pendingMove` and it is applied at a safe boundary.
  Startup reconciliation (`reconcileOnStartup`, run by the launcher and by the Pi bootstrap) applies
  the recorded moves, so the move happens without user action the next time the launcher runs or Pi
  starts for the project; `applyPendingMoves` is the public entry point for a caller that is not
  already reconciling.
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
| `provisioning.allowlist` | string[] | `[]` | Repository-relative ignored files or globs that may be copied privately into a new workspace |
| `provisioning.nodeModules` | `"private"` \| `"clone"` \| `"symlink"` | `"private"` | Dependency-reuse strategy for a new workspace |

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
`PI_WORKSPACE_PARENT_PATH` and `PI_WORKSPACE_STATUS` when they apply. stdout and stderr are
bounded (16 KiB each by default).

### `retention`

| Key | Type | Default | Meaning |
|---|---|---|---|
| `retention.keepChangesets` | boolean | `true` | Keep captured changesets instead of discarding them after integration |
| `retention.maxConcurrentChildren` | number | `4` | Bound on concurrently active child workspaces per parent; creating one beyond the bound fails |

## State directory

The durable state directory (registry database and lock files) defaults to `~/.pi/workspaces` and
is overridden with the `PI_WORKSPACES_STATE_DIR` environment variable. The launcher and the
extension read the same variable, so they must agree on it.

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

## Inspecting the effective configuration

`/workspace-status` reports whether the extension is enabled, the resolved `strict` and `adapter`
values, the pinned versions and the detected adapter capabilities, together with the session
mapping, leases, pending integrations and incomplete journal entries.

`src/core/diagnostics/index.ts` produces a structured report of the effective configuration
(including every field above, with hook definitions reduced to their count so commands are never
printed) plus the workspace mapping, pending integrations, unresolved journal entries with their
recovery actions and the list of unavailable capabilities. `renderDiagnostics(report)` returns the
same information as stable `key: value` lines.
