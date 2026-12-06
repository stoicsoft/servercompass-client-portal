import assert from 'node:assert/strict';
import test from 'node:test';
import { openBrokerDatabase } from '../broker/schema.js';
import { GATEWAY_TOKEN, linkPolicy, pause, stackContainer, startBroker } from './support.js';

const groupTargets = (...suffixes) => suffixes.map(([suffix, label]) => ({
  stackRef: `stack-${suffix}`,
  expectedProjectName: `project-${suffix}`,
  label,
}));
const apply = (broker, policy, expectedRevision, operationId) =>
  broker.admin('/admin/links/apply', { body: { policy, expectedRevision, operationId } });
const linkRow = (broker, id) => {
  const database = openBrokerDatabase(broker.databasePath);
  try {
    return database.prepare('SELECT revision, revoked_at, token_version FROM links WHERE id=?').get(id);
  } finally {
    database.close();
  }
};
const exchange = (broker, capability) => fetch(`${broker.baseUrl}/api/session/exchange`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-portal-gateway-token': GATEWAY_TOKEN, 'x-portal-origin-valid': '1', 'x-forwarded-for': '203.0.113.9' },
  body: JSON.stringify({ capability }),
});

test('a revoke that lands while an apply is still validating wins', { timeout: 30_000 }, async (t) => {
  const broker = await startBroker(t, [
    stackContainer('a-web', 'stack-a', 'project-a'),
    stackContainer('b-web', 'stack-b', 'project-b'),
  ]);
  const policy = linkPolicy('group-link', 'scp_race', { targets: groupTargets(['a', 'Shop'], ['b', 'Blog']) });
  assert.equal((await apply(broker, policy, 0, 'op-race-apply-1')).body.revision, 1);

  // Target validation talks to Docker and takes real time; a revoke arrives meanwhile.
  broker.docker.setDelay(400);
  const slowApply = apply(broker, { ...policy, clientLabel: 'Renamed' }, 1, 'op-race-apply-2');
  await pause(150);
  const revoked = await broker.admin('/admin/links/group-link/revoke', { body: { operationId: 'op-race-revoke-1', expectedRevision: 1 } });
  assert.equal(revoked.status, 200);
  assert.equal(revoked.body.revision, 2);

  const stale = await slowApply;
  broker.docker.setDelay(0);
  assert.equal(stale.status, 409);
  assert.deepEqual(stale.body, { error: 'Revision conflict', revision: 2 });
  const row = linkRow(broker, 'group-link');
  assert.equal(row.revision, 2);
  assert.notEqual(row.revoked_at, null);
  assert.equal(row.token_version, 2);
  assert.equal((await exchange(broker, 'scp_race')).status, 401);

  // The owner can still deliberately reactivate with the current revision.
  const reactivated = await apply(broker, { ...policy, tokenVersion: 3 }, 2, 'op-race-apply-3');
  assert.equal(reactivated.status, 200);
  assert.equal(reactivated.body.revision, 3);
  assert.equal((await exchange(broker, 'scp_race')).status, 200);
});

test('two applies racing on one revision resolve to one success and one conflict', { timeout: 30_000 }, async (t) => {
  const broker = await startBroker(t, [stackContainer('a-web', 'stack-a', 'project-a')]);
  const policy = linkPolicy('classic-link', 'scp_twice');
  assert.equal((await apply(broker, policy, 0, 'op-twice-apply-1')).status, 200);

  broker.docker.setDelay(200);
  const results = await Promise.all([
    apply(broker, { ...policy, clientLabel: 'First' }, 1, 'op-twice-apply-2'),
    apply(broker, { ...policy, clientLabel: 'Second' }, 1, 'op-twice-apply-3'),
  ]);
  broker.docker.setDelay(0);
  assert.deepEqual(results.map((result) => result.status).sort(), [200, 409]);
  assert.equal(linkRow(broker, 'classic-link').revision, 2);

  // The same operation sent twice concurrently is one operation, not a conflict.
  broker.docker.setDelay(200);
  const replays = await Promise.all([
    apply(broker, { ...policy, clientLabel: 'Third' }, 2, 'op-twice-apply-4'),
    apply(broker, { ...policy, clientLabel: 'Third' }, 2, 'op-twice-apply-4'),
  ]);
  broker.docker.setDelay(0);
  assert.deepEqual(replays.map((result) => result.status), [200, 200]);
  assert.deepEqual(replays[0].body, replays[1].body);
  assert.equal(linkRow(broker, 'classic-link').revision, 3);
});

