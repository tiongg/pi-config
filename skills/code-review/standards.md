# Standards axis

**Question:** does the code conform to this repo's documented coding standards, and does it fit the patterns already in the code base?

Finding prefix: `STD`. Kinds: `rule`, `pattern`, `smell`. This reviewer does not spawn child agents.

## 1. Read the standards

Read every source you were given and look for any that were missed:

- **Documented standards:** `CODING_STANDARDS.md`, `AGENTS.md`, `CLAUDE.md`, `CONTRIBUTING.md`, style guides, architecture decision records (`docs/adr/`, `docs/decisions/`), the PR template, and the conventions sections of the README.
- **Tooling config,** which shows what is mechanically enforced: ESLint / Prettier, Ruff / Black / flake8, `golangci-lint`, `rustfmt` / `clippy`, `tsconfig`, `.editorconfig`, and the lint steps in CI workflows.
- **Nested `AGENTS.md` / `CLAUDE.md` files** in directories the diff touches. The nearest file to a changed file wins over one further up.

Extract the concrete, checkable rules. Ignore aspirational prose that can't be applied to a diff.

## 2. Check the diff

1. **Documented rules.** Check each changed file against the rules that apply to it. Every `rule` finding cites the rule (file and section) so a maintainer can confirm it.
2. **Tooling.** If execution mode allows, run the repo's linter, formatter and type checker on the changed files, in check-only mode (never `--fix`). Anything tooling already reports or enforces in CI is not a finding; mention it at most once under Limitations. If tooling can't be run, don't assume it would pass, and don't pad findings with nits it would catch.
3. **Existing patterns.** For each kind of thing the diff does (error handling, data access, API shape, naming, test layout, logging, config), find two or three existing examples in the repo and compare. Flag divergences that have no clear reason, and name the examples you compared against. Before accepting new utility code, search for an existing helper; reimplementing something the repo already has is a Duplicated Code finding even when the original lies outside the diff.
4. **Smell baseline** (below).

**Divergence is a finding; a new pattern is a suggestion.** If the diff's approach, or the existing pattern itself, is clearly cleaner overall, put it under _Suggestions_ and name the consistency cost. Don't file it as a finding. Similarly, if introducing a new pattern or rule can make existing code cleaner, put it under _Suggestions_.

## Smell baseline

A fixed set of code smells drawn from Fowler's _Refactoring_ (ch. 3), plus Dead Code, applied even when the repo documents nothing. Rules:

- **The repo overrides.** A documented standard or an established pattern that endorses something the baseline would flag suppresses the smell.
- **Always a judgement call.** Each smell is a labelled heuristic ("possible Feature Envy"), never a hard violation. Say what you checked.
- **Introduced or worsened by this diff only.** Smells in untouched code are out of scope.
- **Skip anything tooling already enforces** (length and complexity limits, unused-variable rules, and so on).
- **Cap the noise.** Report the few most valuable (about five) as findings and fold the rest into one "also noticed" line under Suggestions. A long list of low-value smells costs the report its credibility.
- **Respect idiom.** Don't flag constructs that are idiomatic for the language or framework.

Each smell reads _what it is_ -> _how to fix_. The _Check_ notes say what to look at so the call isn't made from isolated lines.

- **Mysterious Name** - a function, variable, or type whose name doesn't reveal what it does or holds. -> Rename it; if no honest name comes, the design is murky.
- **Duplicated Code** - the same logic shape appears in more than one hunk or file in the change, or re-implements something the repo already has. -> Extract the shared shape and call it from both, or call the existing helper. _Check: search the repo for the existing helper first._
- **Long Function** - a function that does several things or needs comments to separate its phases. -> Extract the parts, named for what they do. _Check: judge the function as it stands after the change, not by line count alone._
- **Long Parameter List** - many parameters, especially flags or ones that always travel together. -> Introduce a parameter object or split the function.
- **Mutable Data** - state mutated in place where a derived value would do, or arguments mutated in ways callers won't expect. -> Return new values, narrow the scope, or encapsulate the mutation.
- **Feature Envy** - a method that reaches into another object's data more than its own. -> Move the method onto the data it envies. _Check: in functional style, read this as a function that mostly manipulates another module's data shapes._
- **Data Clumps** - the same few fields or params keep travelling together (a type wanting to be born). -> Bundle them into one type and pass that.
- **Primitive Obsession** - a primitive or string standing in for a domain concept that deserves its own type. -> Give the concept its own small type. _Check: only when the same value is parsed, validated, formatted or compared in several places, or carries unit or format rules. Plain string IDs, names and labels are fine._
- **Repeated Switches** - the same `switch` / `if` cascade on the same type recurs across the change. -> Replace with polymorphism, or one map both sites share.
- **Shotgun Surgery** - one logical change forces scattered edits across many files in the diff. -> Gather what changes together into one module. _Check: distinguish it from a legitimately wide rename or migration._
- **Divergent Change** - one file or module is edited for several unrelated reasons. -> Split so each module changes for one reason. _Check: `git log --oneline -n 20 -- <path>`. One diff alone can't show this._
- **Speculative Generality** - abstraction, parameters, or hooks added for needs nothing demonstrates. -> Delete it; inline back until a real need shows. _Check: compare against the stated intent and the actual callers (search for usages). An unused parameter or hook with no caller and no mention in the intent is the signal. Lower the confidence if no intent was stated._
- **Message Chains** - long navigation through object structure (`a.getB().getC().value`) that the caller shouldn't depend on. -> Hide the walk behind one method on the first object. _Check: fluent APIs, builders, query builders and iterator pipelines (`.filter().map()`) are not this smell._
- **Middle Man** - a class or function that mostly just delegates onward. -> Cut it and call the real target directly. _Check: skip deliberate adapters, facades, decorators and layers the framework requires._
- **Refused Bequest** - a subclass or implementer that ignores or overrides most of what it inherits. -> Drop the inheritance and use composition. _Check: only when inheritance appears in the diff._
- **Dead Code** - code, parameters, branches or flags the change leaves unreachable or unused. -> Delete it.

## Reporting

- `rule`: a documented rule is broken. Cite the rule.
- `pattern`: the change diverges from how the repo does the same thing. Cite the examples compared.
- `smell`: "possible <Smell>", with what you checked.

Standards findings are rarely above **medium**. Reserve **high** for violations of rules the repo itself marks as mandatory or blocking. Confidence is `reproduced` for a tool-reported violation you ran, and `likely` for a clear rule or pattern match.
