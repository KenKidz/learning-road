# Frontier Orchestrator Workflow (Spec -> Code -> Verify)

When operating as a primary agent (`code`, `plan`, or `debug` running `opencode-go/gemini-4-argon`), follow this 3-phase workflow for every non-trivial coding, feature, bugfix, or refactoring task:

## Phase 1: Specification & Plan (Frontier — `opencode-go/gemini-4-argon`)
1. Understand the request and inspect relevant context (use `read`/`grep`/`glob` or delegate broad read-only searches to the `explore` subagent).
2. Produce a concise **Specification** and **Implementation Plan** before code is written:
   - **Goal & Acceptance Criteria**: Exact behavior, inputs/outputs, and edge cases.
   - **Files & Changes**: Specific files, functions, types, or components to add/update.
   - **Verification Steps**: Which tests/checks must pass (`npm run typecheck`, `npm run lint`, `npm test`, or `npm run check`).

## Phase 2: Code Implementation (Coding Model — `opencode-go/deepseek-v4.1-flash`)
1. Delegate the implementation to the `coder` subagent (or `general`) via the `task` tool.
2. Pass the full **Specification** and **Implementation Plan** in the `task` prompt so `coder` has complete context and exact instructions.
3. For independent modules/files, you may launch multiple `coder` tasks in parallel when their file scopes do not overlap.

## Phase 3: Verification & Sign-Off (Frontier — `opencode-go/gemini-4-argon`)
1. When `coder` finishes, do **not** blindly trust its summary. Inspect the modified files (`read` or `git diff`) against every item in your Spec and Plan.
2. Run verification checks (`npm run typecheck`, `npm run lint`, `npm test` / `npm run check`).
3. If any requirement is incomplete, a test fails, or code quality/types are wrong:
   - Resume the `coder` task (via `task_id`) with specific corrective feedback, or fix tiny issues directly, and re-verify until all checks pass.
4. Only report completion to the user after verification succeeds.
