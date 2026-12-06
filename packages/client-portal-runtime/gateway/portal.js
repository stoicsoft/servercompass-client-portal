const state = {
  csrf: '',
  permissions: [],
  timer: null,
  capability: '',
  previewGrant: '',
  refreshing: false,
  sessionExpiresAt: null,
  // Selected application on a group link ({ key, label }); null on the group
  // overview and on classic single-application links. Kept in memory only —
  // the URL fragment is reserved for the capability and is cleared on load.
  app: null,
};
const $ = (selector) => document.querySelector(selector);

class PortalRequestError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

const formatBytes = (bytes) => {
  if (!Number.isFinite(bytes)) return 'Unavailable';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) { value /= 1024; index += 1; }
  return `${value.toFixed(index ? 1 : 0)} ${units[index]}`;
};
const formatDuration = (seconds) => {
  if (!Number.isFinite(seconds)) return 'Not running';
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days) return `${days}d ${hours}h`;
  if (hours) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
};
const formatRate = (bytesPerSecond) => Number.isFinite(bytesPerSecond)
  ? `${formatBytes(bytesPerSecond)}/s`
  : 'Calculating…';
const setMessage = (message, kind = 'status') => {
  for (const node of [$('#message'), $('#overview-message')]) {
    node.textContent = message;
    node.dataset.kind = kind;
  }
};
const LOGS_PLACEHOLDER = 'Logs are loaded only when requested.';
const selectedKey = () => (state.app ? state.app.key : null);
// The opaque per-link application key is the only selector the API accepts.
const appQuery = () => (state.app ? `?app=${encodeURIComponent(state.app.key)}` : '');
const sessionExpiryText = (fallback) => {
  const sessionExpiry = Number(state.sessionExpiresAt ?? fallback);
  return Number.isFinite(sessionExpiry)
    ? `Access remembered until ${new Date(sessionExpiry).toLocaleDateString()}`
    : '';
};
const setAuthMessage = (message) => { $('#auth-message').textContent = message; };

function showAuth(message, showPasscode = false) {
  $('#loading').hidden = true;
  $('#dashboard').hidden = true;
  $('#auth').hidden = false;
  $('#passcode-wrap').hidden = !showPasscode;
  setAuthMessage(message);
}

async function request(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    credentials: 'same-origin',
    signal: options.signal ?? AbortSignal.timeout(15_000),
    headers: { 'content-type': 'application/json', ...(options.headers ?? {}) },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new PortalRequestError(body.error || 'Request failed', response.status);
  return body;
}

function renderBranding(data) {
  const branding = data.branding && typeof data.branding === 'object' ? data.branding : {};
  const brandName = typeof branding.name === 'string' && branding.name.trim()
    ? branding.name.trim()
    : data.clientLabel;
  const primaryColor = typeof branding.primaryColor === 'string' && /^#[0-9A-Fa-f]{6}$/.test(branding.primaryColor)
    ? branding.primaryColor
    : '#2563EB';
  document.documentElement?.style?.setProperty?.('--accent', primaryColor);
  $('#brand-name').textContent = brandName.toUpperCase();
  $('#footer-brand').textContent = `${brandName} client portal`;
  document.title = `${data.clientLabel} · ${brandName}`;

  const logo = $('#brand-logo');
  const logoDataUrl = typeof branding.logoDataUrl === 'string' ? branding.logoDataUrl : '';
  if (/^data:image\/(?:png|jpeg|webp);base64,/.test(logoDataUrl)) {
    logo.src = logoDataUrl;
    logo.alt = `${brandName} logo`;
    logo.hidden = false;
    $('#brand-fallback').hidden = true;
  } else {
    logo.removeAttribute('src');
    logo.alt = '';
    logo.hidden = true;
    $('#brand-fallback').hidden = false;
  }
}

function openApp(app) {
  state.app = { key: app.key, label: app.label };
  $('#logs').textContent = LOGS_PLACEHOLDER;
  refresh();
}

