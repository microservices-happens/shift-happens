import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';

const context = process.env.KUBE_TEST_CONTEXT ?? 'docker-desktop';
const namespace = process.env.KUBE_TEST_NAMESPACE ?? 'shift-happens';
const base = process.env.KUBE_TEST_URL ?? 'https://localhost:30443';
const mode = process.argv[2] ?? 'smoke';
assert(['smoke', 'cqrs', 'failover', 'rollout', 'notification', 'event-order', 'saga'].includes(mode),
  'Expected smoke, cqrs, failover, rollout, notification, event-order or saga');
assert(process.env.KUBE_TEST_EMAIL && process.env.KUBE_TEST_PASSWORD, 'Set KUBE_TEST_EMAIL and KUBE_TEST_PASSWORD');
if (mode !== 'smoke') {
  assert.equal(process.env.KUBE_TEST_ALLOW_DISRUPTION, 'yes', 'Use a disposable cluster and opt in to disruption');
}

function kubectl(...args) {
  return execFileSync('kubectl', ['--context', context, '-n', namespace, '--request-timeout=245s', ...args], {
    encoding: 'utf8',
    timeout: 250_000,
  }).trim();
}

async function api(method, path, body, token) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  if (method === 'POST') headers['Idempotency-Key'] = crypto.randomUUID();
  const response = await fetch(base + '/api' + path, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  assert(response.ok, method + ' ' + path + ' returned HTTP ' + response.status);
  return response.json();
}

const { token } = await api('POST', '/v1/auth/login', {
  email: process.env.KUBE_TEST_EMAIL, password: process.env.KUBE_TEST_PASSWORD,
});
assert(token, 'Login must return a token');
const get = (path) => api('GET', path, undefined, token);
const post = (path, body) => api('POST', path, body, token);
const start = new Date(Date.now() + 14 * 86400_000);
const end = new Date(start.getTime() + 3600_000);
const stamp = crypto.randomUUID().slice(0, 8);

async function shifts() {
  const result = await post('/graphql', {
    query: 'query ($from: DateTime!, $to: DateTime!) { shifts(from: $from, to: $to) { shiftId } }',
    variables: {
      from: new Date(start.getTime() - 86400_000).toISOString(),
      to: new Date(end.getTime() + 86400_000).toISOString(),
    },
  });
  assert(!result.errors?.length, JSON.stringify(result.errors));
  assert(Array.isArray(result.data?.shifts));
  return result.data.shifts;
}

async function until(description, check, timeout = 120_000) {
  const deadline = Date.now() + timeout;
  let lastError;
  while (Date.now() < deadline) {
    try {
      if (await check()) return;
    } catch (error) {
      lastError = error;
    }
    await sleep(1000);
  }
  throw new Error(description + ' timed out', { cause: lastError });
}

async function stopped(name, check) {
  const target = 'deployment/' + name;
  const before = JSON.parse(kubectl('get', target, '-o', 'json'));
  assert(before.status.readyReplicas > 0, name + ' must be Ready before the test');
  try {
    kubectl('scale', target, '--replicas=0');
    await until(name + ' shutdown', () => {
      const current = JSON.parse(kubectl('get', target, '-o', 'json'));
      return current.status.observedGeneration === current.metadata.generation && !current.status.replicas;
    });
    return await check();
  } finally {
    kubectl('scale', target, '--replicas=' + before.spec.replicas);
    kubectl('rollout', 'status', target, '--timeout=240s');
  }
}

await until('Scheduling GraphQL available through the gateway', shifts);
const [departments, locations] = await Promise.all([get('/v1/departments'), get('/v1/worklocations')]);
assert(departments.length && locations.length, 'Reference data must be present');
const createShift = () => post('/v1/shifts', {
  departmentId: departments[0].departmentId,
  workLocationId: locations[0].workLocationId,
  shiftName: 'Kubernetes test ' + stamp,
  startDatetime: start.toISOString(),
  endDatetime: end.toISOString(),
  shiftStatus: 'PLANNED',
});
const leaveTypes = () => get('/v1/leavetypes');
const createLeaveType = () => post('/v1/leavetypes', {
  leaveTypeName: 'Kubernetes test ' + crypto.randomUUID().slice(0, 8),
  leaveTypeDescription: 'Recovery fixture',
  requiresApproval: true,
  isPaidLeave: true,
});

