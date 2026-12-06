import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { MAX_LINK_TARGETS, PROTOCOL_VERSION, RUNTIME_FEATURES, validateLinkPolicy } from '../../client-portal-protocol/index.js';
import { openBrokerDatabase } from '../broker/schema.js';
import { TARGET_KEY_PATTERN, deriveTargetKey, groupAppEntry, resolveLinkTarget, summarizeGroupApps } from '../broker/targets.js';

const basePolicy = () => ({
  id: 'link', installationId: 'install', targetStackRef: 'stack-a', expectedProjectName: 'project-a',
  clientLabel: 'Client', tokenHash: 'a'.repeat(64), tokenVersion: 1, expiresAt: Date.now() + 60_000,
  permissions: ['view_status', 'view_metrics'],
});
const target = (suffix, label = `App ${suffix}`) => ({ stackRef: `stack-${suffix}`, expectedProjectName: `project-${suffix}`, label });

test('group policies are an additive feature of protocol 3', () => {
  assert.equal(PROTOCOL_VERSION, 3);
  assert.deepEqual([...RUNTIME_FEATURES], ['multi_target']);
  assert.equal(MAX_LINK_TARGETS, 50);
  // A policy without targets is a classic single-application link.
  assert.equal(validateLinkPolicy(basePolicy()).targets, null);
  assert.equal(validateLinkPolicy({ ...basePolicy(), targets: null }).targets, null);
});

test('policy targets are normalized, bounded, unique, and anchored to the legacy target', () => {
  const policy = validateLinkPolicy({ ...basePolicy(), targets: [target('a', '  Shop  '), target('b')] });
  assert.deepEqual(policy.targets, [
    { stackRef: 'stack-a', expectedProjectName: 'project-a', label: 'Shop' },
    { stackRef: 'stack-b', expectedProjectName: 'project-b', label: 'App b' },
  ]);
  // A one-application group is still a group link.
  assert.equal(validateLinkPolicy({ ...basePolicy(), targets: [target('a')] }).targets.length, 1);

  const many = (count) => Array.from({ length: count }, (_, index) => target(index === 0 ? 'a' : `n${index}`));
  assert.equal(validateLinkPolicy({ ...basePolicy(), targets: many(MAX_LINK_TARGETS) }).targets.length, MAX_LINK_TARGETS);
  assert.throws(() => validateLinkPolicy({ ...basePolicy(), targets: many(MAX_LINK_TARGETS + 1) }), /Invalid targets/);
  assert.throws(() => validateLinkPolicy({ ...basePolicy(), targets: [] }), /Invalid targets/);
  assert.throws(() => validateLinkPolicy({ ...basePolicy(), targets: 'stack-a' }), /Invalid targets/);
  assert.throws(() => validateLinkPolicy({ ...basePolicy(), targets: [target('a'), target('a', 'Again')] }), /Duplicate/);
  // targets[0] must repeat targetStackRef / expectedProjectName.
  assert.throws(() => validateLinkPolicy({ ...basePolicy(), targets: [target('b'), target('a')] }), /first target/);
  assert.throws(() => validateLinkPolicy({ ...basePolicy(), targets: [{ ...target('a'), expectedProjectName: 'other' }] }), /first target/);
  // Labels are owner-supplied display text: required, bounded, single-line.
  for (const label of ['', '   ', 'x'.repeat(81), 'two\nlines', 'tab\there', 42, undefined]) {
    assert.throws(() => validateLinkPolicy({ ...basePolicy(), targets: [{ ...target('a'), label }] }), /label/);
  }
  assert.throws(() => validateLinkPolicy({ ...basePolicy(), targets: [{ ...target('a'), containerId: 'abc' }] }), /Unknown target field/);
  assert.throws(() => validateLinkPolicy({ ...basePolicy(), targets: [target('a'), { ...target('b'), stackRef: 'bad\nref' }] }), /stackRef/);
  assert.throws(() => validateLinkPolicy({ ...basePolicy(), targets: [target('a'), { ...target('b'), expectedProjectName: '' }] }), /expectedProjectName/);
  assert.throws(() => validateLinkPolicy({ ...basePolicy(), targets: [target('a'), null] }), /Invalid target/);
});

test('target keys are opaque, per-link, and stable for a link and stack pair', () => {
  const secret = 'session-secret-cccccccccccccccccccccccccccccccc';
  const key = deriveTargetKey(secret, 'link-1', 'stack-a');
  assert.match(key, TARGET_KEY_PATTERN);
  assert.equal(deriveTargetKey(secret, 'link-1', 'stack-a'), key);
  assert.notEqual(deriveTargetKey(secret, 'link-2', 'stack-a'), key);
  assert.notEqual(deriveTargetKey(secret, 'link-1', 'stack-b'), key);
  assert.notEqual(deriveTargetKey(`${secret}x`, 'link-1', 'stack-a'), key);
  assert.equal(key.includes('stack'), false);
});

