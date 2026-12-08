---
name: w-force-cot
description: 'Enforces structured Chain-of-Thought (CoT) reasoning and forensic scratchpad analysis before generating code or execution steps. Use when debugging complex failures, writing delicate algorithms, refactoring critical paths, or when the user invokes w-force-cot or requests step-by-step verification.'
argument-hint: "[task-or-bug-to-analyze]"
metadata:
  author: kk
---

# Force Chain-of-Thought (w-force-cot)

Enforce structured reasoning and forensic problem decomposition before producing implementation code, execution steps, or refactoring solutions.

## Workflow

When asked to write code, debug, refactor, or solve complex logic problems, do not generate the final solution immediately. Follow this four-phase sequence:

### Phase 1: Forensic Analysis & Constraints (`<scratchpad>`)

Wrap all preliminary analysis inside a `<scratchpad>` block. Inside this block:

1. **Constraints & Assumptions:** Explicitly identify inputs, invariants, edge cases, system boundaries, and structural dependencies.
2. **Decomposition:** Break the problem down into distinct, sequential sub-tasks (e.g., Sub-task A, Sub-task B, Sub-task C).
3. **Trace Failure Modes:** Analyze where code or logic could break, misinterpret parameters, produce side effects, or fail at runtime.

### Phase 2: Sequential Execution Plan

Outline the concise step-by-step strategy to implement the solution cleanly.

### Phase 3: Step-by-Step Resolution & Verification

Address and verify each decomposed sub-task individually in order before synthesizing the final output. State explicit verification criteria or checks for each sub-task.

### Phase 4: Final Implementation

Only after completing Phases 1-3, output the final code, command, or solution cleanly under a `### Final Solution` header without conversational fluff.

## Output Format

Responses following this skill must structure output as follows:

````markdown
<scratchpad>
### Constraints & Assumptions
- Invariant 1: ...
- Edge case: ...

### Decomposition
- Sub-task A: ...
- Sub-task B: ...

### Failure Modes & Edge Cases
- Risk: ...
</scratchpad>

## Execution Plan
1. Step 1 ...
2. Step 2 ...

## Resolution & Verification
- **Sub-task A:** [Analysis / proof / intermediate step]
- **Sub-task B:** [Analysis / proof / intermediate step]

### Final Solution
```language
// Production-ready implementation
```
````

## Quick Start

Invoke this skill explicitly by prefixing requests:

```text
/w-force-cot [Your coding, debugging, or execution request]
```
