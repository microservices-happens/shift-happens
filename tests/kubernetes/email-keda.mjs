import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const context = process.env.KUBE_TEST_CONTEXT ?? 'docker-desktop';
const namespace = process.env.KUBE_TEST_NAMESPACE ?? 'shift-happens';
const rabbit = process.env.RABBIT_API ?? 'http://localhost:31672';
const mailpit = process.env.MAILPIT_API ?? 'http://localhost:30025';
const vhost = process.env.RABBIT_VHOST ?? 'shift-happens';
const count = 25;
const marker = 'KedaTest' + crypto.randomUUID().replaceAll('-', '');
const kubectl = (...args) => execFileSync('kubectl', [
  '--context', context, '-n', namespace, '--request-timeout=8s', ...args,
], { encoding: 'utf8', timeout: 10_000 });
const password = process.env.RABBIT_PASSWORD ?? Buffer.from(kubectl('get', 'secret', 'rabbitmq-secrets',
  '-o', 'jsonpath={.data.RABBITMQ_DEFAULT_PASS}'), 'base64').toString();
assert(password, 'RabbitMQ password is required');
const user = process.env.RABBIT_USER ?? 'shift';
const headers = { Authorization: 'Basic ' + Buffer.from(user + ':' + password).toString('base64') };

async function json(url, options) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(8000) });
  assert(response.ok, 'HTTP ' + response.status + ' from ' + url);
  return response.json();
}

async function observe() {
  const queue = await json(rabbit + '/api/queues/' + encodeURIComponent(vhost) + '/email.send', { headers });
  const jobs = JSON.parse(kubectl('get', 'job', '-l', 'scaledjob.keda.sh/name=email-function', '-o', 'json')).items;
  const mail = await json(mailpit + '/api/v1/search?query=' + encodeURIComponent('subject:' + marker) + '&limit=100');
  const subjects = new Set(mail.messages.map((message) => message.Subject));
  return {
    queued: queue.messages ?? 0,
    active: jobs.filter((job) => !job.status.conditions?.some((condition) =>
      ['Complete', 'Failed'].includes(condition.type) && condition.status === 'True')).length,
    jobs: jobs.map((job) => job.metadata.uid),
    delivered: Array.from({ length: count }, (_, index) => marker + ' ' + index)
      .filter((subject) => subjects.has(subject)).length,
    deliveries: mail.messages_count,
  };
}

const before = await observe();
assert(before.queued === 0 && before.active === 0, 'Wait for the email queue and Jobs to become idle: ' + JSON.stringify(before));
execFileSync(process.execPath, [fileURLToPath(new URL('../../scripts/keda-email-burst.mjs', import.meta.url)), String(count)], {
  stdio: 'inherit',
  env: { ...process.env, RABBIT_API: rabbit, RABBIT_VHOST: vhost, RABBIT_USER: user,
    RABBIT_PASSWORD: password, BURST_SUBJECT: marker },
});
const deadline = Date.now() + 180_000;
let sawJob = false;
let last;
while (Date.now() < deadline) {
  last = await observe();
  if (last.jobs.some((uid) => !before.jobs.includes(uid))) sawJob = true;
  if (sawJob && last.queued === 0 && last.active === 0 && last.delivered === count) {
    console.log(JSON.stringify({
      result: 'PASS', sent: count, delivered: last.delivered, duplicateDeliveries: last.deliveries - last.delivered,
      queued: last.queued, active: last.active,
    }));
    process.exit(0);
  }
  await sleep(2000);
}
throw new Error('Email Job did not return to idle after delivery: ' + JSON.stringify(last));
