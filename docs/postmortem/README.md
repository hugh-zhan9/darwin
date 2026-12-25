# Darwin Postmortem Knowledge Base

Lightweight, version-controlled incident records paired with deterministic static pre-checks (`scripts/postmortem-check.mjs`). Every postmortem captures root cause, affected files, machine-checkable anti-pattern regexes, and a concise lesson so regressions are caught locally before merge or release — with zero external API dependencies.

## Report Index

| ID | Title | Severity | Protected Files |
| --- | --- | --- | --- |
| [PM-001](./001-unknown-state-replay-and-silent-fallback.md) | Unknown-state replay and silent success fallback | P0 | `src/evolution.mjs`, `src/evolution-release.mjs`, `src/workitems.mjs`, `src/rearview.mjs` |
| [PM-002](./002-symlink-and-path-escape-in-file-readers.md) | Symlink traversal and path escape in hardened file readers | P0 | `src/artifacts.mjs`, `src/workspace.mjs`, `src/evolution-release.mjs`, `src/agents/history-metadata.mjs`, `src/skill-crystal.mjs` |
| [PM-003](./003-stale-snapshot-and-revision-clobber.md) | Stale snapshot and unchecked revision clobber | P1 | `src/store.mjs`, `src/workitems.mjs`, `src/evolution.mjs`, `packages/god-workflow/` |

## Severity Table

| Severity | Definition | Examples |
| --- | --- | --- |
| **P0** | Data loss, security/boundary escape, duplicate side-effect execution, or leaked private data | Replaying `unknown` install/send, symlink escape outside root, PII in public ledger |
| **P1** | Core workflow state corruption, silent clobber, or major feature breakage | Overwriting row without CAS revision, broken recovery/continuity transition |
| **P2** | Degraded functionality with safe fallback or workaround | Non-fatal UI/TUI state glitch, noisy diagnostics |
| **P3** | Minor edge-case or cosmetic issue | Formatting glitch, low-impact logging issue |

## Pattern Schema (YAML Frontmatter)

Every `docs/postmortem/NNN-*.md` file MUST start with YAML frontmatter parsed by `scripts/postmortem-check.mjs`:

```yaml
---
id: PM-NNN
title: Short incident title
severity: P0 # P0 | P1 | P2 | P3
status: active
date: YYYY-MM-DD
files:
  - src/example.mjs
  - packages/god-workflow/
antiPatterns:
  - id: unique-rule-id
    pattern: 'regex-matching-added-diff-line'
    flags: i # optional (g is stripped automatically)
    severity: error # error (fails check, exit 1) | warning (advisory)
    scope: matched_files # matched_files (default) | all
    files: # optional per-rule file override
      - src/specific.mjs
    message: Actionable explanation shown when an added line matches.
lesson: One-sentence engineering invariant to preserve.
---
```

- **`files`**: Exact paths (`src/store.mjs`), directory prefixes ending in `/` (`packages/god-workflow/`), or globs (`src/**/*.mjs`). Touching any listed file emits an advisory warning surfacing `lesson`.
- **`antiPatterns`**: Regular expressions evaluated against every added line (`+...`) in the git diff. Matching an `error` rule exits non-zero (`1`).

## Running the Pre-Check

```sh
# Check uncommitted working-tree changes against HEAD
node scripts/postmortem-check.mjs

# Check staged changes before commit
node scripts/postmortem-check.mjs --staged

# Check a commit range before release or merge
node scripts/postmortem-check.mjs main HEAD

# Machine-readable JSON report (for CI / scripts)
node scripts/postmortem-check.mjs --staged --json
```

## Postmortem Template

Copy this structure when recording a new incident (`docs/postmortem/NNN-short-slug.md`):

```markdown
---
id: PM-NNN
title: <Concise summary of the failure mode>
severity: P1
status: active
date: YYYY-MM-DD
files:
  - src/affected-file.mjs
antiPatterns:
  - id: <kebab-case-rule-id>
    pattern: '<regex>'
    severity: error
    message: '<Why this pattern re-introduces the incident>'
lesson: '<Single-sentence invariant>'
---

# PM-NNN: <Title>

## Incident Summary

What failed, how it manifested, and what invariant was violated.

## Root Cause

Exact structural cause in code or state transitions.

## Fix & Guardrails

Concrete code invariant and regression test preventing recurrence.

## Verification Checklist

- [ ] Added failing test reproducing the invariant violation before fixing
- [ ] Confirmed `node scripts/postmortem-check.mjs` flags the anti-pattern
```
