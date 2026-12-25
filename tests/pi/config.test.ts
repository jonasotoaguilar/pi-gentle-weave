import { describe, expect, it } from "vitest";
import { defaultConfig, type WorkspaceConfig } from "../../lib/config.ts";
import { resolveConfig, SETTINGS_KEY } from "../../lib/config-host.ts";
import { resolvePolicy } from "../../lib/roles/index.ts";

/** The documented defaults with one or more deliberate changes, for whole-object assertions. */
function expected(mutate: (config: WorkspaceConfig) => void): WorkspaceConfig {
  const config = structuredClone(defaultConfig);
  mutate(config);
  return config;
}

function layer(value: unknown): Record<string, unknown> {
  return { [SETTINGS_KEY]: value };
}

const DEFAULT_ALLOWLIST = [
  ".env",
  ".env.*",
  ".npmrc",
  ".yarnrc",
  ".yarnrc.yml",
  ".pnpmrc",
  "config/master.key",
  "config/credentials/*.key",
  "GoogleService-Info.plist",
  "google-services.json",
];
const DEFAULT_DEPENDENCY_DIRS = [
  "node_modules",
  ".venv",
  "venv",
  "vendor",
  "target",
  "deps",
  "_build",
  ".build",
  ".gradle",
  ".terraform",
];

describe("resolveConfig defaults", () => {
  it("ships the documented provisioning defaults for allowlist, dependency dirs and node_modules", () => {
    expect(defaultConfig.provisioning).toEqual({
      allowlist: DEFAULT_ALLOWLIST,
      dependencyDirs: DEFAULT_DEPENDENCY_DIRS,
      nodeModules: "symlink",
    });
    const config = resolveConfig(layer({ provisioning: { allowlist: [".env.local"] } }));
    expect(config.provisioning).toEqual({
      allowlist: [".env.local"],
      dependencyDirs: DEFAULT_DEPENDENCY_DIRS,
      nodeModules: "symlink",
    });
  });

  it("ships verify untouched and keeps a configured verify policy inert", () => {
    expect(defaultConfig.rolePolicies.verify).toBe("untouched");
    for (const policy of ["isolated_verify", "isolated_write", "blocked"] as const) {
      const config = resolveConfig(layer({ rolePolicies: { verify: policy } }));
      expect(resolvePolicy("verify", config)).toBe("untouched");
    }
  });

  it("returns the documented defaults when no layer supplies the namespace", () => {
    for (const args of [
      [],
      [{}],
      [layer({})],
      [null, undefined, 42, "settings", [] as unknown[]],
      [layer("not-an-object")],
      [layer([])],
    ]) {
      expect(resolveConfig(...args)).toEqual(defaultConfig);
    }
  });

  it("ignores unknown keys at every level", () => {
    const config = resolveConfig(
      layer({
        surprise: true,
        layout: { surprise: "x", root: "custom-root" },
        naming: { surprise: 1 },
        provisioning: { surprise: [] },
        hooks: { not_a_hook: [{ command: "echo nope" }] },
      }),
    );
    expect(config).toEqual(
      expected((value) => {
        value.layout.root = "custom-root";
      }),
    );
  });

  it("ignores the removed naming.renameBranchOnIdentify key instead of crashing", () => {
    const config = resolveConfig(
      layer({ naming: { renameBranchOnIdentify: true, baseRef: "origin/main" } }),
    );

    expect(config).not.toHaveProperty("naming.renameBranchOnIdentify");
    expect(config.naming).toEqual({
      ...defaultConfig.naming,
      baseRef: "origin/main",
    });
  });
});

