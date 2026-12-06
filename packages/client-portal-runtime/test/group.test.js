import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import test from 'node:test';
import { openBrokerDatabase } from '../broker/schema.js';
import { TARGET_KEY_PATTERN, deriveTargetKey } from '../broker/targets.js';
import { SESSION_SECRET, linkPolicy, stackContainer, startBroker } from './support.js';

const groupTargets = (...suffixes) => suffixes.map(([suffix, label]) => ({
  stackRef: `stack-${suffix}`,
  expectedProjectName: `project-${suffix}`,
  label,
}));
const apply = (broker, policy, expectedRevision, operationId) =>
  broker.admin('/admin/links/apply', { body: { policy, expectedRevision, operationId } });
const readDatabase = (broker, query) => {
  const database = openBrokerDatabase(broker.databasePath);
  try {
    return query(database);
  } finally {
    database.close();
  }
};

test('a group link serves an overview and per-application dashboards scoped to its own targets', { timeout: 30_000 }, async (t) => {
  const containers = [
    stackContainer('a-web', 'stack-a', 'project-a'),
    stackContainer('a-db', 'stack-a', 'project-a', { State: 'exited', Labels: { 'servercompass.stack_id': 'stack-a', 'com.docker.compose.project': 'project-a', 'servercompass.role': 'database' } }),
    stackContainer('b-web', 'stack-b', 'project-b'),
    stackContainer('c-web', 'stack-c', 'project-c'),
    stackContainer('d-web', 'stack-d', 'project-d'),
  ];
  const broker = await startBroker(t, containers);

  const health = await broker.admin('/admin/health', { method: 'GET' });
  assert.equal(health.body.protocolVersion, 3);
  assert.equal(health.body.schemaVersion, 4);
  assert.deepEqual(health.body.features, ['multi_target']);

  const applied = await apply(broker, linkPolicy('group-link', 'scp_group', {
    targets: groupTargets(['a', 'Shop'], ['b', 'Blog']),
  }), 0, 'op-group-apply-1');
  assert.equal(applied.status, 200);
  assert.equal(applied.body.revision, 1);
  assert.equal(applied.body.targetCount, 2);
  // An idempotent replay returns the recorded result, including targetCount.
  assert.deepEqual((await apply(broker, linkPolicy('group-link', 'scp_group'), 0, 'op-group-apply-1')).body, applied.body);

  const classic = await apply(broker, linkPolicy('classic-link', 'scp_classic', {
    targetStackRef: 'stack-c', expectedProjectName: 'project-c', clientLabel: 'Solo',
  }), 0, 'op-classic-apply-1');
  assert.equal(classic.status, 200);
  assert.equal(classic.body.targetCount, 1);

  const session = await broker.openSession('scp_group');
  const overview = await session.call('/api/dashboard');
  assert.equal(overview.status, 200);
  assert.equal(overview.body.scope, 'group');
  assert.equal(overview.body.clientLabel, 'Acme');
  assert.deepEqual(overview.body.apps.map((app) => app.label), ['Shop', 'Blog']);
  assert.deepEqual(overview.body.apps.map((app) => app.health), ['degraded', 'healthy']);
  assert.deepEqual(overview.body.apps.map((app) => [app.available, app.running, app.total]), [[true, 1, 2], [true, 1, 1]]);
  assert.deepEqual(overview.body.summary, { total: 2, healthy: 1, degraded: 1, stopped: 0, unhealthy: 0, unavailable: 0 });
  for (const app of overview.body.apps) assert.match(app.key, TARGET_KEY_PATTERN);
  const [shop, blog] = overview.body.apps;
  assert.equal(shop.key, deriveTargetKey(SESSION_SECRET, 'group-link', 'stack-a'));
  // No stack, project, or container identifier reaches the client.
  for (const internal of ['stack-', 'project-', 'a-web', 'b-web']) {
    assert.equal(JSON.stringify(overview.body).includes(internal), false, internal);
  }

  const detail = await session.call(`/api/dashboard?app=${blog.key}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.body.scope, 'group');
  assert.deepEqual(detail.body.app, { key: blog.key, label: 'Blog' });
  assert.equal(detail.body.clientLabel, 'Acme');
  assert.equal(detail.body.snapshot.total, 1);
  assert.equal(detail.body.snapshot.health, 'healthy');
  assert.equal(typeof detail.body.metrics.cpuPercent, 'number');
  assert.equal((await session.call(`/api/dashboard?app=${shop.key}`)).body.snapshot.total, 2);

  // Unknown, malformed, foreign, and repeated selectors are refused, never remapped.
  const classicKey = deriveTargetKey(SESSION_SECRET, 'classic-link', 'stack-c');
  for (const selector of ['A'.repeat(16), 'stack-b', '', classicKey, deriveTargetKey(SESSION_SECRET, 'group-link', 'stack-c')]) {
    const refused = await session.call(`/api/dashboard?app=${encodeURIComponent(selector)}`);
    assert.equal(refused.status, 404, selector);
    assert.deepEqual(refused.body, { error: 'Application not found' });
  }
  assert.equal((await session.call(`/api/dashboard?app=${shop.key}&app=${blog.key}`)).status, 404);

  // A classic link is unchanged apart from `scope`, and accepts no selector.
  const solo = await broker.openSession('scp_classic');
  const soloDashboard = await solo.call('/api/dashboard');
  assert.equal(soloDashboard.status, 200);
  assert.equal(soloDashboard.body.scope, 'app');
  assert.equal('app' in soloDashboard.body, false);
  assert.equal('apps' in soloDashboard.body, false);
  assert.equal(soloDashboard.body.clientLabel, 'Solo');
  assert.equal((await solo.call(`/api/dashboard?app=${shop.key}`)).status, 404);
  assert.equal((await solo.call(`/api/dashboard?app=${classicKey}`)).status, 404);

  // Logs and actions on a group link require the selector and stay on that target.
  assert.equal((await broker.admin('/admin/actions', { body: { enabled: true, lifecycleEnabled: true, logsEnabled: true } })).status, 200);
  containers.find((container) => container.Id === 'b-web').Logs = 'blog log line';
  containers.find((container) => container.Id === 'a-web').Logs = 'shop log line';
  assert.deepEqual(await session.call('/api/logs'), { status: 400, body: { error: 'Choose an application' } });
  assert.deepEqual(await session.call(`/api/logs?app=${blog.key}`), { status: 200, body: { logs: 'blog log line' } });
  assert.equal((await session.call(`/api/logs?app=${'Z'.repeat(16)}`)).status, 404);

  const actionHeaders = (idempotencyKey) => ({ 'x-csrf-token': session.csrf, 'x-idempotency-key': idempotencyKey });
  assert.deepEqual(await session.call('/api/restart', { method: 'POST', headers: actionHeaders('restart-no-app-1') }), { status: 400, body: { error: 'Choose an application' } });
  assert.equal((await session.call(`/api/restart?app=${'Z'.repeat(16)}`, { method: 'POST', headers: actionHeaders('restart-bad-app-1') })).status, 404);
  assert.deepEqual(broker.docker.calls, []);

  const restarted = await session.call(`/api/restart?app=${blog.key}`, { method: 'POST', headers: actionHeaders('restart-blog-0001') });
  assert.equal(restarted.status, 200);
  assert.equal(restarted.body.app, blog.key);
  assert.deepEqual(broker.docker.calls, ['restart:b-web']);
  // The same idempotency key replays for the same application and conflicts for another.
  assert.deepEqual((await session.call(`/api/restart?app=${blog.key}`, { method: 'POST', headers: actionHeaders('restart-blog-0001') })).body, restarted.body);
  assert.equal((await session.call(`/api/restart?app=${shop.key}`, { method: 'POST', headers: actionHeaders('restart-blog-0001') })).status, 409);
  // The per-link action limit is per application on a group link.
  assert.equal((await session.call(`/api/restart?app=${blog.key}`, { method: 'POST', headers: actionHeaders('restart-blog-0002') })).status, 429);
  const suspended = await session.call(`/api/suspend?app=${shop.key}`, { method: 'POST', headers: actionHeaders('suspend-shop-0001') });
  assert.equal(suspended.status, 200);
  assert.deepEqual(broker.docker.calls, ['restart:b-web', 'stop:a-web']);
  assert.deepEqual((await session.call('/api/dashboard')).body.apps.map((app) => app.health), ['stopped', 'healthy']);
  assert.deepEqual(readDatabase(broker, (database) => database.prepare('SELECT stack_ref, action_kind FROM action_operations ORDER BY created_at').all()), [
    { stack_ref: 'stack-b', action_kind: 'restart' },
    { stack_ref: 'stack-a', action_kind: 'suspend' },
  ]);

  // The owner-only audit trail attributes group events to the application.
  const activity = (await broker.admin('/admin/links/group-link/activity', { method: 'GET' })).body.events;
  const outcome = activity.find((event) => event.event_type === 'restart_outcome');
  assert.deepEqual(JSON.parse(outcome.detail_json), { operationId: 'restart-blog-0001', succeeded: 1, failed: 0, app: blog.key, stackRef: 'stack-b' });
  assert.equal(activity.some((event) => event.event_type === 'permission' && event.outcome === 'denied' && JSON.parse(event.detail_json).reason === 'unknown_app'), true);
  assert.equal(activity.some((event) => event.event_type === 'dashboard_view' && JSON.parse(event.detail_json).scope === 'group'), true);

  // One failing target rejects the whole policy and leaves the link untouched.
  const rejected = await apply(broker, linkPolicy('group-link', 'scp_group', {
    targets: [...groupTargets(['a', 'Shop'], ['missing', 'Ghost']), { stackRef: 'stack-d', expectedProjectName: 'wrong-project', label: 'Mislabelled' }],
  }), 1, 'op-group-apply-2');
  assert.equal(rejected.status, 422);
  assert.deepEqual(rejected.body, {
    error: 'Target validation failed',
    code: 'PORTAL_SCOPE_MISMATCH',
    failedTargets: [{ index: 1, code: 'PORTAL_SCOPE_MISMATCH' }, { index: 2, code: 'PORTAL_SCOPE_MISMATCH' }],
  });
  assert.deepEqual((await session.call('/api/dashboard')).body.apps.map((app) => app.label), ['Shop', 'Blog']);
  assert.equal(readDatabase(broker, (database) => database.prepare("SELECT revision FROM links WHERE id='group-link'").get().revision), 1);
  // The same validation covers a classic policy (index 0).
  const rejectedClassic = await apply(broker, linkPolicy('ghost-link', 'scp_ghost', { targetStackRef: 'stack-missing', expectedProjectName: 'project-missing' }), 0, 'op-ghost-apply-1');
  assert.equal(rejectedClassic.status, 422);
  assert.deepEqual(rejectedClassic.body.failedTargets, [{ index: 0, code: 'PORTAL_SCOPE_MISMATCH' }]);
  assert.equal(readDatabase(broker, (database) => database.prepare("SELECT COUNT(*) AS count FROM links WHERE id='ghost-link'").get().count), 0);
  assert.equal((await apply(broker, { ...linkPolicy('bad-link', 'scp_bad'), targets: [] }, 0, 'op-bad-apply-1')).status, 400);

  // Re-applying replaces the member set; a surviving application keeps its key.
  const resynced = await apply(broker, linkPolicy('group-link', 'scp_group', {
    targetStackRef: 'stack-b', expectedProjectName: 'project-b',
    targets: groupTargets(['b', 'Blog'], ['d', 'Docs']),
  }), 1, 'op-group-apply-3');
  assert.equal(resynced.status, 200);
  assert.deepEqual([resynced.body.revision, resynced.body.targetCount], [2, 2]);
  const afterResync = await session.call('/api/dashboard');
  assert.deepEqual(afterResync.body.apps.map((app) => app.label), ['Blog', 'Docs']);
  assert.equal(afterResync.body.apps[0].key, blog.key);
  assert.equal((await session.call(`/api/dashboard?app=${shop.key}`)).status, 404);
  assert.deepEqual(readDatabase(broker, (database) => ({
    legacy: database.prepare("SELECT target_stack_ref, target_project_name FROM links WHERE id='group-link'").get(),
    targets: database.prepare("SELECT position, stack_ref FROM link_targets WHERE link_id='group-link' ORDER BY position").all(),
  })), {
    legacy: { target_stack_ref: 'stack-b', target_project_name: 'project-b' },
    targets: [{ position: 0, stack_ref: 'stack-b' }, { position: 1, stack_ref: 'stack-d' }],
  });
  const storedRevision = readDatabase(broker, (database) => JSON.parse(database.prepare("SELECT policy_json FROM link_revisions WHERE link_id='group-link' AND revision=2").get().policy_json));
  assert.equal(storedRevision.tokenHash, '[REDACTED]');
  assert.deepEqual(storedRevision.targets.map((item) => item.stackRef), ['stack-b', 'stack-d']);

  // A member without a successful sample is reported unavailable, not fatal.
  readDatabase(broker, (database) => database.prepare("DELETE FROM stack_snapshots WHERE stack_ref='stack-d'").run());
  const degraded = await session.call('/api/dashboard');
  assert.equal(degraded.status, 200);
  assert.deepEqual(degraded.body.apps.map((app) => app.available), [true, false]);
  assert.equal(degraded.body.apps[1].health, null);
  assert.equal(degraded.body.summary.unavailable, 1);
  assert.equal((await session.call(`/api/dashboard?app=${degraded.body.apps[1].key}`)).status, 503);

  // A classic link's stack stays immutable across classic re-applies.
  const repointed = await apply(broker, linkPolicy('classic-link', 'scp_classic', { targetStackRef: 'stack-b', expectedProjectName: 'project-b', clientLabel: 'Solo' }), 1, 'op-classic-apply-2');
  assert.equal(repointed.status, 200);
  assert.equal(readDatabase(broker, (database) => database.prepare("SELECT target_stack_ref FROM links WHERE id='classic-link'").get().target_stack_ref), 'stack-c');
  // Re-applying a group link without targets makes it a classic link again.
  const collapsed = await apply(broker, linkPolicy('group-link', 'scp_group', { targetStackRef: 'stack-a', expectedProjectName: 'project-a' }), 2, 'op-group-apply-4');
  assert.equal(collapsed.status, 200);
  assert.equal(collapsed.body.targetCount, 1);
  const collapsedDashboard = await session.call('/api/dashboard');
  assert.equal(collapsedDashboard.body.scope, 'app');
  assert.equal(collapsedDashboard.body.snapshot.total, 2);
  assert.equal((await session.call(`/api/dashboard?app=${blog.key}`)).status, 404);
  assert.equal(readDatabase(broker, (database) => database.prepare("SELECT target_stack_ref FROM links WHERE id='group-link'").get().target_stack_ref), 'stack-a');
  // ...and a classic link re-applied with targets becomes a group link.
  const expanded = await apply(broker, linkPolicy('group-link', 'scp_group', {
    targetStackRef: 'stack-c', expectedProjectName: 'project-c', targets: groupTargets(['c', 'Wiki'], ['b', 'Blog']),
  }), 3, 'op-group-apply-5');
  assert.equal(expanded.status, 200);
  assert.deepEqual((await session.call('/api/dashboard')).body.apps.map((app) => app.label), ['Wiki', 'Blog']);

  // Removing a revoked link removes its targets with it.
  const revoked = await broker.admin('/admin/links/group-link/revoke', { body: { operationId: 'op-group-revoke-1', expectedRevision: 4 } });
  assert.equal(revoked.status, 200);
  assert.equal((await session.call('/api/dashboard')).status, 401);
  assert.equal((await broker.admin('/admin/links/group-link', { method: 'DELETE' })).status, 200);
  assert.equal(readDatabase(broker, (database) => database.prepare("SELECT COUNT(*) AS count FROM link_targets WHERE link_id='group-link'").get().count), 0);
});

function recordingNode() {
  return {
    attributes: {},
    children: [],
    dataset: {},
    disabled: false,
    hidden: false,
    listeners: new Map(),
    textContent: '',
    value: '',
    addEventListener(type, listener) { this.listeners.set(type, listener); },
    append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; },
    setAttribute(name, value) { this.attributes[name] = value; },
    removeAttribute(name) { delete this.attributes[name]; },
  };
}

test('browser opens an application from the group overview and carries its key on every request', async () => {
  const source = await readFile(new URL('../gateway/portal.js', import.meta.url), 'utf8');
  const nodes = new Map();
  const nodeFor = (selector) => {
    if (!nodes.has(selector)) nodes.set(selector, recordingNode());
    return nodes.get(selector);
  };
  const blogKey = 'B'.repeat(16);
  const overview = {
    scope: 'group',
    clientLabel: 'Acme',
    permissions: ['view_status', 'view_metrics', 'view_logs', 'restart'],
    expiresAt: Date.now() + 60_000,
    apps: [
      { key: 'A'.repeat(16), label: 'Shop', available: true, health: 'healthy', running: 2, total: 2, cpuPercent: 1, memoryBytes: 1, memoryLimit: 2, stale: false },
      { key: blogKey, label: '<img src=x onerror=alert(1)>', available: true, health: 'degraded', running: 1, total: 2, cpuPercent: 2, memoryBytes: 1, memoryLimit: 2, stale: false },
      { key: 'C'.repeat(16), label: 'Docs', available: false, health: null, running: null, total: null, cpuPercent: null, memoryBytes: null, memoryLimit: null, stale: true },
    ],
    summary: { total: 3, healthy: 1, degraded: 1, stopped: 0, unhealthy: 0, unavailable: 1 },
  };
  const detail = {
    scope: 'group',
    app: { key: blogKey, label: 'Blog' },
    clientLabel: 'Acme',
    permissions: overview.permissions,
    snapshot: { health: 'degraded', running: 1, total: 2, uptimeSeconds: null, updatedAt: Date.now(), services: [] },
    metrics: { cpuPercent: 1, memoryBytes: 1, memoryLimit: 2, rxBytes: 3, txBytes: 4, rxBytesPerSecond: 0, txBytesPerSecond: 0, storageBytes: 5, blockReadBytes: 6, blockWriteBytes: 7 },
    history: [],
    source: { stale: false, lastSuccessfulAt: Date.now(), errorCode: null },
    backup: { status: 'owner_managed', reason: 'Owner managed' },
    httpMetrics: { reason: 'Unavailable' },
  };
  const requests = [];
  const confirmations = [];
  const response = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
  let removed = false;
  const context = {
    AbortSignal,
    URLSearchParams,
    console,
    encodeURIComponent,
    crypto: { randomUUID: () => 'group-action-id' },
    document: { querySelector: nodeFor, createElement: () => recordingNode(), title: '' },
    fetch: async (path, options = {}) => {
      requests.push({ path, options });
      if (path === '/api/session/restore') return response({ authenticated: true, csrf: 'csrf', expiresAt: Date.now() + 60_000 });
      if (path === '/api/dashboard') return response(overview);
      if (path === `/api/dashboard?app=${blogKey}`) return removed ? response({ error: 'Application not found' }, 404) : response(detail);
      if (path === `/api/restart?app=${blogKey}`) return response({ outcomes: [] });
      if (path === `/api/logs?app=${blogKey}`) return response({ logs: 'blog logs' });
      throw new Error(`Unexpected request: ${path}`);
    },
    history: { replaceState() {} },
    location: { hash: '', pathname: '/', search: '' },
    window: {
      clearInterval() {},
      confirm: (message) => { confirmations.push(message); return true; },
      setInterval: () => 1,
    },
  };
  vm.runInNewContext(source, context, { filename: 'portal.js' });
  const settle = async (predicate) => {
    for (let attempt = 0; attempt < 50 && !predicate(); attempt += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(predicate(), true);
  };
  const paths = () => requests.map(({ path }) => path);

  await settle(() => nodeFor('#apps').children.length === 3);
  assert.deepEqual(paths(), ['/api/session/restore', '/api/dashboard']);
  assert.equal(nodeFor('#overview').hidden, false);
  assert.equal(nodeFor('#detail').hidden, true);
  assert.equal(nodeFor('#client-label').textContent, 'Acme');
  assert.equal(nodeFor('#overview-summary').textContent, '1 of 3 applications healthy');
  assert.equal(nodeFor('#overview-breakdown').textContent, '1 degraded · 1 unavailable');
  const cards = nodeFor('#apps').children.map((item) => item.children[0]);
  const [head, meta] = cards[1].children;
  // Owner-supplied labels are only ever written as text.
  assert.equal(head.children[0].textContent, '<img src=x onerror=alert(1)>');
  assert.equal(head.children[1].dataset.state, 'degraded');
  assert.match(meta.textContent, /^1 of 2 components running · CPU 2\.0%/);
  assert.equal(cards[2].children[0].children[1].textContent, 'Status unavailable');
  assert.doesNotMatch(source, /\binnerHTML\b|\bouterHTML\b|insertAdjacentHTML|document\.write/);

  // Opening an application loads its detail view with the opaque key.
  cards[1].listeners.get('click')();
  await settle(() => nodeFor('#detail').hidden === false);
  assert.equal(paths().at(-1), `/api/dashboard?app=${blogKey}`);
  assert.equal(nodeFor('#overview').hidden, true);
  assert.equal(nodeFor('#back-to-apps').hidden, false);
  assert.equal(nodeFor('#client-label').textContent, 'Blog');

  await nodeFor('#restart').listeners.get('click')();
  assert.equal(confirmations.at(-1), 'Restart Blog now? Clients may see a brief interruption.');
  const action = requests.find(({ path }) => path.startsWith('/api/restart'));
  assert.equal(action.path, `/api/restart?app=${blogKey}`);
  assert.equal(action.options.headers['x-csrf-token'], 'csrf');
  assert.equal(nodeFor('#message').textContent, 'Blog restarted successfully.');
  await nodeFor('#show-logs').listeners.get('click')();
  assert.equal(paths().includes(`/api/logs?app=${blogKey}`), true);
  assert.equal(nodeFor('#logs').textContent, 'blog logs');

  // Going back clears the selection, and with it the previous application's logs.
  nodeFor('#back-to-apps').listeners.get('click')();
  await settle(() => nodeFor('#overview').hidden === false);
  assert.equal(paths().at(-1), '/api/dashboard');
  assert.equal(nodeFor('#logs').textContent, 'Logs are loaded only when requested.');

  // If the owner removes the open application, the portal returns to the overview.
  removed = true;
  nodeFor('#apps').children[1].children[0].listeners.get('click')();
  await settle(() => paths().at(-1) === '/api/dashboard' && paths().at(-2) === `/api/dashboard?app=${blogKey}`);
  await settle(() => nodeFor('#overview').hidden === false);
  assert.equal(nodeFor('#detail').hidden, true);
});
