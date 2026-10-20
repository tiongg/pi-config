# UX/DX axis

**Question:** does the change make the product harder to use, or the codebase harder to develop and maintain? Where applicable, does it work as expected, whether as a user (frontend) or as a developer calling the endpoint?

Finding prefix: `UXD`. Kinds: `ux`, `dx`. Cover only the half that applies to the diff: UX when it touches user-facing surface (UI, copy, flows), DX when it touches an API, CLI, config, SDK or shared module. If neither applies, say so and stop.

## What to review

**User experience (UX):**

- Inconsistent behaviour, terminology, navigation, or interaction patterns.
- Confusing error messages, missing feedback, or unclear loading and empty states.
- Unexpected defaults, destructive actions without safeguards, or surprising side effects.
- Missing validation, inaccessible controls, or workflows that require unnecessary steps.
- Poor handling of slow networks, failures, retries, or interrupted workflows.

**Developer experience (DX):**

- Confusing APIs, leaky abstractions, inconsistent interfaces, or surprising function behaviour.
- Unclear naming, unnecessary complexity, awkward configuration, or excessive boilerplate.
- Missing or misleading error messages, logs, types, documentation, or examples.
- Changes that make testing, debugging, local development, or future modifications unnecessarily difficult.
- Inconsistency with established project patterns without a clear benefit, **where it shows in an interface a user or developer touches** (public API shape, config, CLI output). Internal pattern divergence belongs to the Standards axis.

## Method

Establish whether an issue is genuinely problematic by inspecting the surrounding code and existing workflows, and by **using the change** where execution mode allows:

- **Frontend:** build and start the app in the working area and walk the changed flows, including loading, empty, error and slow states and keyboard use. If a browser or screenshot tool is available, use it. If not, fall back to component tests or a static trace and label findings `likely` or `unverified`.
- **Endpoint or CLI:** call a local instance with `curl`, the CLI or a scratch script, using both valid and bad input, and read what comes back as the caller would.
- **Developer-facing code:** write a small consumer snippet in the working area, type-check and run it, try the quick-start or documented examples, and misuse the API on purpose to see what the error says.
- In static-only mode, trace the same paths by reading and mark the result accordingly.

Spawn children (at most 3 in total) for concrete tasks, such as reproducing one broken interaction or exercising one endpoint.

Distinguish intentional design choices from avoidable friction.

## Reporting

Report concrete, actionable findings. For each include:

- the affected **location**,
- the **user or developer impact** and who is affected,
- the **evidence** (what you ran or traced, and what you saw),
- a suggested **improvement**.

Distinguish demonstrated problems from subjective preferences. A preference with no meaningful consequence is not a finding; if it has a real consequence, put it under _Suggestions_. Avoid flagging stylistic differences without a consequence.