describe("resolveConfig layer merging", () => {
  it("overrides every scalar and nested section", () => {
    const config = resolveConfig(
      layer({
        enabled: false,
        strict: false,
        adapter: "off",
        debug: true,
        rolePolicies: {
          worker: "blocked",
          verify: "untouched",
          explore: "blocked",
          unknown: "isolated_write",
        },
        layout: {
          root: "managed-trees",
        },
        naming: {
          baseRef: "origin/main",
        },
        relocation: { deferred: false },
        provisioning: {
          allowlist: [".env", "dist/**"],
          dependencyDirs: [".venv", "vendor"],
          nodeModules: "clone",
        },
        hooks: {
          before_reconcile: [{ command: "npm run lint", onFailure: "warn", timeoutMs: 120000 }],
        },
        retention: { keepChangesets: false, maxConcurrentChildren: 2 },
      }),
    );

    expect(config).toEqual(
      expected((value) => {
        value.enabled = false;
        value.strict = false;
        value.adapter = "off";
        value.debug = true;
        value.rolePolicies = {
          worker: "blocked",
          verify: "untouched",
          explore: "blocked",
          unknown: "isolated_write",
        };
        value.layout = {
          root: "managed-trees",
        };
        value.naming = {
          baseRef: "origin/main",
        };
        value.relocation = { deferred: false };
        value.provisioning = {
          allowlist: [".env", "dist/**"],
          dependencyDirs: [".venv", "vendor"],
          nodeModules: "clone",
        };
        value.hooks = {
          before_reconcile: [{ command: "npm run lint", onFailure: "warn", timeoutMs: 120000 }],
        };
        value.retention = { keepChangesets: false, maxConcurrentChildren: 2 };
      }),
    );
  });

  it("applies layers in order: the later layer wins, the earlier layer fills the gaps", () => {
    const config = resolveConfig(
      layer({
        strict: false,
        layout: { root: "global-trees" },
        naming: { baseRef: "origin/main" },
      }),
      layer({
        adapter: "off",
        layout: { root: "project-trees" },
      }),
    );

    expect(config).toEqual(
      expected((value) => {
        value.strict = false;
        value.adapter = "off";
        value.layout.root = "project-trees";
        value.naming.baseRef = "origin/main";
      }),
    );
  });

  it("an absent enabled key keeps the value from below instead of resetting it", () => {
    const config = resolveConfig(layer({ enabled: false }), layer({ strict: false }));
    expect(config.enabled).toBe(false);
    expect(config.strict).toBe(false);
  });

  it("lets an explicit null baseRef select the repository's configured base", () => {
    const config = resolveConfig(
      layer({ naming: { baseRef: "origin/main" } }),
      layer({ naming: { baseRef: null } }),
    );
    expect(config.naming.baseRef).toBeNull();
  });
});

describe("resolveConfig invalid input", () => {
  it("ignores wrong types, nulls, arrays and invalid enum values instead of crashing", () => {
    const config = resolveConfig(
      layer({
        enabled: "false",
        strict: null,
        adapter: "sometimes",
        debug: [],
        rolePolicies: ["worker"],
        layout: "custom",
        naming: [],
        relocation: null,
        provisioning: [".env"],
        hooks: "echo nope",
        retention: 4,
      }),
    );
    expect(config).toEqual(defaultConfig);
  });

  it("ignores invalid nested fields without corrupting neighbouring keys", () => {
    const config = resolveConfig(
      layer({
        rolePolicies: {
          worker: "isolated_write_please",
          verify: null,
          explore: 3,
          unknown: "parent_readonly",
        },
        layout: { root: [] },
        naming: { baseRef: 42 },
        relocation: { deferred: "no" },
        provisioning: {
          allowlist: "dist/**",
          dependencyDirs: "vendor",
          nodeModules: "private",
        },
        retention: { keepChangesets: "no", maxConcurrentChildren: "2" },
      }),
    );
    expect(config).toEqual(
      expected((value) => {
        value.provisioning.nodeModules = "private";
      }),
    );
  });

  it("ignores a layout.root that traverses with `..` and keeps the lower layer's value", () => {
    expect(resolveConfig(layer({ layout: { root: "../outside" } })).layout.root).toBe(
      defaultConfig.layout.root,
    );
    expect(
      resolveConfig(
        layer({ layout: { root: "global-trees" } }),
        layer({ layout: { root: "custom/../outside" } }),
      ).layout.root,
    ).toBe("global-trees");
    expect(resolveConfig(layer({ layout: { root: "/var/trees" } })).layout.root).toBe("/var/trees");
  });

  it("keeps the lower layer's value when a higher layer has a wrong type", () => {
    const config = resolveConfig(
      layer({
        naming: { baseRef: "origin/main" },
        layout: { root: "global-trees" },
        provisioning: {
          allowlist: ["dist/**"],
          dependencyDirs: ["vendor"],
          nodeModules: "clone",
        },
        rolePolicies: { worker: "blocked" },
        hooks: { before_reconcile: [{ command: "npm run lint" }] },
      }),
      layer({
        naming: { baseRef: 42 },
        layout: { root: [] },
        provisioning: { allowlist: 9, dependencyDirs: 9, nodeModules: true },
        rolePolicies: { worker: "anything" },
        hooks: { before_reconcile: "npm run test" },
      }),
    );

    expect(config.naming.baseRef).toBe("origin/main");
    expect(config.layout.root).toBe("global-trees");
    expect(config.provisioning).toEqual({
      allowlist: ["dist/**"],
      dependencyDirs: ["vendor"],
      nodeModules: "clone",
    });
    expect(config.rolePolicies.worker).toBe("blocked");
    expect(config.hooks).toEqual({ before_reconcile: [{ command: "npm run lint" }] });
  });

  it("treats the retired parent_readonly policy as an unknown value", () => {
    const config = resolveConfig(layer({ rolePolicies: { worker: "parent_readonly" } }));

    expect(config.rolePolicies.worker).toBe(defaultConfig.rolePolicies.worker);
  });

  it("merges a partial nested object field by field, keeping sibling defaults", () => {
    const config = resolveConfig(
      layer({
        naming: { baseRef: "origin/main" },
        retention: { maxConcurrentChildren: 1 },
        rolePolicies: { verify: "blocked" },
      }),
    );

    expect(config).toEqual(
      expected((value) => {
        value.naming.baseRef = "origin/main";
        value.retention.maxConcurrentChildren = 1;
        value.rolePolicies.verify = "blocked";
      }),
    );
    expect(config.retention.keepChangesets).toBe(defaultConfig.retention.keepChangesets);
  });
});

