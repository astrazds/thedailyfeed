# Security

Please report vulnerabilities privately using [GitHub's vulnerability reporting
form](https://github.com/astrazds/thedailyfeed/security/advisories/new).
If private reporting is temporarily unavailable, ask the maintainer to enable
it without posting vulnerability details in a public issue.

Include the affected commit or release, expected behavior, impact, and a minimal
reproduction using synthetic data. Never send working credentials, private feed
URLs, complete environments, browser subscriptions, or captured article bodies.
Only test instances and feed endpoints you own or have permission to assess.
There is no guaranteed response time or paid bounty program.

Security fixes target the latest release. Self-hosters should review updates and
run behind a trusted HTTPS reverse proxy with rate and request-body limits.
Keep `ALLOW_PRIVATE_NETWORKS=false`; it is an SSRF escape hatch, not a routine
compatibility option. Article HTML drops localhost and private IP literals in
image and link destinations. The Expo web adapter runs DOMPurify before
normalization and bounded React Native HTML rendering. A missing DOM returns
empty markup.
Metrics are unavailable in production until a private bearer token is
configured and should also be restricted at ingress.

Feed progress and retries use the same destination checks, cancellation, and
timeout budgets as initial retrieval. A visible failure is not a reason to
enable private-network access. Reader and manager browser fixtures block external
traffic and service workers. A separate production runtime check enables the
worker and verifies offline shell loading and the absence of cached API responses.
Neither test establishes production ingress security. See the [verification scope](TECHNICAL.md#testing).

## Dependency advisory review

The 4 December 2026 review left `pnpm audit` and `npm audit --prefix mobile`
with no known vulnerabilities. Every affected package was build or lint
tooling. None of them handles feed or article input.

| Dependency | Affected path | Disposition |
| --- | --- | --- |
| [`cross-spawn`](https://github.com/advisories/GHSA-ghv9-86vm-4v8m) | ESLint in the root package. The advisories affect Windows only. | ESLint's existing `^7.0.6` range resolves 7.1.2. |
| [`glob`](https://github.com/advisories/GHSA-qxr8-q827-836c) and [`zod`](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5) | Serwist's service-worker build in the root package. Expo's CLI and config tooling in the Expo package. | Serwist 9.5.15 and Expo 57.0.34 depend on glob 14.0.7. Serwist's zod resolves 4.6.7. Expo 57.0.34 no longer depends on zod. |
| [`minimatch`](https://github.com/advisories/GHSA-c859-jr93-m5j4) | glob 14 and typescript-eslint 8.74 in the root package. glob 14 and `@expo/fingerprint` in the Expo package. | All paths resolve 11.0.10. Every `@expo/fingerprint` release still declares `^10.2.6`, so a `@expo/fingerprint@^0.20.17` override selects `^11.0.8`. ESLint's minimatch 3 is outside the affected range. |

`@expo/fingerprint` uses only the `Minimatch` class, its `pattern` and `negate`
fields, and `match()`. None of them was removed in minimatch 11. Fingerprint's
ignore rules made the same decisions under minimatch 10.2.6 and 11.0.10 for
about 29,000 project and dependency paths.

Expo 57.0.34 uses xcode 4, which has no `uuid` dependency. The October review's
`xcode@3.0.1` UUID override and the `zod` pin no longer match any package, so
they were removed. GitHub withdrew the October advisories for
[`braces`](https://github.com/advisories/GHSA-vfj7-8cjw-p6xm) and
[`node-forge`](https://github.com/advisories/GHSA-86w9-cpqp-85rv).

Recheck with `pnpm audit`, `npm audit --prefix mobile`, and
`npm ls --prefix mobile --all` after toolchain updates. `npm audit fix --force`
proposes Expo downgrades that are incompatible with this project's supported
toolchain.

See [DEPLOYMENT.md](DEPLOYMENT.md) for hardened hosting and
[TECHNICAL.md](TECHNICAL.md) for the application's security boundaries.
