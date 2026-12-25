## Commit message format

Every `git commit` message follows this shape; the block is a valid copyable example:

```
feat(core): add the core

What and why:
Add the core module for chained PR publishing.

How it was tested:
Ran the focused tests and typecheck.

Risk: none
```

- `type`: build, chore, ci, docs, feat, fix, perf, refactor, revert, style, test; add `!` before `:` only for a breaking change.
- (scope) optional lowercase a-z0-9._- only (no commas or spaces); omit it when unscoped.
- Subject description after `: ` is required.
- `What and why:` and `How it was tested:`: both required with non-empty content; write each paragraph on one line, never hard-wrapped.
- `Risk:`: final paragraph after a blank line; `Risk: none`, or `Risk: item 1 (reason)` for a named risk item.