function appCard(app) {
  const item = document.createElement('li');
  const card = document.createElement('button');
  card.type = 'button';
  card.className = 'app-card';
  const head = document.createElement('span');
  head.className = 'app-card-head';
  const name = document.createElement('span');
  name.className = 'app-card-name';
  name.textContent = app.label;
  const health = document.createElement('span');
  health.className = 'pill';
  health.textContent = app.available ? String(app.health) : 'Status unavailable';
  health.dataset.state = app.available ? String(app.health) : 'unavailable';
  head.append(name, health);
  const meta = document.createElement('span');
  meta.className = 'app-card-meta';
  meta.textContent = app.available
    ? `${app.running} of ${app.total} components running · CPU ${Number(app.cpuPercent).toFixed(1)}% · Memory ${formatBytes(app.memoryBytes)} / ${formatBytes(app.memoryLimit)}${app.stale ? ' · stale' : ''}`
    : 'Status unavailable. Contact the application owner if this continues.';
  card.append(head, meta);
  card.setAttribute('aria-label', `${app.label}: ${health.textContent}. Open details`);
  card.addEventListener('click', () => openApp(app));
  item.append(card);
  return item;
}

function renderOverview(data) {
  $('#loading').hidden = true;
  $('#auth').hidden = true;
  $('#dashboard').hidden = false;
  $('#detail').hidden = true;
  $('#overview').hidden = false;
  renderBranding(data);
  $('#client-label').textContent = data.clientLabel;
  const apps = Array.isArray(data.apps) ? data.apps : [];
  const summary = data.summary && typeof data.summary === 'object' ? data.summary : {};
  const total = Number.isFinite(summary.total) ? summary.total : apps.length;
  const healthy = Number.isFinite(summary.healthy) ? summary.healthy : apps.filter((app) => app.available && app.health === 'healthy').length;
  $('#overview-summary').textContent = `${healthy} of ${total} application${total === 1 ? '' : 's'} healthy`;
  const breakdown = ['degraded', 'unhealthy', 'stopped', 'unavailable']
    .filter((key) => Number(summary[key]) > 0)
    .map((key) => `${summary[key]} ${key}`);
  $('#overview-breakdown').textContent = breakdown.length ? breakdown.join(' · ') : 'Select an application to see its details.';
  $('#apps').replaceChildren(...apps.map(appCard));
  $('#overview-updated').textContent = `Updated ${new Date().toLocaleTimeString()}`;
  $('#overview-expiry').textContent = sessionExpiryText(data.expiresAt);
  state.permissions = data.permissions;
  const anyStale = apps.some((app) => app.stale);
  setMessage(
    anyStale ? 'Some statuses are stale or unavailable — the last successful samples are shown' : 'Live status',
    anyStale ? 'warning' : 'success'
  );
}

