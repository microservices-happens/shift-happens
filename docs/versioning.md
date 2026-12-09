# Versioning strategy

Every artefact we can deploy has exactly one semantic version, and the version is the identity of a
release. This page is the rule book; `scripts/verify-versions.sh` enforces the mechanical part on every
pull request, and `scripts/release.sh` performs a release.

## One version per deployable, in the manifest that already owns it

| Deployable | Version lives in | Example tag |
|---|---|---|
| `identity-service`, `workforce-service`, `scheduling-service`, `leave-service`, `ai-service`, `notification-service`, `audit-service` | `services/<name>/pom.xml` → `<version>` | `identity-service/v1.2.0` |
| `email-function` | `functions/email-function/pom.xml` → `<version>` | `email-function/v1.0.0` |
| `frontend` | `frontend/package.json` → `version` | `frontend/v1.1.0` |

There is deliberately **no shared parent POM and no central version file**: a service is independently
deployable, so it owns its own version and is released on its own schedule. The CQRS pairs share one
image and therefore one version — `scheduling-command` and `scheduling-query` are the same codebase
deployed twice.

Semantic versioning (MAJOR.MINOR.PATCH), interpreted for a service:

| Bump | When | Example |
|---|---|---|
| MAJOR | a breaking change for a consumer: a removed/renamed REST field, a new required field, a changed meaning, a removed event, or a breaking change to a published contract | `leave-service` 2.0.0 |
| MINOR | additive and backwards compatible: a new endpoint, a new optional field, a new event, a new GraphQL field | `workforce-service` 1.3.0 |
| PATCH | no contract change: bug fix, internal refactor, dependency bump, performance | `audit-service` 1.0.1 |

## Releasing

```bash
# 1. bump the manifest and re-pin every kubernetes/ manifest that deploys it
scripts/release.sh scheduling-service 1.1.0

# 2. the script runs scripts/verify-versions.sh and prints the rest:
git switch -c release/scheduling-service-1.1.0
git add -A && git commit -m "chore(release): scheduling-service 1.1.0"
#    ... open the PR, get it reviewed and merged ...
git fetch origin
git tag -a scheduling-service/v1.1.0 -m "scheduling-service 1.1.0" origin/main
git push origin scheduling-service/v1.1.0
```

`scripts/release.sh` refuses a non-semver argument, a version that is not greater than the current one,
and an unknown deployable; if nothing in `kubernetes/` references the image it stops and tells you to
add the deployment first. The annotated tag `<name>/v<version>` marks the merged commit, so
`git tag --list '*/v*'` is the release history and `git describe` works per service.

## First release

The repository has no `*/v*` tags yet. Once this change is on `main`, tag the merged commit once per
deployable and push the tags — from then on every release goes through `scripts/release.sh`:

```bash
for deployable in identity-service workforce-service scheduling-service leave-service \
                  ai-service notification-service audit-service email-function frontend; do
    git tag -a "$deployable/v1.0.0" -m "$deployable 1.0.0" origin/main
done
git push origin --tags
```

## Container images

Every publish produces three tags (see the `images` job in `.github/workflows/ci.yml`):

| Tag | Purpose |
|---|---|
| `ghcr.io/microservices-happens/<name>:<version>` | **the release**, immutable, this is what `kubernetes/` pins |
| `ghcr.io/microservices-happens/<name>:<sha>` | the exact commit, for tracing and bisecting |
| `ghcr.io/microservices-happens/<name>:main` | a moving convenience pointer to the newest `main` build; **never deployed** |

Images also carry OCI labels (`org.opencontainers.image.version`, `.revision`, `.source`) and are built
for `linux/amd64` and `linux/arm64` in one manifest list. Because the version tag is immutable, the
manifests use `imagePullPolicy: IfNotPresent`; `:latest` is never used, and `:main` is only for a human
who wants the newest build in a scratch cluster.

Rolling back is a Git operation: set the image back to the previous version tag, `kubectl apply`, done.
The old image is still in the registry because tags are never overwritten.

## Databases

