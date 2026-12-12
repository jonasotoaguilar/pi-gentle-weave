# Security policy

## Supported versions

No version is published yet. Once releases exist, only the latest minor version receives fixes.

## Reporting a vulnerability

Do not open a public issue. Report privately through GitHub's
[private vulnerability reporting](https://github.com/jonasotoaguilar/pi-workspaces/security/advisories/new).
Include affected versions, reproduction steps and impact. Expect an acknowledgement within a few days.

## Security boundaries

Git worktrees isolate working files and indexes; they are **not** a process or security sandbox. An agent
with shell access can still read or write anywhere its user account can. This extension reduces accidental
interference between agents; it does not defend against a malicious agent or repository.

In scope: path traversal or symlink escape during provisioning, credential transfer into logs or
changesets, writes to the primary checkout by supported workflows, and hooks running untrusted
repository code without explicit trust.