describe("resolveConfig hooks and allowlists", () => {
  it("replaces one hook's definition list wholesale and merges hook names one level deep", () => {
    const config = resolveConfig(
      layer({
        hooks: {
          before_reconcile: [{ command: "npm run lint" }],
          after_reconcile: [{ command: "npm run build" }],
        },
      }),
      layer({
        hooks: { before_reconcile: [{ command: "npm run lint:ci" }, { command: "npm test" }] },
      }),
    );

    expect(config.hooks).toEqual({
      before_reconcile: [{ command: "npm run lint:ci" }, { command: "npm test" }],
      after_reconcile: [{ command: "npm run build" }],
    });
  });

  it("keeps lower-layer hook lists when a higher layer defines none", () => {
    const base = layer({
      hooks: {
        before_reconcile: [{ command: "npm run lint" }],
        on_conflict: [{ command: "npm run report" }],
      },
    });

    for (const hooks of [{}, "nope", [], { not_a_hook: [{ command: "echo nope" }] }]) {
      const config = resolveConfig(base, layer({ hooks }));
      expect(config.hooks).toEqual({
        before_reconcile: [{ command: "npm run lint" }],
        on_conflict: [{ command: "npm run report" }],
      });
    }
  });

  it("filters malformed hook definitions and keeps valid optional fields", () => {
    const config = resolveConfig(
      layer({
        hooks: {
          after_agent_finish: [
            { command: "npm run verify", timeoutMs: 5000, onFailure: "warn" },
            { command: "   " },
            { timeoutMs: 1000 },
            { command: 7 },
            "npm test",
            { command: "npm run report", timeoutMs: "10", onFailure: "sometimes" },
          ],
        },
      }),
    );

    expect(config.hooks).toEqual({
      after_agent_finish: [
        { command: "npm run verify", timeoutMs: 5000, onFailure: "warn" },
        { command: "npm run report" },
      ],
    });
  });

  it("replaces the provisioning allowlist wholesale and ignores non-string entries", () => {
    const replaced = resolveConfig(
      layer({ provisioning: { allowlist: ["dist/**", ".env"] } }),
      layer({ provisioning: { allowlist: [".env.local"] } }),
    );
    expect(replaced.provisioning.allowlist).toEqual([".env.local"]);

    const filtered = resolveConfig(
      layer({ provisioning: { allowlist: [".env", 7, null, { path: ".env" }, "dist/**"] } }),
    );
    expect(filtered.provisioning.allowlist).toEqual([".env", "dist/**"]);
  });

  it("replaces dependencyDirs wholesale and drops unsafe basenames", () => {
    const replaced = resolveConfig(
      layer({ provisioning: { dependencyDirs: ["node_modules", ".venv"] } }),
      layer({ provisioning: { dependencyDirs: ["vendor", "target"] } }),
    );
    expect(replaced.provisioning.dependencyDirs).toEqual(["vendor", "target"]);

    const filtered = resolveConfig(
      layer({
        provisioning: {
          dependencyDirs: [
            "vendor",
            7,
            null,
            "..",
            "../vendor",
            "/abs/vendor",
            "nested/vendor",
            "",
            ".",
            "foo..bar",
          ],
        },
      }),
    );
    expect(filtered.provisioning.dependencyDirs).toEqual(["vendor"]);

    const disabled = resolveConfig(layer({ provisioning: { dependencyDirs: [] } }));
    expect(disabled.provisioning.dependencyDirs).toEqual([]);
  });
});