Flyway per service, `src/main/resources/db/migration`, forward-only: `V1__init.sql`, `V2__...`. A migration
that has shipped is never edited; the next change is a new `V<n>__` file, which keeps replay on an empty
database and upgrade of an existing one identical. The MongoDB read models in `scheduling-query` and
`leave-query` are **not** migrated at all — they are projections rebuilt from the event stream, so a
schema change is a rebuild, not a migration.

## REST APIs

URL versioning: every service serves `/v1/<resource>` and the gateway exposes it as `/api/v1/...`.
Additive changes (new optional field, new endpoint) stay in `v1`. A breaking change gets `/v2/...`
alongside `v1` and both are served until the frontend has moved; only then is `v1` removed. The policy
and the current surface are in `contracts/README.md` and the OpenAPI files in `contracts/openapi/`.

## GraphQL

Not versioned by design: one endpoint, `/api/graphql`. Add fields; mark obsolete fields
`@deprecated(reason: "...")` and keep them until the frontend no longer queries them
(`contracts/graphql/scheduling.graphql`).

## Events

The version is part of the event type and therefore the routing key:
`<context>.<entity>.<event>.vN`, for example `leave.request.approved.v1`. A breaking payload change
publishes `.v2` **in parallel** with `.v1`; the producer keeps both until every consumer has migrated (the
consumer queues are documented in `contracts/events/catalog.md`). Additive fields do not bump the version —
consumers ignore unknown fields.

## Contracts

`contracts/` is the source of truth and changes by pull request only, with the owners of every affected
service as reviewers. The rule is additive-first: adding an optional field or an endpoint is fine;
removing or repurposing one is a MAJOR change for the service that implements it and needs the `/v2` or
`.v2` route above. An event change is one PR that updates the AsyncAPI entry, the catalog, the JSON
Schema and both the producer and the consumers together (see `contracts/README.md`).

## Which version is this container?

Every Spring Boot deployable runs the `build-info` goal, so the running process knows the version it
was built from and exposes it at **`GET /info`** (public, like `/health` — it exposes nothing but build
metadata):

```bash
curl -s http://localhost:8080/info
{"build":{"artifact":"audit-service","group":"dk.ek.shift_happens","name":"audit-service",
          "version":"1.0.0","time":"2026-12-03T10:00:36.133Z"}}
```

The value comes from the pom at build time, so it cannot drift from the image tag: the same `<version>`
that tags the image is the one the process reports. That is what makes "which version is this pod?" a
one-command question during a rollout or an incident.

## Rolling updates

Application Deployments use `strategy: RollingUpdate` with `maxSurge: 1` and `maxUnavailable: 0`, and
every one of them has a readiness probe on `GET /health` (the gateway probes its TLS socket). A rollout
therefore starts the new pod, waits until the probe passes and only then terminates the old one, so a
single-replica service still serves traffic throughout. `kubectl rollout status` shows it, and
`kubectl rollout undo` is the rollback.

`Recreate` is used deliberately where two instances cannot coexist: the PostgreSQL/MongoDB deployments
(one pod owns a `hostPath` volume), RabbitMQ, Keycloak (realm import) and the observability stack
(Grafana/Loki/Prometheus/Tempo volumes). Those are infrastructure with a single writer, not the services
the report's zero-downtime claim is about.

## What CI enforces, and what only review can catch

`scripts/verify-versions.sh` runs in the `versioning` job of `ci.yml` on every pull request. It fails when:

1. a deployable does not declare a plain `X.Y.Z` version (a `-SNAPSHOT` cannot be pinned, so it cannot be
   deployed);
2. a `kubernetes/` manifest pins a floating tag (`:main`, `:latest`) or a version other than the one the
   manifest declares;
3. a deployable has no matching manifest in `kubernetes/`;
4. a path in `contracts/openapi/*.yaml` is not under `/v<N>/`, or `N` is not the major of that document's
   `info.version` (so `/v1` paths and `version: 1.x.y` must agree);
5. an event type in `contracts/asyncapi.yaml` does not end in `.v<N>`.

What the script cannot judge is the *semantics* — whether a change deserved MAJOR, MINOR or PATCH, and
whether a contract change was really additive. That is a review question, and the answer goes in the PR
description.