test('target resolution never leaves the link and never falls back to another application', () => {
  const link = { target_stack_ref: 'stack-a', target_project_name: 'project-a' };
  const targets = [
    { key: 'AAAAAAAAAAAAAAAA', label: 'Shop', stackRef: 'stack-a', projectName: 'project-a' },
    { key: 'BBBBBBBBBBBBBBBB', label: 'Blog', stackRef: 'stack-b', projectName: 'project-b' },
  ];
  // Classic link: no selector resolves to the stored target; any selector is refused.
  assert.deepEqual(resolveLinkTarget(link, [], []), {
    kind: 'single',
    target: { group: false, key: null, label: null, stackRef: 'stack-a', projectName: 'project-a' },
  });
  assert.equal(resolveLinkTarget(link, [], [], { required: true }).kind, 'single');
  assert.equal(resolveLinkTarget(link, [], ['AAAAAAAAAAAAAAAA']).kind, 'unknown');
  // Group link: overview without a selector, unless the operation needs one.
  assert.equal(resolveLinkTarget(link, targets, []).kind, 'list');
  assert.equal(resolveLinkTarget(link, targets, [], { required: true }).kind, 'missing');
  assert.deepEqual(resolveLinkTarget(link, targets, ['BBBBBBBBBBBBBBBB'], { required: true }), {
    kind: 'target',
    target: { group: true, key: 'BBBBBBBBBBBBBBBB', label: 'Blog', stackRef: 'stack-b', projectName: 'project-b' },
  });
  for (const selector of ['', 'stack-b', 'CCCCCCCCCCCCCCCC', 'BBBBBBBBBBBBBBBBB', '../BBBBBBBBBBBBBB', '0']) {
    assert.equal(resolveLinkTarget(link, targets, [selector]).kind, 'unknown', selector);
  }
  // A repeated selector is ambiguous and refused even when one value is valid.
  assert.equal(resolveLinkTarget(link, targets, ['AAAAAAAAAAAAAAAA', 'BBBBBBBBBBBBBBBB']).kind, 'unknown');
});

test('group overview rows degrade per application and summarize by health', () => {
  const now = Date.now();
  const cached = (health, overrides = {}) => ({
    snapshot_json: JSON.stringify({ health, running: health === 'stopped' ? 0 : 2, total: 2, uptimeSeconds: 90 }),
    metrics_json: JSON.stringify({ cpuPercent: 1.5, memoryBytes: 100, memoryLimit: 400 }),
    last_success_at: now,
    last_error_code: null,
    ...overrides,
  });
  const row = (key) => ({ key, label: key, stackRef: `stack-${key}`, projectName: `project-${key}` });
  const apps = [
    groupAppEntry(row('healthy'), cached('healthy'), now),
    groupAppEntry(row('degraded'), cached('degraded'), now),
    groupAppEntry(row('stopped'), cached('stopped'), now),
    groupAppEntry(row('unhealthy'), cached('unhealthy'), now),
    groupAppEntry(row('old'), cached('healthy', { last_success_at: now - 200_000 }), now),
    groupAppEntry(row('never'), { snapshot_json: null, metrics_json: null, last_success_at: null, last_error_code: 'PORTAL_SCOPE_MISMATCH' }, now),
    groupAppEntry(row('uncached'), undefined, now),
    // Sampled fine once, but the latest sample failed (containers removed).
    groupAppEntry(row('gone'), cached('healthy', { last_success_at: now - 30_000, last_error_code: 'PORTAL_SCOPE_MISMATCH' }), now),
  ];
  assert.deepEqual(apps[0], {
    key: 'healthy', label: 'healthy', available: true, health: 'healthy', running: 2, total: 2, uptimeSeconds: 90,
    cpuPercent: 1.5, memoryBytes: 100, memoryLimit: 400, stale: false, lastSuccessfulAt: now, errorCode: null,
  });
  assert.equal(apps[4].stale, true);
  assert.deepEqual(apps[5], {
    key: 'never', label: 'never', available: false, health: null, running: null, total: null, uptimeSeconds: null,
    cpuPercent: null, memoryBytes: null, memoryLimit: null, stale: true, lastSuccessfulAt: null, errorCode: 'PORTAL_SCOPE_MISMATCH',
  });
  assert.equal(apps[6].available, false);
  // Its last good health is history: it must not keep counting as healthy.
  assert.deepEqual(apps[7], {
    key: 'gone', label: 'gone', available: false, health: null, running: null, total: null, uptimeSeconds: null,
    cpuPercent: null, memoryBytes: null, memoryLimit: null, stale: true, lastSuccessfulAt: now - 30_000, errorCode: 'PORTAL_SCOPE_MISMATCH',
  });
  assert.equal(apps[6].errorCode, 'PORTAL_METRICS_UNAVAILABLE');
  // Rows never carry a stack or project identifier.
  assert.equal(JSON.stringify(apps).includes('stack-'), false);
  assert.equal(JSON.stringify(apps).includes('project-'), false);
  assert.deepEqual(summarizeGroupApps(apps), { total: 8, healthy: 2, degraded: 1, stopped: 1, unhealthy: 1, unavailable: 3 });
  assert.deepEqual(summarizeGroupApps([]), { total: 0, healthy: 0, degraded: 0, stopped: 0, unhealthy: 0, unavailable: 0 });
});

