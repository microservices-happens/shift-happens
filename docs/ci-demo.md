# The CI pipeline in one page

There are **four workflow files** in `.github/workflows/`. That is on purpose: one gate for pull
requests, one aggregate system test, one static analysis, one scheduled report.

| File | Runs when | Jobs | What it proves |
|---|---|---|---|
| `ci.yml` | every PR, every push to `main`, manual | `changes` → `tests` (matrix) → `images` (matrix, tagged with the release version + SHA) → `ci`, plus `contracts` / `frontend` when those paths change and `versioning` on every run | the service compiles, its unit **and** integration tests pass, its image builds and is scanned, and every deployable's semver still matches what `kubernetes/` pins |
| `system-tests.yml` | PR whose change can affect a suite (see the impact map below), every push to `main`, nightly 02:00 UTC, manual | `changes` → `build-images` (matrix) → `cooperation-tests` + `browser-e2e` → `system-tests` | two or more real services plus RabbitMQ cooperate in containers, and a browser walks the business flows over the full Compose stack |
| `codeql.yml` | every PR, push to `main`, weekly | `analyze` | static security analysis of the Java code |
| `nightly-shift-risk.yml` | nightly 03:00 UTC, manual | `report` | a scheduled, domain-specific report: understaffing, double booking, unreleased leave |

**`ci` and `system-tests` are the checks to require in branch protection.** Both always run, so a
red matrix row, a red cooperation test or a red browser flow turns the gate red.

## Which change triggers which system test

`system-tests.yml` does not run on every pull request on purpose: booting the system costs minutes and
most changes cannot affect it. A `changes` job reads the diff and picks the suites, and only the
images those suites need are built:

| Change under | cooperation tests | browser e2e | images built |
|---|---|---|---|
| `services/identity-service`, `services/workforce-service`, `services/scheduling-service`, `services/leave-service` | yes | yes | 8 |
| `services/ai-service` | yes (Scheduling → AI) | no | 5 |
| `services/notification-service`, `services/audit-service` | no | yes (the header polls notifications, the audit page reads the log) | 7 |
| `frontend/**` | no (it cannot change messaging) | yes | 7 |
| `contracts/**`, `tests/cooperation/**`, `docker-compose*.yml`, `scripts/seed-dev.sh`, `services/workforce-service/seed/**`, the workflow itself | yes | yes | 8 |
| `services/email-function/**`, `functions/**`, `docs/**`, `kubernetes/**`, anything else | no | no | 0 |

When a suite is selected it runs **whole** (all three cooperation tests, the full browser walk), so a
selection mistake can only cost time, never silence. The `changes` job writes the decision to the run
summary.

## What runs in parallel

- `tests` is a matrix: one row per changed service. A change under `contracts/` therefore runs all
  eight slices at the same time.
- `images` is a second matrix for the same services, running alongside `tests`.
- `system-tests` builds only the images its selected suites need in a matrix, then runs the
  cooperation tests and the browser suite side by side against those images.

## Data shared between jobs

| Mechanism | Where | What travels |
|---|---|---|
| `actions/cache`, key `m2-<os>-jdk21-v1` | `ci.yml`, `codeql.yml` | the Maven repository, shared by all services (one download per OS/JDK) |
| artifacts | `ci.yml` (test reports), `system-tests.yml` (images via `docker save`/`docker load`), `nightly-shift-risk.yml` (report) | files passed from one job to another |
| `$GITHUB_STEP_SUMMARY` | all | the human-readable result on the run page |

## How to run things

```bash
# everything that changed (normal PR / main behaviour)
gh workflow run ci
# one slice only, including its image build and Trivy scan
gh workflow run ci -f services=identity-service
# the cross-service system tests
gh workflow run system-tests
# the scheduled domain report, with an issue if it finds something
gh workflow run nightly-shift-risk -f horizon_days=7 -f create_issue=false
```

Locally, without GitHub: `mvn -B -f services/<service>/pom.xml verify` (unit + integration) and
`mvn -B -f tests/cooperation/pom.xml verify` (system tests, needs the images built first — see
`tests/cooperation/README.md`).

## What to point at during a demo

1. Open a PR: one run, the `ci` job graph with the `tests` and `images` matrices side by side.
2. Open the `image (...)` job and scroll to the Trivy table.
3. Open the run summary: the table written by the `ci` aggregate job.
4. Open a PR that touches `services/leave-service/**`: `system-tests` shows the impact table in its
   summary, then `build-images` fans out over exactly the images the two suites need, and
   `cooperation-tests` and `browser-e2e` run side by side.
5. Open a docs-only PR: `system-tests` skips both suites and the aggregate check stays green.

## SonarQube Cloud (P1.5)

One SonarQube Cloud project for the whole monorepo, configured by `sonar-project.properties` and run by the
`sonar` job in `ci.yml`. It excludes the monolith (`src/`, root `pom.xml`), `target/`, `node_modules/` and
generated code, and fails the job (and so `ci`) when the quality gate is red. Without the setup below the job
skips and stays green; it also skips on fork and Dependabot PRs, where secrets are unavailable.
Coverage is not wired in yet (no JaCoCo in the service POMs).

One-time setup (needs admin rights):

1. Sign in to https://sonarcloud.io with GitHub, create or pick an organisation, and import
   `microservices-happens/shift-happens` as one project. Choose "With GitHub Actions" and turn off Automatic Analysis
   (project Administration -> Analysis Method), or the CI scan is rejected.
2. Generate a token (My Account -> Security) and add it as the repository secret `SONAR_TOKEN`.
3. Add repository variables `SONAR_ORGANIZATION` (organisation key) and `SONAR_PROJECT_KEY` (project key).
4. Keep the default "Sonar way" quality gate or assign your own under the project's Quality Gate settings.
5. Re-run `ci` and confirm the `sonarqube` job ran the scan instead of skipping.

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `status code: 403` from Maven Central | transient CDN rejection. Re-run the failed job (`gh run rerun <id> --failed`); the `-Dmaven.wagon.http.retryHandler.count=3` flag is already set on every Maven call |
| `Unable to resolve action ... trivy-action@0.28.0` | its tags carry a `v` prefix. We pin `aquasecurity/trivy-action@v0.36.0` |
| Trivy finds HIGH CVEs but the job is green | intended: the scan is report-only while `TRIVY_EXIT_CODE` is unset. Set the repository variable `TRIVY_EXIT_CODE=1` to make it blocking (P6.7) |
| `system-tests` fails with "image ... not found" | the image is not in the impact map. A cooperation test needs its services in `COOPERATION_IMAGES`; the browser stack additionally needs whatever the Compose services reference (the gateway waits for notification and audit). `--no-build` is deliberate: the suite must fail, not rebuild |
| `browser-e2e` fails at login or on a missing demo employee | `scripts/seed-dev.sh` did not run or the stack was not healthy. The job keeps `docker compose logs` and the Playwright report/traces as artifacts |
| A required `ci` check stays "Expected" | the PR must touch a path the workflow listens to, or run it manually with `-f services=...` |

## What was removed, and how to bring it back

Per-service workflow files, a separate contracts/frontend workflow, the OS×JDK matrix, the
API-triggered demo and the dependency-review action were removed to keep this to one page. Each was
a thin wrapper around what `ci.yml` already does. If you want the OS×JDK matrix back for the
presentation, it is a copy of the `tests` job with
`strategy: matrix: { os: [ubuntu-latest, windows-latest], java: ['21','25'] }` and
`continue-on-error` on the experimental cell.
