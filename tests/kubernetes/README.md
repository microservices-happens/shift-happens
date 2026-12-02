# Kubernetes verification

These are local tests against a Kubernetes deployment. Kubernetes runs the application and the k6
load generator. The Node scripts drive the tests from the workstation through the gateway and
observe Kubernetes state through kubectl.

Use a disposable local stack with working reference data and a Manager or Administrator account.
The scripts create persistent test records. The disruption scenarios stop or replace workloads,
and the event-order scenario injects synthetic projection events. Run these tests sequentially.

## Run the application scenarios

In PowerShell, set the test account and allow the Node processes to use the local Caddy certificate.

```powershell
$env:KUBE_TEST_EMAIL = '<local test administrator email>'
$env:KUBE_TEST_PASSWORD = '<local test administrator password>'
$env:NODE_TLS_REJECT_UNAUTHORIZED = '0'
node tests/kubernetes/scenarios.mjs smoke
```

Defaults are context `docker-desktop`, namespace `shift-happens`, and gateway
`https://localhost:30443`. Override them with `KUBE_TEST_CONTEXT`, `KUBE_TEST_NAMESPACE`
and `KUBE_TEST_URL`. Set the gateway URL to the namespace under test.

```powershell
$env:KUBE_TEST_ALLOW_DISRUPTION = 'yes'
node tests/kubernetes/scenarios.mjs cqrs
node tests/kubernetes/scenarios.mjs failover
node tests/kubernetes/scenarios.mjs rollout
```

CQRS restores each Deployment's original replica count in a finally block. Kubernetes HPA
deactivates while its target is explicitly set to zero and resumes when the target is scaled
back up. To rerun only one CQRS service, append `scheduling` or `leave` to the command.
Failover and rollout print request timings and pass or fail against gateway traffic.

For the Saga, specify a test employee distinct from the caller and one active job role for that
employee. The timeout case holds Scheduling command down while waiting for Leave's compensation.

```powershell
$env:KUBE_TEST_EMPLOYEE_ID = '<employee ID>'
$env:KUBE_TEST_JOB_ROLE_ID = '<that employee’s active job role ID>'
node tests/kubernetes/scenarios.mjs saga
```

## Run the queue scenarios

The email test uses RabbitMQ management on port 31672 and Mailpit on port 30025 by default.
It reads the RabbitMQ password from the namespace Secret unless `RABBIT_PASSWORD` is set.

```powershell
node tests/kubernetes/email-keda.mjs
```

This verifies that the idle queue triggers new Jobs after publishing, all 25 unique mails arrive,
and the queue and active Jobs return to zero. Duplicate deliveries are reported separately.

For event ordering and notification recovery, set `RABBIT_PASSWORD` for the local RabbitMQ
management API. The notification check temporarily scales the service to zero. Pause its KEDA
ScaledObject for the check and restore its previous annotation afterward. For the default setup,
where the ScaledObject is initially unpaused:

```powershell
node tests/kubernetes/scenarios.mjs event-order

kubectl --context docker-desktop -n shift-happens annotate scaledobject notification-service autoscaling.keda.sh/paused=true
try {
    node tests/kubernetes/scenarios.mjs notification
} finally {
    kubectl --context docker-desktop -n shift-happens annotate scaledobject notification-service autoscaling.keda.sh/paused-
}
```

The notification check records time until an in-app notification is observable through the gateway.
The five-second result is a single local sample per execution.

## Run k6 inside Kubernetes

Use the administrator credentials above and a disposable Workforce database with a valid work
location at ID 1. Load the performance fixture before starting the Jobs.

```powershell
Get-Content tests/performance/seed-performance.sql -Raw |
    kubectl --context docker-desktop -n shift-happens exec -i deployment/workforce-db -- psql -U workforce -d workforce

./tests/kubernetes/run-k6.ps1 -Profile baseline
./tests/kubernetes/run-k6.ps1 -Profile concurrency
```

Each invocation saves the k6 log and deployment image tags in the OS temporary directory under
`shift-happens-k6`. Use `-ResultDirectory` to choose another location. The temporary Job,
ConfigMap and credential Secret are removed after the run. The two profiles measure different
requirements. The concurrency profile uses 200 read VUs and one write VU with a shared test login.

## Verification on Docker Desktop Kubernetes

- 2026-12-02 — All listed application Deployments reached their expected ready replica counts.
- 2026-12-02 — The stock smoke script got HTTP 401 for its documented demo login. The cluster uses
  different test accounts and its Identity Secret has empty bootstrap credentials.
- 2026-12-02 — Both k6 Job profiles reached Identity through the in-cluster gateway. The connectivity
  checks used a placeholder login and failed at setup with HTTP 401, before generating load.
- 2026-12-02 — The automated email KEDA check passed with 25 unique deliveries, no duplicates,
  an empty queue, and zero active Jobs. An earlier diagnostic burst delivered all 25 unique mails
  with one extra delivery.
- 2026-12-02 — Reset the existing local test Administrator's password. The Kubernetes smoke
  scenario passed login, REST read/write, and observation of the written shift through GraphQL.
- 2026-12-02 — k6 baseline, 50 read and 10 write VUs for 60 seconds, found 1,009 employees and zero
  request failures. Read p95 was 2.23 s against a 300 ms target. Write p95 was 858.42 ms against
  an 800 ms target. The two latency thresholds failed.
- 2026-12-02 — k6 concurrency sustained 200 read VUs and one write VU for 60 seconds. Read p95
  was 7.84 s and 2,159 read requests failed (42.59%). Caddy logged HTTP 503 with
  `no upstreams available` for the Scheduling GraphQL route during the run. P-05 failed.
- 2026-12-02 — The Scheduling event-order scenario passed with lower versions and a duplicate
  delivered after the newest snapshot.
- 2026-12-02 — Notification backlog delivery passed after restarting the service. In-app delivery
  under normal load was observed after 536 ms in one sample.
- 2026-12-02 — Scheduling query failover passed. All 10 requests around pod removal succeeded,
  at 36–77 ms, and the removed pod left the Service's ready endpoints.
- 2026-12-02 — The Scheduling query rollout completed, but the availability check failed because
  some GraphQL requests failed during the rollout.
- 2026-12-02 — Leave Saga passed approval, rejection with compensation, and timeout compensation
  while Scheduling command was unavailable.
- 2026-12-02 — Scheduling CQRS passed reads during a command outage, an accepted write while query
  was down, and projection catch-up after query returned. The first CQRS attempt found an HTTP 503
  shortly after Kubernetes marked the restarted command pod Ready. The runner now waits for the
  command route before starting the next outage.
- 2026-12-02 — Leave CQRS passed reads during a command outage, an accepted write while query was
  down, and projection catch-up after query returned. The first run reused a leave type name and
  got HTTP 409. The test now creates a unique name for each write.
