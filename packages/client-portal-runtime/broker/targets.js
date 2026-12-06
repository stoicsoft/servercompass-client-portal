import { createHmac } from 'node:crypto';

// The only application selector the public API accepts. It is opaque, scoped
// to one link, and never reveals a stack, project, service, or container id.
export const TARGET_KEY_PATTERN = /^[A-Za-z0-9_-]{16}$/;

// Stable across re-applies of the same link/stack pair so a client's open
// detail view survives a membership change that keeps that application.
export function deriveTargetKey(sessionSecret, linkId, stackRef) {
  return createHmac('sha256', sessionSecret).update(`${linkId}:${stackRef}`).digest('base64url').slice(0, 16);
}

/**
 * Resolves which application a public request addresses, strictly within the
 * session's own link. `targets` are that link's rows in position order (empty
 * for a classic single-app link); `appParams` are every `app` query value.
 *
 * Returns one of:
 *   { kind: 'single', target }  classic link, no selector
 *   { kind: 'list', targets }   group link, no selector (overview)
 *   { kind: 'target', target }  group link, valid selector
 *   { kind: 'missing' }         group link, selector required but absent
 *   { kind: 'unknown' }         malformed, foreign, repeated, or classic+selector
 * It never falls back to another target.
 */
export function resolveLinkTarget(link, targets, appParams, { required = false } = {}) {
  const group = targets.length > 0;
  if (appParams.length === 0) {
    if (!group) {
      return {
        kind: 'single',
        target: { group: false, key: null, label: null, stackRef: link.target_stack_ref, projectName: link.target_project_name },
      };
    }
    return required ? { kind: 'missing' } : { kind: 'list', targets };
  }
  if (!group || appParams.length !== 1 || !TARGET_KEY_PATTERN.test(appParams[0])) return { kind: 'unknown' };
  const match = targets.find((target) => target.key === appParams[0]);
  if (!match) return { kind: 'unknown' };
  return { kind: 'target', target: { group: true, key: match.key, label: match.label, stackRef: match.stackRef, projectName: match.projectName } };
}

function parseCached(value) {
  if (!value) return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

// One overview row. A target without a successful cached sample is reported as
// unavailable instead of failing the whole group response. So is a target whose
// latest sample failed (its containers were removed, or its labels no longer
// match): its last good health is history, and must not keep counting the
// application as healthy.
export function groupAppEntry(target, cached, now = Date.now()) {
  const snapshot = parseCached(cached?.snapshot_json);
  const metrics = parseCached(cached?.metrics_json);
  if (!snapshot || !metrics || !cached?.last_success_at || cached.last_error_code) {
    return {
      key: target.key,
      label: target.label,
      available: false,
      health: null,
      running: null,
      total: null,
      uptimeSeconds: null,
      cpuPercent: null,
      memoryBytes: null,
      memoryLimit: null,
      stale: true,
      lastSuccessfulAt: cached?.last_success_at ?? null,
      errorCode: cached?.last_error_code ?? 'PORTAL_METRICS_UNAVAILABLE',
    };
  }
  return {
    key: target.key,
    label: target.label,
    available: true,
    health: snapshot.health,
    running: snapshot.running,
    total: snapshot.total,
    uptimeSeconds: snapshot.uptimeSeconds ?? null,
    cpuPercent: metrics.cpuPercent,
    memoryBytes: metrics.memoryBytes,
    memoryLimit: metrics.memoryLimit,
    stale: cached.last_success_at < now - 150_000,
    lastSuccessfulAt: cached.last_success_at,
    errorCode: null,
  };
}

export function summarizeGroupApps(apps) {
  const summary = { total: apps.length, healthy: 0, degraded: 0, stopped: 0, unhealthy: 0, unavailable: 0 };
  for (const app of apps) {
    if (!app.available) summary.unavailable += 1;
    else if (Object.hasOwn(summary, app.health) && app.health !== 'total' && app.health !== 'unavailable') summary[app.health] += 1;
    else summary.unavailable += 1;
  }
  return summary;
}
