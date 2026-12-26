import { createServer, request } from 'node:http';
import { timingSafeEqual } from 'node:crypto';

export function authorized(actual, secret) {
  const a = Buffer.from(actual || '');
  const b = Buffer.from(`Bearer ${secret}`);
  return a.length === b.length && timingSafeEqual(a, b);
}

function sendError(res, status, message, type = 'invalid_request_error', code = null) {
  res.writeHead(status, { 'Content-Type': 'application/json' })
    .end(JSON.stringify({ error: { message, type, code, param: null } }));
}

function stripPrefix(path, prefix) {
  return path.startsWith(prefix) ? path.slice(prefix.length) : null;
}

export async function createIngress({ token, nativeToken, scriptToken, resolve, discover, sample, target: selectedTarget, status, agentEvent, openConnections }) {
  let origin;
  const server = createServer((req, res) => {
    const host = req.headers.host;
    if (host !== new URL(origin).host || (req.headers.origin && req.headers.origin !== origin)) {
      res.writeHead(403).end('Forbidden');
      return;
    }
    if (req.url === '/__desktop/discover' || req.url === '/__desktop/mcp') {
      if (req.method !== 'GET' || !authorized(req.headers.authorization, nativeToken)) {
        res.writeHead(401).end('Unauthorized'); return;
      }
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(req.url === '/__desktop/mcp' ? { url: `${origin}/__bcp/mcp/mcp`, token } : discover())); return;
    }
    if (req.url === '/__desktop/sample' && req.method === 'GET') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'");
      res.end(sample); return;
    }
    if (req.url === '/__desktop/agent' && req.method === 'POST') {
      if (!authorized(req.headers.authorization, nativeToken)) { res.writeHead(401).end('Unauthorized'); return; }
      const chunks = [];
      let size = 0;
      req.on('data', (chunk) => { size += chunk.length; if (size > 8192) req.destroy(); else chunks.push(chunk); });
      req.on('end', () => {
        try { agentEvent?.(JSON.parse(Buffer.concat(chunks).toString('utf8'))); res.writeHead(204).end(); }
        catch { res.writeHead(400).end('Invalid connection event'); }
      });
      return;
    }
    const incoming = new URL(req.url || '/', origin);
    const match = /^\/__bcp\/(backend|llm|mcp)(\/|$)/.exec(incoming.pathname);
    const service = match ? match[1] : 'console';
    const policyPath = incoming.pathname.toLowerCase();
    const desktopAuthorized = authorized(req.headers.authorization, token);
    const bearer = typeof req.headers.authorization === 'string' ? req.headers.authorization.trim() : '';
    // External OpenAI clients reach the local gateway through the ingress with a gateway-issued `bcp-` key.
    // That key only opens the /v1 surface; every other route (and admin) still requires the desktop token.
    const llmV1 = service === 'llm' && (policyPath === '/__bcp/llm/v1' || policyPath.startsWith('/__bcp/llm/v1/'));
    const bcpKey = llmV1 && /^Bearer\s+bcp-[A-Za-z0-9_-]+$/i.test(bearer);
    // The externally callable API has its own API-key guard inside the console.
    // Let it through without the desktop token and forward the caller's bearer
    // unchanged so the console can validate it.
    const publicApi = service === 'console' && (policyPath === '/api/v1' || policyPath.startsWith('/api/v1/'));
    // Flow scripts get a separate credential that opens only the console/LLM endpoints preprocessing needs.
    // It is forwarded upstream as the desktop token, so the services themselves stay unchanged.
    const scriptAuthorized = Boolean(scriptToken) && authorized(req.headers.authorization, scriptToken);
    // Only the preprocessing script's surface: schema lookup, image-bed upload and the LLM /v1 API.
    // The upload stays inside the products sub-directory and never overwrites: a flow script holding
    // the token cannot touch other paths or replace existing files in the configured repository.
    const uploadQuery = new URLSearchParams(incoming.search);
    const scriptUpload = service === 'console' && req.method === 'POST' && incoming.pathname === '/api/files/upload'
      && uploadQuery.get('subDir') === 'products'
      && !uploadQuery.has('overwrite')
      && !uploadQuery.has('remoteName')
      && [...uploadQuery.keys()].every((key) => key === 'filename' || key === 'subDir');
    const scriptAllowed = scriptAuthorized && (
      (service === 'console' && req.method === 'GET' && /^\/api\/schemas\/by-name\/[^/]+$/.test(incoming.pathname))
      || scriptUpload
      || llmV1
    );
    if (!desktopAuthorized && !bcpKey && !scriptAllowed && !publicApi) {
      if (llmV1) {
        sendError(res, 401,
          bearer ? 'invalid API key — use a bcp-… key issued in UltraGo (访问与限流)' : 'missing API key — send `Authorization: Bearer bcp-…` (issue one in UltraGo 访问与限流)',
          'authentication_error', bearer ? 'invalid_api_key' : 'missing_api_key');
      } else {
        sendError(res, 401, 'missing or invalid desktop token', 'authentication_error', 'desktop_token_invalid');
      }
      return;
    }
    if (desktopAuthorized && req.url === '/__desktop/status' && req.method === 'GET') {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(status?.() || {})); return;
    }
    if (desktopAuthorized && req.url === '/__desktop/open-connections' && req.method === 'POST') {
      if (!openConnections) { res.writeHead(503).end('Desktop unavailable'); return; }
      void Promise.resolve().then(openConnections).then(() => res.writeHead(204).end()).catch(() => res.writeHead(500).end('Connection page unavailable'));
      return;
    }
    if (service === 'backend' && policyPath.replace(/\/+$/, '') === '/__bcp/backend/internal/browsers/downloads') {
      res.writeHead(403).end('Desktop download history requires native access'); return;
    }
    // The coordinator switches browser-tool policy on the backend directly; a proxied caller never may.
    if (service === 'backend' && policyPath.startsWith('/__bcp/backend/internal/browsers/policy')) {
      res.writeHead(403, { 'Content-Type': 'application/json' }).end(JSON.stringify({ message: '浏览器能力只能在客户端的准备与连接页面修改。' }));
      return;
    }
    // Installed clients cannot run developer scripts or modify environment files.
    if (service === 'console' && policyPath.startsWith('/api/settings')) {
      res.writeHead(409, { 'Content-Type': 'application/json' }).end(JSON.stringify({ message: '请在客户端的准备与连接页面管理设置。' }));
      return;
    }
    const endpoint = resolve(service);
    if (!endpoint) { res.writeHead(503).end('Service is not ready'); return; }
    const route = match ? incoming.pathname.slice(match[0].length - (match[2] ? 1 : 0)) || '/' : incoming.pathname;
    let decodedRoute;
    try { decodedRoute = decodeURIComponent(route); }
    catch { res.writeHead(400).end('Invalid path'); return; }
    if (decodedRoute.startsWith('//') || decodedRoute.includes('\\')) { res.writeHead(400).end('Invalid path'); return; }
    const target = new URL(endpoint);
    target.pathname = route;
    target.search = incoming.search;
    // Never forward caller-selected hosts, hop-by-hop headers or stale origins.
    // A gateway API key stays on the request so the gateway can validate/scope it; internal callers get the desktop token.
    const headers = { ...req.headers, host: target.host, authorization: desktopAuthorized || scriptAllowed ? `Bearer ${token}` : bearer };
    delete headers.origin;
    delete headers.connection;
    delete headers['proxy-authorization'];
    const upstream = request(target, { method: req.method, headers }, (reply) => {
      res.writeHead(reply.statusCode || 502, reply.headers);
      reply.pipe(res);
      // An upstream that dies mid-response must cut the client off too, or a streamed reply hangs open.
      reply.once('close', () => { if (!reply.complete) res.destroy(); });
    });
    upstream.on('error', () => {
      if (res.writableEnded || res.destroyed) return;
      // Text appended to a reply that already started would make a dead stream look complete.
      if (res.headersSent) { res.destroy(); return; }
      res.writeHead(502).end('Service unavailable');
    });
    req.on('aborted', () => upstream.destroy());
    res.on('close', () => upstream.destroy());
    if (service === 'backend' && incoming.pathname === '/__bcp/backend/internal/run' && req.method === 'POST') {
      const browser = selectedTarget?.();
      if (!browser) { upstream.destroy(); res.writeHead(409).end('Select a connected browser first'); return; }
      const chunks = [];
      let size = 0;
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > 1024 * 1024) { upstream.destroy(); req.destroy(); return; }
        chunks.push(chunk);
      });
      req.on('end', () => {
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          body.target = { kind: browser.kind, instanceId: browser.instanceId };
          if (body.name === 'desktop-readonly-demo') body.params = { ...body.params, sampleUrl: `${origin}/__desktop/sample` };
          const bytes = Buffer.from(JSON.stringify(body));
          upstream.removeHeader('content-length');
          upstream.setHeader('content-length', bytes.length);
          upstream.end(bytes);
        } catch { upstream.destroy(); if (!res.headersSent) res.writeHead(400); res.end('Invalid JSON'); }
      });
    } else req.pipe(upstream);
  });
  await new Promise((done, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', done); });
  origin = `http://127.0.0.1:${server.address().port}`;
  return { origin, close: () => new Promise((done) => { server.closeAllConnections(); server.close(done); }) };
}