test('upgrading a schema 3 database keeps the owner-enabled capabilities', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'servercompass-portal-schema-'));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const databasePath = join(directory, 'portal.db');
  const gated = (db) => db.prepare("SELECT key, value FROM runtime_metadata WHERE key IN ('actions_enabled','lifecycle_enabled','logs_enabled') ORDER BY key").all().map((row) => row.value);
  const reopenFrom = (schemaVersion) => {
    const before = openBrokerDatabase(databasePath);
    before.prepare("UPDATE runtime_metadata SET value='true' WHERE key IN ('actions_enabled','lifecycle_enabled','logs_enabled')").run();
    before.prepare("UPDATE runtime_metadata SET value=? WHERE key='schema_version'").run(String(schemaVersion));
    before.exec('DROP TABLE link_targets');
    before.close();
    const after = openBrokerDatabase(databasePath);
    const result = {
      values: gated(after),
      version: after.prepare("SELECT value FROM runtime_metadata WHERE key='schema_version'").get().value,
      hasTargets: Boolean(after.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='link_targets'").get()),
    };
    after.close();
    return result;
  };
  // 3 -> 4 is additive: nothing the owner enabled is switched off.
  assert.deepEqual(reopenFrom(3), { values: ['true', 'true', 'true'], version: '4', hasTargets: true });
  // The pre-existing fail-safe for upgrades from before schema 3 is unchanged.
  assert.deepEqual(reopenFrom(2), { values: ['false', 'false', 'false'], version: '4', hasTargets: true });
});

test('schema 4 adds link targets that cascade with their link', () => {
  const db = openBrokerDatabase(':memory:');
  assert.equal(db.prepare("SELECT value FROM runtime_metadata WHERE key='schema_version'").get().value, '4');
  const insertLink = (id) => db.prepare(`INSERT INTO links (id, installation_id, target_stack_ref, target_project_name, client_label, token_hash, token_version, passcode_hash, permissions, expires_at, revoked_at, revision, created_at, updated_at)
    VALUES (?, 'install', 'stack-a', 'project-a', 'Client', ?, 1, NULL, '[]', ?, NULL, 1, 1, 1)`).run(id, id.padEnd(64, '0'), Date.now() + 60_000);
  const insertTarget = db.prepare('INSERT INTO link_targets (link_id,position,target_key,stack_ref,project_name,label) VALUES (?,?,?,?,?,?)');
  insertLink('one');
  insertLink('two');
  insertTarget.run('one', 0, 'k'.repeat(16), 'stack-a', 'project-a', 'Shop');
  insertTarget.run('one', 1, 'j'.repeat(16), 'stack-b', 'project-b', 'Blog');
  // The same stack may appear in another link, but not twice in one link.
  insertTarget.run('two', 0, 'k'.repeat(16), 'stack-a', 'project-a', 'Shop');
  assert.throws(() => insertTarget.run('one', 2, 'i'.repeat(16), 'stack-a', 'project-a', 'Duplicate'), /UNIQUE/);
  assert.throws(() => insertTarget.run('one', 2, 'k'.repeat(16), 'stack-c', 'project-c', 'Key clash'), /UNIQUE/);
  assert.throws(() => insertTarget.run('missing', 0, 'k'.repeat(16), 'stack-a', 'project-a', 'Orphan'), /FOREIGN KEY/);
  db.prepare('DELETE FROM links WHERE id=?').run('one');
  assert.deepEqual(db.prepare('SELECT link_id FROM link_targets').all(), [{ link_id: 'two' }]);
  db.close();
});
