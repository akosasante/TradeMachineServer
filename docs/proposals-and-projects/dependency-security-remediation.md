# Dependency Security Remediation

## Compatibility Boundary

This remediation keeps Node 20.10, TypeScript 4.9, routing-controllers 0.9,
class-validator 0.12, class-transformer 0.3, Prisma 4, and Zod 3. It does not
attempt the framework, ORM, compiler, or runtime migrations. TypeORM receives
the within-range 0.3.31 security update, not a new major version.

Do not use `npm audit fix --force`: the current recommendations include
incompatible upgrades and downgrades of application and test dependencies.

## Changes

- Apply within-range security fixes in the lockfile.
- Update the 7.x cross-spawn lockfile entry to 7.1.2 for CVE-2026-137198
  and CVE-2026-137199.
- Constrain Jest Extended to major 3 and ts-jest to major 29 so installs do not
  pull newer tooling requiring a newer compiler or Jest major.
- Constrain nodemon to major 3 for the vulnerable update-notifier dependency.
- Update eslint-plugin-jsdoc to major 46, which supports Node 20, and replace
  its removed newline-after-description rule with tag-lines/startLines.
- Pin preview-email's mailparser dependency to 3.9.3. Later releases pull
  html-to-text 10, which requires Node >=20.19.0. This preserves the current
  runtime at the cost of retaining preview/parser advisories. Remove or revisit
  this override when the Node migration is complete.
- Override mailparser's pinned linkify-it to 5.0.2 for CVE-2026-48801 and
  CVE-2026-59887; remove the override when mailparser can be upgraded.
- Synchronize the shared types package lockfile with its existing tRPC peer
  constraint, resolving CVE-2025-68130 without changing the published version.
- Preserve pre-existing SWC lockfile metadata changes and unrelated work.

## Deferred Findings

The audit snapshot during this remediation moved from 136 findings
(58 high, 9 critical) to 81 findings (23 high, 3 critical).
Counts can change as the advisory database changes.

Remaining high/critical dependency chains include routing-controllers,
class-validator/validator, multer/koa-multer, Axios/Slack, email rendering and
preview dependencies, custom-fonts-in-emails/sharp, OpenTelemetry, Faker,
and Zod. Reassess exploitability
against actual inputs and deployment exposure before release; an audit count
is not an exploitability assessment or a guarantee of application safety.

Coordinate major changes with the existing framework and Prisma migrations.
Email rendering, uploads, telemetry startup, and tRPC validation each need
explicit regression coverage before upgrading their owning packages.

## Temporary Trivy Exceptions

The Trivy workflow uses `.trivyignore.yaml` for the specific advisory IDs,
package versions, and lockfile listed there. The exceptions expire on
2027-03-05; review them by then and remove each exception when its dependency
is upgraded or removed. New advisory IDs and package versions remain visible.
The exceptions represent **accepted, unresolved risk**, not fixed findings or
an assessment that the application is unaffected.

| Dependency | Deferred risk and follow-up |
|---|---|
| class-validator 0.12.2 and validator 13.0.0 | Legacy validation bypass and length validation risks; remove or upgrade with routing-controllers migration. |
| multer 1.3.0 | Koa-only routing-controllers dependency; remove with that framework. |
| multer 1.4.4 and dicer 0.2.5 | Denial-of-service risks in live Express upload routes; migrate uploads and test a supported Multer upgrade. |
| axios 0.21.4 and 0.27.2 | HTTP client, proxy, and prototype-pollution risks; upgrade direct Axios and the Slack webhook dependency and test their integrations. |
| nodemailer 6.10.1 and 7.0.13 | Mail parsing, file/URL access and transport risks; upgrade the mailer and pinned preview/parser dependency chain with email regression tests. |
| OpenTelemetry packages | Telemetry endpoint and header parsing denial-of-service risks; coordinate an OpenTelemetry upgrade and verify telemetry startup and exporters. |
| sharp 0.32.6 | Image processing risks in the custom-fonts-in-emails dependency; upgrade or replace it and verify rendering. |
| uuid 8.3.2 and 9.0.1 | Buffer handling risk; upgrade direct UUID and remove or upgrade Bull's legacy copy. |

These are deferred to avoid overlapping dependency changes with the ongoing
migrations, not because all fixes have been proven incompatible. Reassess
exposure and mitigations before release. Two advisories classified as medium by
Trivy are also excepted because their SARIF security scores are high; medium
and low findings are not blanket-suppressed.

## Verification

On Node 20.10.0, dependency installation completed without engine warnings,
all locked dependency Node engine ranges accepted that runtime, and TypeScript
passed with `./node_modules/.bin/tsc --noEmit --incremental false`.

Focused tests passed: 9 suites, 134 tests, 6 snapshots. Command:

```sh
BASE_URL=http://localhost:3030 NODE_ENV=test ORM_CONFIG=local-test \
  ./node_modules/.bin/jest --config ./jest.config.js --runInBand \
  --coverage=false --forceExit \
  --testPathPattern='tests/unit/(espn/espnApi|scheduled_jobs/mlbMinorsScheduledUpdate|email/mailer|api/routes/v2/trpc)'
```

The mailer snapshots require BASE_URL; do not regenerate snapshots to accept
undefined links. Full database-backed integration and deployment checks are
still required before release. Dependency lifecycle scripts were disabled
during this remediation, so a clean install in the normal build environment
remains an additional release check.