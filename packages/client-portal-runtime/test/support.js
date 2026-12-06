import http from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

export const sha256 = (value) => createHash('sha256').update(value).digest('hex');
export const pause = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

export const ADMIN_TOKEN = 'admin-token-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
export const GATEWAY_TOKEN = 'gateway-token-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
export const SESSION_SECRET = 'session-secret-cccccccccccccccccccccccccccccccc';

async function reservePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

/**
 * A minimal Docker Engine API double served over a Unix socket (a named pipe
 * on Windows), covering exactly the fixed calls the broker makes. `containers`
 * is mutable so a test can add, remove, or relabel containers between calls;
 * `calls` records every lifecycle mutation as `${action}:${containerId}`.
 * `setDelay(ms)` makes every response slow, like Docker's real stats call.
 */
export async function startFakeDocker(directory, containers) {
  const calls = [];
  let delayMs = 0;
  const socketPath = process.platform === 'win32'
    ? `\\\\.\\pipe\\scp-fake-docker-${process.pid}-${randomBytes(6).toString('hex')}`
    : join(directory, 'docker.sock');
  const send = (response, status, body) => {
    const data = body === undefined ? Buffer.alloc(0) : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    response.writeHead(status, { 'content-type': typeof body === 'string' ? 'text/plain' : 'application/json', 'content-length': data.length });
    response.end(data);
  };
  const server = http.createServer(async (request, response) => {
    if (delayMs > 0) await pause(delayMs);
    const url = new URL(request.url ?? '/', 'http://docker');
    if (request.method === 'GET' && url.pathname === '/containers/json') {
      return send(response, 200, containers.map((container) => ({
        Id: container.Id,
        State: container.State,
        Status: container.State === 'running' ? 'Up 5 minutes' : 'Exited (0) 1 minute ago',
        Labels: container.Labels,
        SizeRw: 1024,
      })));
    }
    const match = url.pathname.match(/^\/containers\/([^/]+)\/(json|stats|logs|restart|start|stop)$/);
    const container = match ? containers.find((item) => item.Id === decodeURIComponent(match[1])) : null;
    if (!match || !container) return send(response, 404, { message: 'No such container' });
    const operation = match[2];
    if (request.method === 'GET' && operation === 'json') {
      return send(response, 200, { State: { StartedAt: new Date(Date.now() - 300_000).toISOString() }, Config: { Env: container.Env ?? [] } });
    }
    if (request.method === 'GET' && operation === 'stats') {
      return send(response, 200, {
        cpu_stats: { cpu_usage: { total_usage: 200 }, system_cpu_usage: 2_000, online_cpus: 1 },
        precpu_stats: { cpu_usage: { total_usage: 100 }, system_cpu_usage: 1_000 },
        memory_stats: { usage: 4_096, limit: 8_192, stats: { cache: 0 } },
        networks: { eth0: { rx_bytes: 10, tx_bytes: 20 } },
        blkio_stats: { io_service_bytes_recursive: [] },
      });
    }
    if (request.method === 'GET' && operation === 'logs') return send(response, 200, container.Logs ?? '');
    if (request.method === 'POST' && ['restart', 'start', 'stop'].includes(operation)) {
      calls.push(`${operation}:${container.Id}`);
      container.State = operation === 'stop' ? 'exited' : 'running';
      return send(response, 204);
    }
    return send(response, 404, { message: 'Unsupported' });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
  return {
    socketPath,
    calls,
    setDelay: (milliseconds) => { delayMs = milliseconds; },
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }),
  };
}

export const stackContainer = (id, stackRef, projectName, extra = {}) => ({
  Id: id,
  State: 'running',
  Labels: { 'servercompass.stack_id': stackRef, 'com.docker.compose.project': projectName, 'servercompass.role': 'app' },
  ...extra,
});

/** Boots the real broker entrypoint against a temporary database and the Docker double. */
export async function startBroker(t, containers) {
  const directory = await mkdtemp(join(tmpdir(), 'servercompass-portal-group-'));
  const databasePath = join(directory, 'portal.db');
  const docker = await startFakeDocker(directory, containers);
  const port = await reservePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['broker/index.js'], {
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    env: {
      ...process.env,
      PORT: String(port),
      PORTAL_ADMIN_TOKEN: ADMIN_TOKEN,
      PORTAL_GATEWAY_TOKEN: GATEWAY_TOKEN,
      PORTAL_SESSION_SECRET: SESSION_SECRET,
      PORTAL_DB_PATH: databasePath,
      DOCKER_SOCKET: docker.socketPath,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  const capture = (chunk) => { output = `${output}${chunk}`.slice(-8_192); };
  child.stdout.on('data', capture);
  child.stderr.on('data', capture);
  t.after(async () => {
    if (child.exitCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      await Promise.race([exited, pause(1_000)]);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
    await docker.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  let ready = false;
  for (let attempt = 0; attempt < 100 && !ready; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`Broker exited before startup:\n${output}`);
    try {
      const response = await fetch(`${baseUrl}/admin/health`, { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
      ready = response.ok;
    } catch {
      // The listener may not be ready yet.
    }
    if (!ready) await pause(50);
  }
  if (!ready) throw new Error(`Broker did not become ready:\n${output}`);

  const admin = async (path, { method = 'POST', body } = {}) => {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${ADMIN_TOKEN}`, 'content-type': 'application/json' },
      body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
    });
    return { status: response.status, body: await response.json() };
  };
  // What the gateway forwards for an already origin-validated browser request.
  const gatewayHeaders = (source = '203.0.113.7') => ({
    'content-type': 'application/json',
    'x-portal-gateway-token': GATEWAY_TOKEN,
    'x-portal-origin-valid': '1',
    'x-forwarded-for': source,
  });
  // Exchanges a capability for a full-permission browser session.
  const openSession = async (capability, source) => {
    const response = await fetch(`${baseUrl}/api/session/exchange`, {
      method: 'POST',
      headers: gatewayHeaders(source),
      body: JSON.stringify({ capability }),
    });
    if (response.status !== 200) throw new Error(`Session exchange failed with ${response.status}`);
    const { csrf } = await response.json();
    const cookie = (response.headers.getSetCookie?.()[0] ?? response.headers.get('set-cookie')).split(';')[0];
    const call = async (path, { method = 'GET', headers = {} } = {}) => {
      const result = await fetch(`${baseUrl}${path}`, {
        method,
        headers: { ...gatewayHeaders(source), cookie, ...headers },
        body: method === 'GET' ? undefined : '{}',
      });
      return { status: result.status, body: await result.json() };
    };
    return { csrf, call };
  };
  return { baseUrl, databasePath, docker, admin, openSession };
}

export function linkPolicy(id, capability, overrides = {}) {
  return {
    id,
    installationId: 'installation',
    targetStackRef: 'stack-a',
    expectedProjectName: 'project-a',
    clientLabel: 'Acme',
    tokenHash: sha256(capability),
    tokenVersion: 1,
    expiresAt: Date.now() + 60 * 60_000,
    permissions: ['view_status', 'view_metrics', 'view_logs', 'restart', 'start', 'suspend'],
    ...overrides,
  };
}