if (mode === 'smoke') {
  const created = await createShift();
  assert(created.shiftId, 'Shift write must return a shift ID');
  await until('Scheduling projection', async () => (await shifts()).some((row) => row.shiftId === created.shiftId));
  console.log('PASS login, REST read/write and Scheduling GraphQL projection');
}

if (mode === 'cqrs') {
  const serviceFilter = process.argv[3];
  assert(!serviceFilter || ['scheduling', 'leave'].includes(serviceFilter),
    'CQRS service must be scheduling or leave');
  for (const [service, read, create, id] of [
    ['scheduling', shifts, createShift, 'shiftId'],
    ['leave', leaveTypes, createLeaveType, 'leaveTypeId'],
  ]) {
    if (serviceFilter && serviceFilter !== service) continue;
    const known = await create();
    assert(known[id]);
    const visible = async (item) => (await read()).some((row) => row[id] === item[id]);
    await until(service + ' baseline projection', () => visible(known));
    await stopped(service + '-command', async () => assert(await visible(known)));
    const commandRoute = service === 'scheduling' ? '/v1/shifts' : '/v1/leavetypes';
    await until(service + ' command route healthy after restart', async () => {
      const response = await fetch(base + '/api' + commandRoute, {
        method: 'OPTIONS', headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(8000),
      });
      return response.status < 500;
    });
    const created = await stopped(service + '-query', create);
    assert(created[id]);
    await until(service + ' recovery projection', () => visible(created));
    console.log('PASS ' + service + ' reads during command outage and projection after query recovery');
  }
}

if (mode === 'failover' || mode === 'rollout') {
  const endpoints = () => JSON.parse(kubectl('get', 'endpointslice',
    '-l', 'kubernetes.io/service-name=scheduling-query', '-o', 'json')).items
    .flatMap((slice) => slice.endpoints)
    .filter((endpoint) => endpoint.conditions.ready && endpoint.targetRef?.name)
    .map((endpoint) => endpoint.targetRef.name);
  const ready = endpoints();
  assert(ready.length >= 2, 'Need at least two ready query endpoints');
  const removed = ready[0];
  const samples = [];
  let running = true;
  const traffic = (async () => {
    while (running) {
      const started = performance.now();
      try {
        await shifts();
        samples.push({ ok: true, milliseconds: Math.round(performance.now() - started) });
      } catch {
        samples.push({ ok: false, milliseconds: Math.round(performance.now() - started) });
      }
      await sleep(150);
    }
  })();
  try {
    await until('baseline traffic', () => samples.some((sample) => sample.ok));
    if (mode === 'rollout') {
      kubectl('rollout', 'restart', 'deployment/scheduling-query');
    } else {
      kubectl('delete', 'pod', removed, '--wait=false');
    }
    await until('EndpointSlice removal', () => !endpoints().includes(removed), mode === 'rollout' ? 480_000 : 120_000);
    if (mode === 'rollout') {
      await until('complete rollout', () => {
        const { metadata, status, spec } = JSON.parse(kubectl('get', 'deployment/scheduling-query', '-o', 'json'));
        return status.observedGeneration === metadata.generation && status.updatedReplicas === spec.replicas
          && status.replicas === spec.replicas && status.availableReplicas === spec.replicas;
      }, 480_000);
    }
    const count = samples.length;
    await until('traffic after removal', () => samples.length >= count + 5);
  } finally {
    running = false;
    await traffic;
    kubectl('rollout', 'status', 'deployment/scheduling-query', '--timeout=240s');
    const latencies = samples.filter((sample) => sample.ok).map((sample) => sample.milliseconds);
    console.log(JSON.stringify({
      mode, removed, requests: samples.length, failed: samples.length - latencies.length,
      minMilliseconds: latencies.length ? Math.min(...latencies) : null,
      maxMilliseconds: latencies.length ? Math.max(...latencies) : null,
    }));
  }
  assert(samples.every((sample) => sample.ok), 'Requests failed during ' + mode);
}