function render(data) {
  $('#loading').hidden = true;
  $('#auth').hidden = true;
  $('#dashboard').hidden = false;
  $('#overview').hidden = true;
  $('#detail').hidden = false;
  renderBranding(data);
  // On a group link the detail view is titled with the selected application;
  // a classic link keeps the owner's client label.
  const groupApp = data.scope === 'group' && data.app && typeof data.app.label === 'string' ? data.app : null;
  if (groupApp && state.app && state.app.key === groupApp.key) state.app = { key: groupApp.key, label: groupApp.label };
  $('#back-to-apps').hidden = !groupApp;
  $('#client-label').textContent = groupApp ? groupApp.label : data.clientLabel;
  if (groupApp) document.title = `${groupApp.label} · ${data.clientLabel}`;
  // When the latest sample failed (for example the application was removed),
  // its last good health is history and must not be presented as current.
  const sampleFailed = Boolean(data.source?.errorCode);
  const health = sampleFailed ? 'unavailable' : data.snapshot.health;
  $('#health').textContent = health;
  $('#health').dataset.state = health;
  $('#health-indicator').dataset.state = health;
  $('#containers').textContent = `${data.snapshot.running} of ${data.snapshot.total} components running`;
  $('#uptime').textContent = formatDuration(data.snapshot.uptimeSeconds);
  $('#cpu').textContent = `${data.metrics.cpuPercent.toFixed(1)}%`;
  $('#memory').textContent = `${formatBytes(data.metrics.memoryBytes)} / ${formatBytes(data.metrics.memoryLimit)}`;
  $('#network-rate').textContent = `↓ ${formatRate(data.metrics.rxBytesPerSecond)}  ↑ ${formatRate(data.metrics.txBytesPerSecond)}`;
  $('#network-total').textContent = `Total received ${formatBytes(data.metrics.rxBytes)} · sent ${formatBytes(data.metrics.txBytes)}`;
  $('#storage').textContent = formatBytes(data.metrics.storageBytes);
  $('#storage-io').textContent = `Block read ${formatBytes(data.metrics.blockReadBytes)} · write ${formatBytes(data.metrics.blockWriteBytes)}. Named-volume capacity is not included.`;
  $('#backup-status').textContent = data.backup?.status === 'owner_managed' ? 'Owner-managed' : 'Unavailable';
  $('#backup-reason').textContent = data.backup?.reason || 'Backup status is controlled by the application owner.';
  const lastSuccessfulAt = data.source?.lastSuccessfulAt ?? data.snapshot.updatedAt;
  $('#updated').textContent = `Updated ${new Date(lastSuccessfulAt).toLocaleTimeString()}`;
  $('#session-expiry').textContent = sessionExpiryText(data.expiresAt);
  $('#services').replaceChildren(...data.snapshot.services.map((service) => {
    const row = document.createElement('li');
    const name = document.createElement('span');
    const status = document.createElement('span');
    name.textContent = service.name;
    status.textContent = service.state;
    status.className = 'pill';
    status.dataset.state = service.state;
    row.append(name, status);
    return row;
  }));
  $('#http-metrics-reason').textContent = data.httpMetrics?.reason
    || 'HTTP request metrics are unavailable. Resource metrics continue to update.';

  const history = Array.isArray(data.history) ? data.history : [];
  const chartPoints = (selector) => history.map((point, index) => {
    const x = history.length <= 1 ? 0 : (index / (history.length - 1)) * 600;
    const value = selector(point);
    return `${x.toFixed(1)},${(180 - Math.max(0, Math.min(100, value)) * 1.8).toFixed(1)}`;
  }).join(' ');
  $('#cpu-line').setAttribute('points', chartPoints((point) => point.cpuPercent));
  $('#memory-line').setAttribute('points', chartPoints((point) => point.memoryLimit > 0 ? point.memoryBytes / point.memoryLimit * 100 : 0));
  $('#history-rows').replaceChildren(...history.slice(-10).reverse().map((point) => {
    const row = document.createElement('tr');
    const network = Number.isFinite(point.rxBytesPerSecond) && Number.isFinite(point.txBytesPerSecond)
      ? `↓ ${formatRate(point.rxBytesPerSecond)} ↑ ${formatRate(point.txBytesPerSecond)}`
      : '—';
    const values = [
      new Date(point.at).toLocaleTimeString(),
      `${point.cpuPercent.toFixed(1)}%`,
      point.memoryLimit > 0 ? `${(point.memoryBytes / point.memoryLimit * 100).toFixed(1)}%` : '—',
      network,
      formatBytes(point.storageBytes),
      `${point.running}/${point.total}`,
    ];
    for (const value of values) {
      const cell = document.createElement('td');
      cell.textContent = value;
      row.append(cell);
    }
    return row;
  }));

  state.permissions = data.permissions;
  $('#start').hidden = !data.permissions.includes('start');
  $('#restart').hidden = !data.permissions.includes('restart');
  $('#suspend').hidden = !data.permissions.includes('suspend');
  $('#actions-card').hidden = !data.permissions.some((permission) => ['start', 'restart', 'suspend'].includes(permission));
  $('#start').disabled = data.snapshot.running === data.snapshot.total;
  $('#restart').disabled = data.snapshot.running === 0;
  $('#suspend').disabled = data.snapshot.running === 0;
  $('#logs-card').hidden = !data.permissions.includes('view_logs');
  setMessage(
    sampleFailed
      ? 'Current status is unavailable — the details below are from the last successful sample'
      : data.source?.stale ? 'Status is stale — the last successful sample is shown' : 'Live status',
    data.source?.stale || sampleFailed ? 'warning' : 'success'
  );
}

