---
name: dead-code-cleanup
disable-model-invocation: true
description: Detect and safely remove unused files, exports, functions, variables, CSS rules, and dependencies using static analysis tools before deletion. Use when cleaning up accumulated dead code after major milestones or refactors.
---

# Dead Code Cleanup

Safely identify and remove unused code using static analysis rather than guesswork.

## Core Principles

1. **Tool-Verified First**: Never delete code purely by eye when static tools can verify references.
   - **Frontend (TypeScript/React)**: Check unused exports/files/dependencies via `npx knip` or TypeScript compiler checks (`tsc --noEmit`), plus ripgrep reference checks.
   - **Backend (Python)**: Check unused imports/variables via `ruff check` and dead code candidates via `vulture` (if installed), plus ripgrep reference checks.
2. **Guard Dynamic Entry Points**: Before deleting any symbol or file, verify it is not referenced dynamically via:
   - FastAPI route decorators, Alembic migrations, Pydantic serializers, or pytest fixtures.
   - React lazy imports, Vite entry points, Capacitor plugins, or string-based config/asset paths.
3. **Small, Reversible Batches**: Delete in logical groups (e.g., unused imports/variables first, then unused helpers, then orphan files) and verify after each batch.
4. **Respect Authorization**: Stay within authorized paths per `AGENTS.md`; do not modify `docs/TASKS.csv` or unauthorized shared contracts.

## Workflow

1. **Scan**: Run static analysis and/or targeted reference searches to build a candidate list.
2. **Classify**: Mark each candidate as:
   - **Safe to delete** (zero static & dynamic references)
   - **Needs confirmation** (public API, shared contract, or potential dynamic hook)
   - **Keep** (false positive)
3. **Clean**: Remove confirmed safe dead code in focused edits.
4. **Verify**: Run relevant build, typecheck, and lightweight tests to ensure nothing broke.
5. **Report**: List deleted files/symbols, remaining candidates needing decision, and verification output.
