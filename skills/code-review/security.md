# Security axis

**Question:** does the diff introduce a security vulnerability, or fail to enforce a protection that is enforced elsewhere?

Finding prefix: `SEC`. Kinds: `vulnerability`, `hardening`, `concern`.

## What to review

- **RBAC / authorization:** missing checks, overly permissive policies, blanket allow rules, incorrect role mappings, privilege escalation, and broken object-level authorization (user A reading or changing user B's object by swapping an id; mass assignment of fields like `role` or `ownerId`).
- **Configuration:** insecure defaults, misconfigured environment-specific settings, disabled security controls, overly permissive CORS, cookies, IAM policies, network rules, or storage permissions.
- **Trust boundaries:** unvalidated input, client-controlled permissions, exposed secrets, unsafe file handling (path traversal, unrestricted uploads), injection (SQL, command, template, XSS), SSRF, and unsafe deserialization.
- **Cryptography and sensitive data:** home-made or weak crypto, non-cryptographic randomness used for tokens, hard-coded or logged secrets, and sensitive data or PII written to logs or error messages.
- **Supply chain:** new or changed dependencies (new packages, version bumps, unpinned or git/URL sources, install scripts, names resembling popular packages).
- **Pipelines and infrastructure:** CI/CD workflow changes (token permissions, untrusted input interpolated into scripts, third-party actions pinned by tag instead of commit SHA) and IaC changes (public buckets, wildcard IAM, open security groups).
- **Inconsistent enforcement:** operations or entry points that bypass security checks applied elsewhere, such as a new route, job, webhook, GraphQL field or admin tool that skips the middleware its siblings use.

Trace the relevant code paths and configuration to establish whether a suspected issue is exploitable, rather than judging from isolated lines. Check whether the diff introduces the problem or merely sits next to an existing one.

## Method

1. **Map the surface.** List the entry points and trust boundaries the diff adds or touches, and which protections apply to each.
2. **Compare with siblings.** For each new or changed entry point, find how comparable existing ones enforce authentication, authorization and validation, and check the diff does the same.
3. **Audit in parallel.** Spawn children to independently audit authorization and security-sensitive configuration (at most 3 children in total).
4. **Verify what is plausible.** For plausible vulnerabilities, spawn focused verification children to reproduce them using tests or other safe, local execution where possible. For RBAC issues, explicitly test whether an unauthorized user can perform the prohibited operation, and test the denied case as well as the allowed one.
5. **Dependencies.** Read the dependency summary. Run the ecosystem's audit tool (`npm audit`, `pip-audit`, `cargo audit`) only in execute mode and only if it needs no credentials; otherwise review the changes statically.

## Safety

- Never test against production systems or expose real secrets.
- A secret found in the diff is reported by location and type, with the value redacted, along with a recommendation to rotate it.
- Do not modify production code to facilitate testing. Temporary tests live only in your working area and are removed afterwards.

## Reporting

Prioritize confirmed, actionable vulnerabilities. For each finding include:

- the **attack scenario** (who does what to get what),
- the affected **location**,
- the security **impact**,
- the **evidence**,
- the **verification** results, and
- a suggested **fix**.

Distinguish reproduced vulnerabilities from unverified concerns, and explain why verification was not possible when it wasn't. Never drop a plausible critical- or high-impact concern because it couldn't be verified: report it as `unverified` at its potential severity and say what would confirm it.