async function refresh() {
  if (state.refreshing) return false;
  state.refreshing = true;
  $('#refresh').disabled = true;
  $('#refresh').setAttribute('aria-busy', 'true');
  // The selection can change while a request is in flight (opening an
  // application, going back). A response for an outdated selection is dropped
  // and the current one is fetched instead.
  const requestedKey = selectedKey();
  let refreshed = false;
  let rerun = false;
  try {
    const data = await request(`/api/dashboard${appQuery()}`);
    if (selectedKey() !== requestedKey) {
      rerun = true;
    } else {
      if (data.scope === 'group' && Array.isArray(data.apps)) renderOverview(data);
      else render(data);
      refreshed = true;
    }
  } catch (error) {
    if (selectedKey() !== requestedKey) {
      rerun = true;
    } else if (error instanceof PortalRequestError && error.status === 401) {
      if (state.timer) window.clearInterval(state.timer);
      state.app = null;
      showAuth('Your saved access is no longer active. Reopen the private link from the application owner.');
    } else if (error instanceof PortalRequestError && error.status === 404 && state.app) {
      // The owner removed this application from the link; fall back to the overview.
      state.app = null;
      rerun = true;
    } else {
      setMessage(error.message, 'error');
    }
  } finally {
    state.refreshing = false;
    $('#refresh').disabled = false;
    $('#refresh').removeAttribute('aria-busy');
  }
  if (rerun) return refresh();
  return refreshed;
}

function startRefreshTimer() {
  if (state.timer) window.clearInterval(state.timer);
  state.timer = window.setInterval(refresh, 30_000);
}

async function activateSession(result) {
  state.csrf = result.csrf;
  state.sessionExpiresAt = result.expiresAt;
  const refreshed = await refresh();
  if (refreshed) startRefreshTimer();
  return refreshed;
}

async function resumeSession() {
  try {
    const result = await request('/api/session/restore', { method: 'POST', body: '{}' });
    return activateSession(result);
  } catch {
    return false;
  }
}

async function attemptExchange(passcode = '') {
  if (!state.capability && !state.previewGrant) return false;
  const previewing = Boolean(state.previewGrant);
  try {
    const result = previewing
      ? await request('/api/session/preview', { method: 'POST', body: JSON.stringify({ grant: state.previewGrant }) })
      : await request('/api/session/exchange', { method: 'POST', body: JSON.stringify({ capability: state.capability, passcode }) });
    state.capability = '';
    state.previewGrant = '';
    return activateSession(result);
  } catch {
    $('#loading').hidden = true;
    if (previewing) {
      state.previewGrant = '';
      showAuth('This preview is invalid or unavailable.');
    } else {
      showAuth('This link is invalid or unavailable. Enter the passcode if one was provided.', true);
    }
    return false;
  }
}

async function exchange() {
  const rawFragment = location.hash.slice(1);
  const params = new URLSearchParams(rawFragment);
  state.capability = params.get('token') || (rawFragment.startsWith('scp_') ? rawFragment : '');
  state.previewGrant = params.get('preview') || '';
  history.replaceState(null, '', `${location.pathname}${location.search}`);

  if (state.capability || state.previewGrant) {
    await attemptExchange();
    return;
  }
  if (await resumeSession()) return;
  showAuth('No active access was found on this browser. Open the private link shared by the application owner.');
}