test('a rejected policy leaves the applications of other links untouched', { timeout: 30_000 }, async (t) => {
  const broker = await startBroker(t, [
    stackContainer('a-web', 'stack-a', 'project-a'),
    stackContainer('b-web', 'stack-b', 'project-b'),
  ]);
  assert.equal((await apply(broker, linkPolicy('live-link', 'scp_live', { targets: groupTargets(['a', 'Shop'], ['b', 'Blog']) }), 0, 'op-clean-apply-1')).status, 200);

  // Another policy names the same stack with the wrong Compose project, and a stack with no containers.
  const rejected = await apply(broker, linkPolicy('other-link', 'scp_other', {
    targetStackRef: 'stack-a',
    expectedProjectName: 'project-wrong',
    targets: [
      { stackRef: 'stack-a', expectedProjectName: 'project-wrong', label: 'Shop' },
      { stackRef: 'stack-b', expectedProjectName: 'project-b', label: 'Blog' },
      { stackRef: 'stack-missing', expectedProjectName: 'project-missing', label: 'Ghost' },
    ],
  }), 0, 'op-clean-apply-2');
  assert.equal(rejected.status, 422);
  assert.deepEqual(rejected.body.failedTargets, [
    { index: 0, code: 'PORTAL_SCOPE_MISMATCH' },
    { index: 2, code: 'PORTAL_SCOPE_MISMATCH' },
  ]);

  const session = await broker.openSession('scp_live');
  const overview = await session.call('/api/dashboard');
  assert.deepEqual(overview.body.apps.map((app) => [app.label, app.available, app.stale, app.errorCode]), [
    ['Shop', true, false, null],
    ['Blog', true, false, null],
  ]);
  assert.deepEqual(overview.body.summary, { total: 2, healthy: 2, degraded: 0, stopped: 0, unhealthy: 0, unavailable: 0 });
  const database = openBrokerDatabase(broker.databasePath);
  try {
    assert.equal(database.prepare("SELECT COUNT(*) AS count FROM stack_snapshots WHERE stack_ref='stack-missing'").get().count, 0);
    assert.equal(database.prepare("SELECT COUNT(*) AS count FROM links WHERE id='other-link'").get().count, 0);
  } finally {
    database.close();
  }
});

test('an owner preview reports only what a preview may do', { timeout: 30_000 }, async (t) => {
  const broker = await startBroker(t, [stackContainer('a-web', 'stack-a', 'project-a')]);
  assert.equal((await apply(broker, linkPolicy('group-link', 'scp_preview', { targets: groupTargets(['a', 'Shop']) }), 0, 'op-preview-apply-1')).status, 200);
  const grant = await broker.admin('/admin/links/group-link/preview');
  assert.equal(grant.status, 200);

  const headers = { 'content-type': 'application/json', 'x-portal-gateway-token': GATEWAY_TOKEN, 'x-portal-origin-valid': '1', 'x-forwarded-for': '203.0.113.9' };
  const preview = await fetch(`${broker.baseUrl}/api/session/preview`, { method: 'POST', headers, body: JSON.stringify({ grant: grant.body.grant }) });
  assert.equal(preview.status, 200);
  const cookie = (preview.headers.getSetCookie?.()[0] ?? preview.headers.get('set-cookie')).split(';')[0];
  const overview = await (await fetch(`${broker.baseUrl}/api/dashboard`, { headers: { ...headers, cookie } })).json();
  assert.deepEqual(overview.permissions, ['view_status', 'view_metrics']);
  const detail = await (await fetch(`${broker.baseUrl}/api/dashboard?app=${overview.apps[0].key}`, { headers: { ...headers, cookie } })).json();
  assert.deepEqual(detail.permissions, ['view_status', 'view_metrics']);

  // A real client session still sees the link's full grant.
  const session = await broker.openSession('scp_preview');
  assert.equal((await session.call('/api/dashboard')).body.permissions.length, 6);
});
