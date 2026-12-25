---
id: PM-002
title: Symlink traversal and path escape in hardened file readers
severity: P0
status: active
date: 2026-12-24
files:
  - src/artifacts.mjs
  - src/workspace.mjs
  - src/evolution-release.mjs
  - src/agents/history-metadata.mjs
  - src/skill-crystal.mjs
antiPatterns:
  - id: stat-follows-symlinks
    pattern: '\bstatSync\s*\('
    severity: error
    message: 'Use lstatSync + O_NOFOLLOW + fstatSync in hardened file readers/writers; statSync silently follows symlinks.'
  - id: open-without-nofollow
    pattern: '\bopenSync\s*\([^)]*constants\.O_RDONLY\s*\)'
    severity: error
    message: 'Hardened file opens must include constants.O_NOFOLLOW to prevent TOCTOU symlink swaps.'
  - id: unbounded-untrusted-path-read
    pattern: '\breadFileSync\s*\(\s*(?:path\.)?join\s*\([^)]*,\s*(?:input|userPath|req\.|params\.|query\.)'
    files:
      - src/**/*.mjs
      - packages/**/*.mjs
      - scripts/**/*.mjs
      - bin/**/*.mjs
    severity: error
    message: 'Do not read untrusted relative paths directly via readFileSync(join(...)) without containment and symlink validation.'
lesson: 'Validate every path component with lstatSync, open with O_NOFOLLOW, verify fstatSync identity, and confirm realpathSync containment inside the trusted root.'
---

# PM-002: Symlink Traversal and Path Escape in Hardened File Readers

## Incident Summary

Modules that ingest or write paths influenced by workspace contents, attachments, release receipts, agent histories, or promoted skill drafts (`src/artifacts.mjs`, `src/workspace.mjs`, `src/evolution-release.mjs`, `src/agents/history-metadata.mjs`, `src/skill-crystal.mjs`) are vulnerable to symlink traversal and TOCTOU file swaps if they rely on plain `statSync` or `readFileSync(join(root, input))`.

## Root Cause

1. `fs.statSync` resolves symlinks transparently, allowing a symlink inside a workspace or skills folder to point to sensitive host files (e.g. `~/.ssh`, `config.json`).
2. Opening a path without `constants.O_NOFOLLOW` leaves a race window between path inspection and `openSync`.
3. Failing to verify `realpathSync` containment against the canonical root allows `..` or intermediate directory symlinks to escape the boundary.

## Fix & Guardrails

- Inspect each ancestor and target path with `lstatSync` and reject symlinks and unexpected `nlink` counts.
- Open files with `constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK` and verify `fstatSync(fd)` matches `(dev, ino)` before and after reading.
- Confirm `relative(realpathSync(root), realpathSync(target))` stays strictly within the intended boundary.

## Verification Checklist

- [ ] No `statSync(...)` calls in symlink-hardened readers/writers
- [ ] All hardened `openSync` calls include `constants.O_NOFOLLOW`
- [ ] Unit tests attempt symlink and `..` escape and confirm rejection
