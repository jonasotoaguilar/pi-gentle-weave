# Skill registry follows the isolated Pi config home (gentle-shell)

## Specs

- **S1** — The global skill registry is written and read under the Pi config root the session runs with: `~/.pi/skills/skills.json` in a normal Pi, and `~/.gentle-shell/skills/skills.json` when Pi is isolated by Gentle Shell (`PI_CODING_AGENT_DIR=~/.gentle-shell/agent`). User: "encontre otro punto a considera y es donde genera el skill.json /home/jona/dev/setup/.pi /home/jona/dev/setup/.gentle-shell porque normal es en pi glboal pero si lo ejecuto en gentle-shell que usa un pi aisaldo ahi deberia escribi y usar el de ahi .gentle-shell/skills/skills.json"
- **S2** — The project skill registry follows the same config dir name in the project path: `<project>/.pi/skills/skills.json` in a normal Pi, `<project>/.gentle-shell/skills/skills.json` under Gentle Shell's isolated Pi. User: "y para los de project lo mismo pero en path proyecto .gentle-shell/skills/skills.json"

## Tasks

| ID | Task | Specs | Route | Commit |
| --- | --- | --- | --- | --- |
| T1 | Registry paths derive from the Pi config root (`PI_CODING_AGENT_DIR`) in `lib/skills/skill-registry.ts`; tests, README and design docs | S1, S2 | inline | a0373af |

## Log

- **L1** (user): "encontre otro punto a considera y es donde genera el skill.json /home/jona/dev/setup/.pi /home/jona/dev/setup/.gentle-shell porque normal es en pi glboal pero si lo ejecuto en gentle-shell que usa un pi aisaldo ahi deberia escribi y usar el de ahi .gentle-shell/skills/skills.json y para los de project lo mismo pero en path proyecto .gentle-shell/skills/skills.json"
- **L2** (context): Gentle Shell's launcher starts Pi with `PI_CODING_AGENT_DIR=~/.gentle-shell/agent` (isolated home) or `~/.pi/agent` (`--link`); Pi's own agent dir defaults to `~/.pi/agent`. The config root is therefore `dirname(PI_CODING_AGENT_DIR)` when that basename is a dot-directory (`.pi`, `.gentle-shell`), else `~/.pi`. Project skill discovery roots (`<cwd>/.pi/skills`, `<cwd>/.agents/skills`) stay untouched: they mirror where Pi loads project skills from; only the registry files move.
- **L3** (evidence): RED on `tests/core/skills/skill-registry.test.ts` (gentle-shell global/project paths and the updateSkillRegistries write target); GREEN with `piConfigRoot()` in `lib/skills/skill-registry.ts` (`globalRegistryFile` → `<root>/skills/skills.json`, `projectRegistryFile` → `<cwd>/<root basename>/skills/skills.json`), commit a0373af. Focused `tests/core/skills/skill-registry.test.ts`: 31 tests passed. Full `npm run test`: 164 files / 1784 tests passed; `npm run typecheck` clean; `npx biome check` clean on changed files. README and `docs/design.md` updated. Risk: item 3 (registry path helpers are shared by the hooks, the `/skills` panel and the registry update).
- **L4** (evidence): independent `gentle-ai-verify` verdict: S1 met, S2 met, no change-caused blocker (the one `/skills` test failure it saw reproduces at base and comes from its longer scratch path being truncated in a fixed-width panel). Durable end-to-end regression added in `tests/pi/skills-config-root.test.ts` (path precedence + `/skills` panel using both registries with `.pi` decoys untouched).
- **L5** (checks): `tests/pi/skills-config-root.test.ts tests/core/skills/skill-registry.test.ts`: 2 files / 34 tests passed. Full `npm run test`: 165 files / 1787 tests passed. `npm run typecheck` clean; biome clean on changed files.

