import type {
  DelegationAdapter,
  DelegationToolDescriptor,
  PrepareLaunch,
} from "../../../src/core/adapter/index.ts";
import {
  createGentleShellAdapter,
  GENTLE_SHELL_TARGET_VERSION,
} from "../../../src/core/adapter/index.ts";
import { createRootWorkspace } from "../../../src/core/lifecycle/index.ts";
import type { AdapterCapabilities } from "../../../src/core/roles/index.ts";
import type {
  AgentRole,
  DelegationRecord,
  IntegrationStatus,
  WorkspaceRecord,
} from "../../../src/core/types.ts";
import { type ConfigPatch, type LifecycleFixture, setupLifecycle } from "../lifecycle/helpers.ts";

/**
 * The delegation surface as the runtime reports it: the launch schema of the pinned Gentle Shell
 * revision plus the agent metadata the plugin declares.
 */
export const SHELL_TOOLS: DelegationToolDescriptor[] = [
  {
    name: "subagent_run",
    version: GENTLE_SHELL_TARGET_VERSION,
    parameters: ["agent", "task", "label", "context", "mode", "workspace_root", "repository_root"],
    agents: {
      worker: { role: "worker" },
      verify: { role: "verify" },
      explore: { role: "explore", capabilities: { readOnlyEnforced: true } },
      // A display name that mentions other roles: classification must ignore it.
      "worker-verify-helper": { role: "explore", capabilities: { readOnlyEnforced: true } },
      "review-impl": { role: "verify" },
      helper: { role: "assistant", capabilities: { write: true } },
    },
  },
  {
    name: "subagent_continue",
    version: GENTLE_SHELL_TARGET_VERSION,
    parameters: ["task_id", "prompt", "label", "mode"],
  },
];

export interface AdapterFixture extends LifecycleFixture {
  parent: WorkspaceRecord;
  adapter: DelegationAdapter;
}

/** Repository, registry and a persisted root workspace that delegates. */
export async function setupAdapter(patch: ConfigPatch = {}): Promise<AdapterFixture> {
  const fixture = await setupLifecycle(patch);
  const parent = await createRootWorkspace({ ...fixture.context(), name: "parent" });
  const adapter = createGentleShellAdapter();
  adapter.discover(SHELL_TOOLS);
  return { ...fixture, parent, adapter };
}

export interface DelegationExtras {
  taskId?: string;
  integrationStatus?: IntegrationStatus;
}

/** Registry record of one delegation attempt of the fixture's parent workspace. */
export function delegate(
  fixture: AdapterFixture,
  role: AgentRole,
  extras: DelegationExtras = {},
): DelegationRecord {
  return fixture.registry.delegations.create({
    role,
    parentWorkspaceId: fixture.parent.id,
    ...(extras.taskId === undefined ? {} : { taskId: extras.taskId }),
    ...(extras.integrationStatus === undefined
      ? {}
      : { integrationStatus: extras.integrationStatus }),
  });
}

/** Preparation input for one delegation attempt. */
export function prepareInput(
  fixture: AdapterFixture,
  delegation: DelegationRecord,
  capabilities?: AdapterCapabilities,
): PrepareLaunch {
  return {
    ...fixture.context(),
    parentWorkspaceId: fixture.parent.id,
    role: delegation.role,
    delegationId: delegation.id,
    ...(capabilities === undefined ? {} : { capabilities }),
  };
}