async function publishEvent(payload) {
  const rabbitApi = process.env.RABBIT_API ?? 'http://localhost:31672';
  const vhost = encodeURIComponent(process.env.RABBIT_VHOST ?? 'shift-happens');
  const exchange = encodeURIComponent(process.env.RABBIT_EXCHANGE ?? 'shift-happens.events');
  const user = process.env.RABBIT_USER ?? 'shift';
  const password = process.env.RABBIT_PASSWORD;
  assert(password, 'Set RABBIT_PASSWORD for the local RabbitMQ management API');
  const headers = {
    Authorization: 'Basic ' + Buffer.from(user + ':' + password).toString('base64'),
    'Content-Type': 'application/json',
  };
  const response = await fetch(rabbitApi + '/api/exchanges/' + vhost + '/' + exchange + '/publish', {
    headers, method: 'POST', signal: AbortSignal.timeout(8000),
    body: JSON.stringify({
      routing_key: payload.eventType, payload: JSON.stringify(payload), payload_encoding: 'string',
      properties: { delivery_mode: 2, content_type: 'application/json' },
    }),
  });
  assert(response.ok && (await response.json()).routed, 'Event must be routed: ' + payload.eventType);
}

if (mode === 'notification') {
  const { employeeId } = JSON.parse(Buffer.from(token.split('.')[1], 'base64url'));
  assert(employeeId, 'Test account must have an employeeId');
  const { items } = JSON.parse(kubectl('get', 'scaledobjects', '-o', 'json'));
  assert(!items.some((item) => item.spec.scaleTargetRef.name === 'notification-service'
    && item.metadata.annotations?.['autoscaling.keda.sh/paused'] !== 'true'),
  'Pause notification-service autoscaling in the test namespace before running this scenario');
  async function publish(shiftId) {
    const eventId = crypto.randomUUID();
    const now = new Date();
    const assignmentId = now.getTime() % 2_000_000_000;
    await publishEvent({
      eventId, eventType: 'scheduling.assignment.created.v1', occurredAt: now.toISOString(), producer: 'scheduling-service',
      aggregateId: assignmentId, aggregateVersion: 1, correlationId: crypto.randomUUID(), causationId: null,
      data: {
        shiftAssignmentId: assignmentId, shiftId, employeeId, assignmentStatus: 'ASSIGNED',
        assignedDatetime: now.toISOString(), shiftStartDatetime: start.toISOString(), shiftEndDatetime: end.toISOString(),
      },
    });
    return eventId;
  }
  const delivered = async (id) => (await get('/v1/notifications')).some((notice) => notice.sourceEventId === id);
  const shift = await createShift();
  const lagStart = performance.now();
  const baseline = await publish(shift.shiftId);
  await until('Normal notification delivery', () => delivered(baseline));
  const elapsed = Math.round(performance.now() - lagStart);
  const backlog = await stopped('notification-service', () => publish(shift.shiftId));
  await until('Notification catch-up', () => delivered(backlog));
  console.log(JSON.stringify({ recovery: 'PASS', p03ObservedMilliseconds: elapsed }));
  assert(elapsed <= 5000, 'Notification delivery exceeded 5 seconds');
}

async function projectedShift(shiftId) {
  const result = await post('/graphql', {
    query: 'query ($id: Int!) { shift(shiftId: $id) { shiftName status assignments { shiftAssignmentId status } } }',
    variables: { id: shiftId },
  });
  assert(!result.errors?.length, JSON.stringify(result.errors));
  return result.data.shift;
}

