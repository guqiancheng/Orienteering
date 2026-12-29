---
name: architecture-audit
disable-model-invocation: true
description: Read-only architectural health check to detect oversized God files, circular dependencies, cross-layer coupling, and duplicated responsibilities, producing a prioritized, step-by-step refactoring plan. Use before scheduling refactoring tasks or during R3 architectural circuit-breaking.
---

# Architecture Audit

Perform a structured, read-only audit of code structure and produce an actionable refactoring backlog without modifying code during the audit.

## Audit Dimensions

1. **File & Function Size Hotspots**:
   - Flag oversized files (e.g., >500 lines) and overly long functions (>80–100 lines) with multiple responsibilities.
2. **Dependency & Layering Health**:
   - Check for circular imports/dependencies.
   - Check for layer violations (e.g., UI components directly embedding protocol/storage/domain calculations; API routers holding heavy business logic instead of delegating to `domain/` or services).
3. **Duplication & Drift**:
   - Identify duplicated validation, formatting, state synchronization, or mapping logic across modules.
4. **Shared Contract Bloat**:
   - Inspect whether shared contracts (`models.py`, `schemas.py`, `schema.d.ts`, `domain/`) have accumulated obsolete fields or mixed concerns.

## Workflow

1. **Inventory**: Measure file line counts and directory structure across target modules (e.g., `server/`, `client/src/`).
2. **Analyze Hotspots**: Read the top hotspots and trace their imports/exports and responsibilities.
3. **Prioritize**: Rank findings by impact vs. risk:
   - **P0 (High impact, low/medium risk)**: Clear duplication or oversized file with clean split seams.
   - **P1 (High impact, higher risk)**: Cross-layer coupling or shared contract cleanup requiring staged migration.
   - **P2 (Nice to have)**: Minor structural polish.
4. **Output Refactoring Plan**: For each recommended refactor, specify:
   - Target files and current pain point
   - Proposed target structure (what splits where)
   - Risk & contract impact
   - Suggested verification scope
   - Whether it should be tracked as an independent task in the master console.
