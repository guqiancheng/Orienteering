---
name: code-simplifier
disable-model-invocation: true
description: Simplify and refine existing or recently generated code for clarity, consistency, and lower code volume without changing external behavior. Use when reducing AI-generated code bloat, flattening deep nesting, removing redundant abstractions, or performing R3 architectural simplification.
---

# Code Simplifier

Simplify target code while strictly preserving observable behavior, public contracts, and test outcomes.

## Core Principles

1. **Preserve Behavior Strictly**: Never alter business logic, API schemas, return values, error semantics, or edge-case handling unless explicitly authorized.
2. **Eliminate Bloat**:
   - Flatten nested `if`/`else` chains using early returns and guard clauses.
   - Inline single-use trivial wrappers, redundant helper indirections, and unnecessary intermediate variables.
   - Deduplicate repeated logic into a single clear helper when the same pattern appears 3+ times (or 2+ times with non-trivial logic).
   - Remove dead branches, unreachable fallbacks, and obvious/redundant comments that merely restate the code.
3. **Prefer Clarity Over Cleverness**: Avoid compressed one-liners or nested ternaries; optimize for readability and maintainability.
4. **Respect Repository Boundaries**:
   - Follow `AGENTS.md` path authorization and never touch shared contracts (`models.py`, `schemas.py`, `schema.d.ts`, `domain/`) without explicit authorization.
   - Keep changes tightly scoped to the target files/modules.

## Workflow

1. **Identify Scope**: Confirm the exact files or diff to simplify. Read the target code and its direct callers/tests first.
2. **Plan Simplifications**: List concrete reductions (e.g., flatten nesting, merge duplicates, remove dead branches) and verify none change external behavior.
3. **Apply Incremental Edits**: Make small, clean edits. Avoid mixing unrelated formatting churn with structural simplification.
4. **Verify**: Run the directly relevant lightweight verification/tests (per `TECH_PLAN.md` §6.3) and confirm all pass with zero behavior regressions.
5. **Report**: Summarize lines reduced, key simplifications made, and verification results.
