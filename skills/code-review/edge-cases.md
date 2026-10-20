# Edge cases axis

**Question:** does the diff rely on incorrect assumptions, contain incomplete logic, or change behaviour without tests that would catch a mistake?

Finding prefix: `EDG`. Kinds: `bug` (confirmed or traced defect), `coverage-gap` (changed behaviour without a test that would fail if it were wrong), `concern` (suspicion not yet confirmed).

## What to review

- **Inputs:** null or missing values, empty collections, invalid types, boundary values, duplicates, and unexpected ordering.
- **State transitions:** incorrect conditions, inconsistent states, partial failures, and missing cleanup or rollback.
- **Concurrency:** race conditions, stale data, duplicate execution, retries, and unexpected event ordering.
- **Integration:** mismatches between components, external dependencies, persisted data, and existing interfaces (including data already stored in the old shape).
- **Testing:** missing coverage for changed behaviour, untested error paths, weak assertions, and tests that fail to exercise the relevant logic.

Adapt the checks to the actual changes rather than mechanically applying every category.

## Method

1. **Establish expected behaviour.** Use the stated intent, existing tests, callers and docs. "Wrongly implemented" only means something relative to what the code is meant to do; if intent is unclear, say so and lower the confidence.
2. **Inspect the surroundings.** Read the code around each change and the existing tests for it before forming a view.
3. **Map behaviour to tests.** For each changed behaviour, ask whether a test exists that would fail if that behaviour were wrong. Weak assertions, over-mocked collaborators and tests that never reach the changed branch count as gaps.
4. **Pick scenarios.** Choose the scenarios most likely to expose a real defect, not an exhaustive list.
5. **Reproduce.** Spawn children (at most 3 in total) to identify concrete test scenarios and independently reproduce suspicious behaviour. Have them write or adapt focused tests and run them. Tests live only in the working area; adapt an existing test by copying it there, never by editing it in the user's tree.
6. **Mutation spot-check (optional, execute mode).** In the worktree, revert or alter a changed hunk and run the relevant tests. If nothing fails, the behaviour is untested. Use it to settle doubtful coverage claims, not on every hunk.
7. **No test setup for this area?** Say so, then use a standalone script in your working area or static scenario analysis, and label the result accordingly.

## Rules

- Do not assume missing tests imply a bug, or that passing tests prove correctness.
- Never modify production code to facilitate testing.
- Clean up temporary test files afterwards.

## Reporting

Report **confirmed bugs, missing test coverage and unverified concerns separately**, using the `kind` field. For each finding include:

- the affected **location**,
- the **reproduction scenario**,
- **expected versus actual** behaviour (for a coverage gap: the behaviour that nothing would catch),
- the **verification** results, and
- a suggested **fix or test**.
