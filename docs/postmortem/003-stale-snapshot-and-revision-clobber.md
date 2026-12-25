---
id: PM-003
title: Stale snapshot and unchecked revision clobber
severity: P1
status: active
date: 2026-12-24
files:
  - src/store.mjs
  - src/workitems.mjs
  - src/evolution.mjs
  - packages/god-workflow/
antiPatterns:
  - id: spread-save-without-revision
    pattern: '\bsave(?:Evolution|WorkItem|WorkAttempt|Source|Delivery|Room)\s*\(\s*\{\s*\.\.\.[a-zA-Z_$][\w$]*[^)]*\}\s*\)'
    severity: error
    message: 'Updating an existing stateful record via save*({ ...row, ... }) must pass the observed expected revision as the second argument.'
  - id: sql-update-versioned-table-without-cas
    pattern: '\bUPDATE\s+(?:wb_(?:deliveries|rooms|attempts|artifacts|snapshots|releases|operations|room_tasks)|bug_watches)\s+SET\s+(?:data|revision)[^;]*WHERE\s+id\s*=\s*\?\s*[''"`]'
    flags: i
    severity: error
    message: 'Direct SQL UPDATE on a versioned table must include an optimistic-concurrency guard (AND revision=?) to prevent stale snapshot clobber.'
lesson: 'Every state mutation against a versioned record must carry its observed revision (CAS) so stale snapshots fail cleanly instead of clobbering newer writes.'
---

# PM-003: Stale Snapshot and Unchecked Revision Clobber

## Incident Summary

When concurrent handlers, pollers, or UI actions update stateful Darwin records (`wb_deliveries`, `wb_rooms`, `wb_attempts`, `evolution`, `workitems`), writing back a previously loaded snapshot without a compare-and-swap revision check silently erases intermediate state transitions, approvals, or receipts.

## Root Cause

1. Calling `store.save*({ ...row, ...patch })` without forwarding `row.revision` bypasses optimistic concurrency checks and performs a blind overwrite.
2. Issuing raw `UPDATE wb_* SET data=? WHERE id=?` without `AND revision=?` lets an older in-memory copy win last-write-wins races.

## Fix & Guardrails

- Always pass `row.revision` (or `expectedRevision`) to `saveEvolution`, `saveWorkItem`, `saveWorkAttempt`, `saveSource`, `saveDelivery`, and `saveRoom`.
- Enforce `WHERE id=? AND revision=?` on versioned SQL tables and reject `changes !== 1` with a conflict error instead of silently continuing.
- For client/agent requests carrying stale versions, fail fast (e.g. HTTP 409 / revision mismatch error) and require re-read before retry.

## Verification Checklist

- [ ] Every update to a versioned row passes `expectedRevision` / `row.revision`
- [ ] Versioned SQL `UPDATE` statements check `AND revision=?` and assert `changes === 1`
- [ ] Concurrency tests verify stale revision writes are rejected without clobbering newer state
