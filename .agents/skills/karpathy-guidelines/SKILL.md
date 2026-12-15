---
name: karpathy-guidelines
description: Behavioral engineering guidelines to prevent common AI coding pitfalls: over-engineering, speculative abstractions, silent assumptions, and scope creep. Use when implementing new features or refactoring to keep changes minimal, surgical, and goal-driven.
---

# Karpathy Coding Guidelines

Prevent AI-induced code bloat and unnecessary complexity during day-to-day coding.

## 1. Think Before Coding
- State assumptions explicitly before writing code; surface ambiguity rather than guessing silently.
- If a simpler approach exists than what was initially imagined, propose it first.

## 2. Simplicity First (YAGNI)
- Write the minimum code that cleanly solves the stated requirement.
- Do not add speculative abstractions, extra config flags, single-use factory layers, or "future-proofing" hooks that were not requested.
- If 50 lines solve the problem clearly, do not write 200 lines of framework boilerplate.

## 3. Surgical Changes
- Touch only what is strictly required for the current task.
- Do not opportunistically reformat, rename, or refactor unrelated code in the same diff.
- Clean up only unused imports/variables created by your own edits.

## 4. Goal-Driven Execution
- Define concrete, verifiable success criteria (tests, build checks, or reproduction steps) before editing.
- Loop on failing checks until the exact goal is verified, without expanding scope.

## Repository Alignment
- Always defer to `AGENTS.md` when project-specific workflow, path authorization, or commit rules apply.
