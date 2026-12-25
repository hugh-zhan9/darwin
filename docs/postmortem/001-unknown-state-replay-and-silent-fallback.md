---
id: PM-001
title: Unknown-state replay and silent success fallback
severity: P0
status: active
date: 2026-12-24
files:
  - src/evolution.mjs
  - src/evolution-release.mjs
  - src/workitems.mjs
  - src/rearview.mjs
antiPatterns:
  - id: coerce-unknown-to-success
    pattern: 'state\s*===?\s*[''"]unknown[''"][^\n]*(?:\?\s*[''"](?:completed|installed|succeeded)[''"]|=>\s*[''"](?:completed|installed|succeeded)[''"])'
    severity: error
    message: 'Never coerce an "unknown" execution state into "completed", "installed", or "succeeded" without an observed terminal receipt.'
  - id: silent-catch-returns-success
    pattern: 'catch\s*(?:\([^)]*\))?\s*\{\s*return\s+(?:true|[''"](?:completed|installed|ok|✓)[''"])\s*;?\s*\}'
    severity: error
    message: 'Do not swallow errors in a catch block and return a synthetic success/receipt value.'
  - id: auto-replay-unknown
    pattern: 'state\s*===?\s*[''"]unknown[''"][^\n]*\b(?:autoRetry|replayInstall|relaunchInstaller|resendAction)\b'
    flags: i
    severity: error
    message: 'Never automatically replay or relaunch an operation in "unknown" state; perform read-only reconciliation first.'
lesson: 'Operations with unconfirmed ("unknown") outcome must reconcile read-only and never silently replay or upgrade to success without an observed receipt.'
---

# PM-001: Unknown-State Replay and Silent Success Fallback

## Incident Summary

Across Darwin's self-evolution installer (`src/evolution.mjs`, `src/evolution-release.mjs`), external work-item actions (`src/workitems.mjs`), and honest footprint ledger (`src/rearview.mjs`), a process crash, gateway restart, or dropped connection leaves an in-flight side effect in an `unknown` / `?` state. Automatically replaying that operation causes duplicate installations or duplicate external sends, while coercing missing receipts into `completed` / `installed` / `✓` hides real failures.

## Root Cause

1. Treating `unknown` as equivalent to `failed` triggers unsafe retries while the original process group or remote request may still be running or already succeeded.
2. Catching exceptions or missing terminal receipts and returning `true`, `'completed'`, or `'✓'` breaks receipt honesty and lets subsequent steps proceed on corrupted assumptions.

## Fix & Guardrails

- Keep `unknown` distinct from `failed` and `completed`.
- Reconcile process liveness (`installerAlive`) and durable receipt files read-only before changing state; require explicit human `/evolve recover` or `/evolve retry` after proving the prior run ended.
- In `src/rearview.mjs`, open chains start at `?`, only upgrade to `✓` on observed completion receipts, and auto-close stale chains honestly as `?`.

## Verification Checklist

- [ ] No `catch` block returns synthetic success (`true`, `'completed'`, `'installed'`, `'✓'`)
- [ ] `unknown` transitions require observed receipt or read-only process reconciliation
- [ ] Negative tests cover interrupted runs, missing receipts, and retry-after-failure marks
