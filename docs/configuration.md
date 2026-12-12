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

## Fields and defaults

### Top level

| Key | Type | Default | Meaning |
|---|---|---|---|
| `enabled` | boolean | `true` | Master switch. When `false` nothing is created, nothing is blocked and every command explains the switch instead of acting |
| `strict` | boolean | `true` | Block a detectable unsupported write-capable delegation instead of warning and registering it |
| `adapter` | `"auto"` \| `"off"` | `"auto"` | `auto` discovers the installed delegation tools; `off` leaves delegation untouched and isolation is not advertised |
| `debug` | boolean | `false` | Parsed and reported by the diagnostics; no debug log sink is implemented yet |

### `rolePolicies`

Isolation policy per classified role. Allowed values: `isolated_write`, `isolated_verify`,
`parent_readonly`, `blocked`.

| Key | Default |
|---|---|
| `rolePolicies.worker` | `"isolated_write"` |
| `rolePolicies.verify` | `"isolated_verify"` |
| `rolePolicies.explore` | `"parent_readonly"` |
| `rolePolicies.unknown` | `"blocked"` |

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
| `naming.renameBranchOnIdentify` | boolean | `false` | Parsed and reported only: no code path renames a branch when an ODD identifies a workspace, and a published branch is never renamed automatically (`tests/core/lifecycle/transitions.test.ts`) |

### `relocation`

| Key | Type | Default | Meaning |
|---|---|---|---|
| `relocation.deferred` | boolean | `true` | Parsed and reported by the diagnostics; relocation is currently always explicit, so this flag does not change behavior yet |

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

## Inspecting the effective configuration

`/workspace-status` reports whether the extension is enabled, the resolved `strict` and `adapter`
values, the pinned versions and the detected adapter capabilities, together with the session
mapping, leases, pending integrations and incomplete journal entries.

`src/core/diagnostics/index.ts` produces a structured report of the effective configuration
(including every field above, with hook definitions reduced to their count so commands are never
printed) plus the workspace mapping, pending integrations, unresolved journal entries with their
recovery actions and the list of unavailable capabilities. `renderDiagnostics(report)` returns the
same information as stable `key: value` lines.