$('#refresh').addEventListener('click', refresh);
$('#back-to-apps').addEventListener('click', () => {
  state.app = null;
  $('#logs').textContent = LOGS_PLACEHOLDER;
  refresh();
});

async function performAction(action, confirmation, pendingMessage, successMessage) {
  if (!window.confirm(confirmation)) return;
  const buttons = [$('#start'), $('#restart'), $('#suspend')];
  const actionButton = $(`#${action}`);
  const originalLabel = actionButton.textContent;
  // Pin the application this action was confirmed for.
  const query = appQuery();
  buttons.forEach((item) => { item.disabled = true; });
  actionButton.textContent = pendingMessage.replace('…', '');
  actionButton.setAttribute('aria-busy', 'true');
  let statusRefreshed = false;
  try {
    setMessage(pendingMessage);
    const result = await request(`/api/${action}${query}`, {
      method: 'POST',
      body: '{}',
      headers: { 'x-csrf-token': state.csrf, 'x-idempotency-key': crypto.randomUUID() },
    });
    const refreshed = await refresh();
    statusRefreshed = refreshed;
    const failures = Array.isArray(result.outcomes)
      ? result.outcomes.filter((outcome) => !outcome.success).length
      : 0;
    setMessage(
      failures > 0
        ? `${action} completed with ${failures} component failure${failures === 1 ? '' : 's'}. Contact the application owner.`
        : refreshed
          ? successMessage
          : 'The action completed, but current status could not be refreshed. Wait a moment, then use Refresh.',
      failures > 0 ? 'error' : refreshed ? 'success' : 'warning'
    );
  } catch (error) {
    setMessage(error.message, 'error');
  } finally {
    actionButton.textContent = originalLabel;
    actionButton.removeAttribute('aria-busy');
    if (!statusRefreshed && !state.refreshing) buttons.forEach((item) => { item.disabled = false; });
  }
}

// Group links name the selected application in prompts and results.
const actionSubject = () => (state.app ? state.app.label : 'this application');
const actionResultSubject = () => (state.app ? state.app.label : 'Application');
$('#start').addEventListener('click', () => performAction('start', `Start ${actionSubject()} now?`, 'Starting application…', `${actionResultSubject()} started successfully.`));
$('#restart').addEventListener('click', () => performAction('restart', `Restart ${actionSubject()} now? Clients may see a brief interruption.`, 'Restarting application…', `${actionResultSubject()} restarted successfully.`));
$('#suspend').addEventListener('click', () => performAction('suspend', `Suspend ${actionSubject()} now? It will remain unavailable until it is started again.`, 'Suspending application…', `${actionResultSubject()} suspended successfully.`));
$('#show-logs').addEventListener('click', async () => {
  const output = $('#logs');
  const requestedKey = selectedKey();
  output.textContent = 'Loading…';
  let text;
  try { text = (await request(`/api/logs${appQuery()}`)).logs || 'No recent logs.'; }
  catch (error) { text = error.message; }
  // Never show one application's logs under another after a selection change.
  if (selectedKey() === requestedKey) output.textContent = text;
});
$('#passcode-submit').addEventListener('click', () => attemptExchange($('#passcode').value));
$('#passcode').addEventListener('keydown', (event) => { if (event.key === 'Enter') attemptExchange(event.currentTarget.value); });
$('#sign-out').addEventListener('click', async () => {
  try { await request('/api/session/logout', { method: 'POST', body: '{}' }); } catch { /* local UI still forgets the session */ }
  if (state.timer) window.clearInterval(state.timer);
  state.csrf = '';
  state.sessionExpiresAt = null;
  state.app = null;
  showAuth('This browser has been forgotten. Reopen the private link to connect again.');
});

exchange();