if (mode === 'event-order') {
  const shift = await createShift();
  await until('Original shift projection', () => projectedShift(shift.shiftId));
  const makeEvent = (version) => ({
    eventId: crypto.randomUUID(), eventType: 'scheduling.shift.updated.v1',
    occurredAt: new Date().toISOString(), producer: 'scheduling-service',
    aggregateId: shift.shiftId, aggregateVersion: version,
    correlationId: crypto.randomUUID(), causationId: null,
    data: {
      shiftId: shift.shiftId, departmentId: departments[0].departmentId, workLocationId: locations[0].workLocationId,
      shiftName: 'Kubernetes version ' + version + ' ' + stamp, shiftStatus: 'PLANNED',
      startDatetime: start.toISOString(), endDatetime: end.toISOString(), requiredJobRoles: [],
    },
  });
  const [older, newer, latest] = [2, 3, 4].map(makeEvent);
  for (const event of [newer, latest, older, newer]) await publishEvent(event);
  await until('Latest projection', async () => (await projectedShift(shift.shiftId))?.shiftName === latest.data.shiftName);
  await sleep(2000);
  assert.equal((await projectedShift(shift.shiftId)).shiftName, latest.data.shiftName);
  console.log('PASS Scheduling projection kept the newest snapshot after lower versions and a duplicate');
}

if (mode === 'saga') {
  const approverEmployeeId = JSON.parse(Buffer.from(token.split('.')[1], 'base64url')).employeeId;
  const employeeId = Number(process.env.KUBE_TEST_EMPLOYEE_ID);
  const jobRoleId = Number(process.env.KUBE_TEST_JOB_ROLE_ID);
  assert(Number.isSafeInteger(employeeId) && employeeId > 0 && employeeId !== approverEmployeeId
    && Number.isSafeInteger(jobRoleId) && jobRoleId > 0, 'Set a test employee and their active job role');
  const leaveType = await createLeaveType();
  const leaveTypeId = leaveType.leaveTypeId;
  await post('/v1/leaveledgers', {
    employeeId, leaveTypeId, changeAmountDays: 25, transactionType: 'ACCRUAL', referenceEntityType: 'kube-test',
  });
  const paths = [
    { hours: 336, expected: 'APPROVED' },
    { hours: 4, expected: 'REJECTED' },
    { hours: 384, expected: 'REJECTED', timeout: true },
  ];
  for (const path of paths) {
    const begins = new Date(Date.now() + path.hours * 3600_000);
    const shift = await post('/v1/shifts', {
      departmentId: departments[0].departmentId, workLocationId: locations[0].workLocationId,
      shiftName: 'Saga ' + stamp + ' ' + path.hours, startDatetime: begins.toISOString(),
      endDatetime: new Date(begins.getTime() + 3600_000).toISOString(), shiftStatus: 'PLANNED',
      requiredJobRoles: [{ jobRoleId, requiredEmployeeCount: 1 }],
    });
    const { shiftAssignmentId } = await post('/v1/shiftassignments', {
      shiftId: shift.shiftId, employeeId, assignmentStatus: 'ASSIGNED',
    });
    const date = begins.toISOString().slice(0, 10);
    const { leaveRequestId } = await post('/v1/leaverequests', {
      employeeId, leaveTypeId, startDate: date, endDate: date,
    });
    const approve = async () => {
      await post('/v1/leaveapprovals', {
        leaveRequestId, approverEmployeeId, decision: 'APPROVED', leaveComment: 'Kubernetes test',
      });
      await until('Leave ' + path.expected, async () => {
        const request = await get('/v1/leaverequests/' + leaveRequestId);
        return request.requestStatus === path.expected;
      }, path.timeout ? 420_000 : 120_000);
    };
    if (path.timeout) {
      await stopped('scheduling-command', approve);
    } else {
      await approve();
      const expectedAssignment = path.expected === 'APPROVED' ? 'RELEASED_FOR_LEAVE' : 'ASSIGNED';
      await until('Assignment ' + expectedAssignment, async () => (await projectedShift(shift.shiftId))
        ?.assignments.some((row) => row.shiftAssignmentId === shiftAssignmentId && row.status === expectedAssignment));
    }
    console.log('PASS Saga ' + (path.timeout ? 'timeout compensation' : path.expected));
  }
}
