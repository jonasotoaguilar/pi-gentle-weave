# CLI text

Three different texts, three jobs (clig.dev): `--help` may be extensive; an error stays
terse and actionable; status/progress says where the work is, not how it feels. Match the
CLI's existing voice before any generic default.

## Split by kind

| Kind | Job | Shape |
| --- | --- | --- |
| Help | Teach every flag and command | Usage block listing each declared flag (CQ-CLI-003), one plain line per flag |
| Error | Say the cause and the correction | Cause, then the exact next command (CQ-CLI-002) |
| Status/progress | Report state a script or human can follow | One short line per state change; no decoration |

Keep machine output on stdout and diagnostics on stderr: a caller piping stdout must never
have to parse your progress lines. Exit codes and `details` carry the machine-readable part;
prose carries the decision.

## Bad → good

| Bad | Why | Good |
| --- | --- | --- |
| `Error: fetchUser failed with 500, user_id=null` | Internal leak in CLI text (CQ-CLI-001) | `Error: could not load the account because the service returned no user. Run \`app login\` to reconnect.` |
| `Error: invalid input` | Neither cause nor correction (CQ-CLI-002) | `Error: --count must be positive because it is used as a divisor. Pass e.g. --count 3.` |
| Usage block omits `--force` | Declared flag missing from help (CQ-CLI-003) | List every flag declared in the same file, with its effect |

The next-action rule is the core of CLI errors: state the cause, or show the command that
corrects it — preferably both, in one or two sentences. Replace internal names (identifier
casing, `null`, exception classes, file paths, status codes, stack tokens) with plain names
a user recognizes (CQ-CLI-001).

## Surface checklist

- CQ-CLI-001 — Help, error and status text name no internal identifiers.
- CQ-CLI-002 — An error states a cause or the correction to run.
- CQ-CLI-003 — The usage block lists every flag declared in the same file.
