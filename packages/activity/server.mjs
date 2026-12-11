import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createActivity } from './activity.mjs';
import { HttpError, participants, teams } from './model.mjs';
import { ojClient } from './oj.mjs';
import { openStore } from './store.mjs';

const roles = ['manage', ...participants];
const bytesLimit = 26 * 1024 * 1024; // JSON escaping can expand a 4 MiB source file sixfold.
const sessionTtl = { manage: 12 * 3_600_000, participant: 24 * 3_600_000 };
const paths = { manage: 'manage/', board: 'board/', a: 'team/a/', b: 'team/b/' };
const opaqueToken = /^[a-f0-9]{64}$/;
const hash = (value) => createHash('sha256').update(value).digest('hex');
const mint = () => randomBytes(32).toString('hex');
const mime = {
  js: 'text/javascript', css: 'text/css', woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf',
  png: 'image/png', jpg: 'image/jpeg', svg: 'image/svg+xml', ico: 'image/x-icon',
  glb: 'model/gltf-binary',
};

function configuredOrigin(value, name) {
  let url;
  try { url = new URL(value); } catch { throw new Error(`${name} must be an origin URL`); }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(loopback && url.protocol === 'http:'))
    || url.pathname !== '/' || url.username || url.password || url.search || url.hash) {
    throw new Error(`${name} must be an HTTPS origin (HTTP is allowed on loopback)`);
  }
  return url.origin;
}

function basePath(value) {
  const base = value.replace(/\/+$/, '');
  if (!/^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(base)) throw new Error('Invalid ACTIVITY_BASE_PATH');
  return base;
}

function cookies(request) {
  return new Map((request.headers.cookie || '').split(';').flatMap((part) => {
    const separator = part.indexOf('=');
    return separator < 0 ? [] : [[part.slice(0, separator).trim(), part.slice(separator + 1).trim()]];
  }));
}

function send(response, status, data) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(data));
}

async function jsonBody(request, limit) {
  if (!/^application\/json(?:;|$)/i.test(request.headers['content-type'] || '')) throw new HttpError(415, '请求必须使用 JSON。');
  if (Number(request.headers['content-length'] || 0) > limit) throw new HttpError(413, '请求内容过大。');
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, '请求内容过大。');
    chunks.push(chunk);
  }
  let data;
  try { data = JSON.parse(Buffer.concat(chunks).toString()); } catch { throw new HttpError(400, '请求 JSON 无效。'); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new HttpError(400, '请求 JSON 必须是对象。');
  return data;
}

function createAuth(db, { origin, base, adminSecret, linkKey, now }) {
  const attempts = new Map();
  const cookieName = (role) => `oj_activity_${role}`;
  const secure = origin.startsWith('https:');
  const adminHash = Buffer.from(hash(adminSecret), 'hex');
  const cookie = (role, token, ttl) => `${cookieName(role)}=${token}; Path=${base}/; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(ttl / 1000)}${secure ? '; Secure' : ''}`;
  const { nonce } = db.prepare('SELECT nonce FROM access_link_seed WHERE id = 1').get();
  const tokens = Object.fromEntries(participants.map((role) => [role,
    createHmac('sha256', linkKey).update(`swufe-activity-link:v1:${nonce}:${role}`).digest('hex')]));
  const links = Object.fromEntries(participants.map((role) => [role, `${origin}${base}/${paths[role]}#access=${tokens[role]}`]));

  function throttle(request, action) {
    const time = now();
    for (const [key, attempt] of attempts) if (attempt.until <= time) attempts.delete(key);
    const key = `${request.socket.remoteAddress}:${action}`;
    const attempt = attempts.get(key) ?? { count: 0, until: time + 60_000 };
    if (++attempt.count > 16) throw new HttpError(429, '尝试次数过多，请稍后再试。', attempt.until - time);
    attempts.set(key, attempt);
  }

  function startSession(response, role) {
    const token = mint();
    const ttl = role === 'manage' ? sessionTtl.manage : sessionTtl.participant;
    db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now());
    db.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run(hash(token), role, now() + ttl);
    response.setHeader('Set-Cookie', cookie(role, token, ttl));
  }

  return {
    assert(request, role) {
      const token = cookies(request).get(cookieName(role));
      const session = token && opaqueToken.test(token) && db.prepare('SELECT * FROM sessions WHERE hash = ? AND role = ?').get(hash(token), role);
      if (!session || session.expires_at <= now()) throw new HttpError(401, '请使用管理页发放的访问凭据。');
      return session;
    },
    login(request, response, password) {
      throttle(request, 'manage');
      if (typeof password !== 'string' || !timingSafeEqual(adminHash, Buffer.from(hash(password), 'hex'))) {
        throw new HttpError(401, '活动管理口令有误。');
      }
      startSession(response, 'manage');
    },
    links,
    redeem(request, response, role, token) {
      if (participants.includes(role) && typeof token === 'string' && opaqueToken.test(token)) {
        const current = timingSafeEqual(Buffer.from(tokens[role], 'hex'), Buffer.from(token, 'hex'));
        // Preserve earlier links whose hashes are still in the database.
        if (current || db.prepare('SELECT 1 FROM invites WHERE role = ? AND hash = ?').get(role, hash(token))) {
          startSession(response, role);
          return;
        }
      }
      throttle(request, 'redeem');
      throw new HttpError(401, '活动访问链接无效。');
    },
    logout(response, session) {
      db.prepare('DELETE FROM sessions WHERE hash = ?').run(session.hash);
      response.setHeader('Set-Cookie', cookie(session.role, '', 0));
    },
  };
}

export function createActivityServer(config) {
  const now = config.now ?? Date.now;
  const origin = configuredOrigin(config.origin, 'ACTIVITY_PUBLIC_ORIGIN');
  const ojOrigin = configuredOrigin(config.ojOrigin, 'OJ_BASE_URL');
  const base = basePath(config.basePath ?? '/activity');
  if (typeof config.adminSecret !== 'string' || config.adminSecret.length < 24) throw new Error('ACTIVITY_ADMIN_SECRET must have at least 24 characters');
  if (!/^[a-f0-9]{64}$/i.test(config.encryptionKey ?? '')) throw new Error('ACTIVITY_SESSION_KEY must be 32 bytes in hex');
  const db = openStore(config.database);
  const activity = createActivity(db, config.oj ?? ojClient(ojOrigin), Buffer.from(config.encryptionKey, 'hex'),
    { now, pollIntervalMs: config.pollIntervalMs });
  const auth = createAuth(db, { origin, base, adminSecret: config.adminSecret,
    linkKey: Buffer.from(config.encryptionKey, 'hex'), now });
  const pages = new Set(Object.values(paths));

  async function manager(operation, request, url, body) {
    const { method } = request;
    if (method === 'GET' && operation === 'catalog') {
      return activity.catalog({ keyword: (url.searchParams.get('keyword') || '').trim().slice(0, 120),
        page: Math.min(100_000, Math.max(1, Number.parseInt(url.searchParams.get('page') || '1', 10) || 1)) });
    }
    if (method === 'DELETE' && /^pool\/[A-Za-z0-9_-]{1,128}$/.test(operation)) {
      activity.removeProblem(operation.slice('pool/'.length));
      return { ok: true };
    }
    if (method !== 'POST') throw new HttpError(404, '找不到对应的活动操作。');
    switch (operation) {
      case 'invite': {
        if (!participants.includes(body.role)) throw new HttpError(400, '访问角色无效。');
        return { url: auth.links[body.role] };
      }
      case 'bind':
        if (!teams.includes(body.team) || typeof body.account !== 'string' || !body.account.trim()
          || body.account.length > 256 || typeof body.password !== 'string' || !body.password || body.password.length > 256) {
          throw new HttpError(400, '请填写队伍的 OJ 账号和密码。');
        }
        await activity.bind(body.team, body.account.trim(), body.password);
        break;
      case 'disconnect':
        if (!teams.includes(body.team)) throw new HttpError(400, '队伍无效。');
        await activity.disconnect(body.team);
        break;
      case 'pool': await activity.importProblems(body.problemIds); break;
      case 'waves/prepare': activity.prepare(body.size); break;
      case 'waves/start': await activity.start(body.waveId); break;
      case 'waves/void': activity.voidWave(body.waveId); break;
      default: throw new HttpError(404, '找不到对应的活动操作。');
    }
    return { ok: true };
  }

  async function api(request, response, url, path) {
    const { method } = request;
    const mutates = method === 'POST' || method === 'DELETE';
    if (!['GET', 'POST', 'DELETE'].includes(method)) throw new HttpError(405, '请求方法不受支持。');
    if (mutates && request.headers.origin !== origin) throw new HttpError(403, '活动入口来源无效。');
    if (method === 'POST' && path === 'access/manage') {
      auth.login(request, response, (await jsonBody(request, 8192)).password);
      return { ok: true };
    }
    if (method === 'POST' && path === 'access/redeem') {
      const { role, token } = await jsonBody(request, 8192);
      auth.redeem(request, response, role, token);
      return { ok: true };
    }
    const [role, ...rest] = path.split('/');
    if (!roles.includes(role)) throw new HttpError(404, '找不到对应的活动接口。');
    const session = auth.assert(request, role);
    const operation = rest.join('/');
    if (method === 'GET' && operation === 'state') {
      const result = activity.state(role);
      if (role === 'manage') return { ...result, links: auth.links };
      return teams.includes(role) ? { ...result, ojOrigin } : result;
    }
    if (method === 'POST' && operation === 'logout') {
      auth.logout(response, session);
      return { ok: true };
    }
    if (role === 'manage') return manager(operation, request, url, method === 'POST' ? await jsonBody(request, 32_768) : null);
    if (teams.includes(role) && method === 'POST' && operation === 'submit') {
      const body = await jsonBody(request, bytesLimit);
      auth.assert(request, role);
      return activity.submit(role, body);
    }
    throw new HttpError(404, '找不到对应的活动接口。');
  }

  const server = createServer({ requestTimeout: 30_000, headersTimeout: 10_000 }, async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Content-Security-Policy', `default-src 'self'; img-src 'self' ${ojOrigin} https: data:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`);
    try {
      const url = new URL(request.url, origin);
      if (url.origin !== origin) throw new HttpError(400, '活动请求地址无效。');
      if (request.method === 'GET' && (url.pathname === base || url.pathname === `${base}/`)) {
        response.writeHead(302, { Location: `${base}/manage/` });
        return response.end();
      }
      if (!url.pathname.startsWith(`${base}/`)) throw new HttpError(404, '找不到活动页面。');
      const path = url.pathname.slice(base.length + 1);
      if (path.startsWith('api/')) return send(response, 200, await api(request, response, url, path.slice(4)));
      if (request.method !== 'GET' && request.method !== 'HEAD') throw new HttpError(405, '请求方法不受支持。');
      if (request.method === 'GET' && pages.has(`${path}/`)) {
        response.writeHead(302, { Location: `${base}/${path}/` });
        return response.end();
      }
      const asset = path.match(/^assets\/([A-Za-z0-9_.-]+)\.([a-z0-9]+)$/);
      const isPage = pages.has(path);
      if (!isPage && (!asset || !mime[asset[2]])) throw new HttpError(404, '找不到活动页面。');
      let content;
      try { content = readFileSync(join(config.assetsDir, isPage ? 'index.html' : path)); } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        throw new HttpError(isPage ? 503 : 404, isPage ? '活动前端尚未构建。' : '活动资源已更新，请刷新。');
      }
      response.writeHead(200, { 'Content-Type': `${isPage ? 'text/html; charset=utf-8' : mime[asset[2]]}`,
        'Cache-Control': isPage ? 'no-store' : 'private, max-age=31536000, immutable' });
      response.end(request.method === 'HEAD' ? undefined : content);
    } catch (error) {
      request.resume();
      if (error instanceof HttpError) {
        if (error.retryAfterMs > 0) response.setHeader('Retry-After', Math.ceil(error.retryAfterMs / 1000));
        return send(response, error.status, { message: error.message });
      }
      console.error('Activity request failed', error.code ?? error.name);
      return send(response, 500, { message: '活动服务暂时无法处理此请求。' });
    }
  });
  const timer = config.polling === false ? null : setInterval(() => {
    void activity.poll().catch((error) => console.error('Activity polling failed', error.code ?? error.name));
  }, 250);
  timer?.unref();
  server.once('close', () => clearInterval(timer));
  return { server, activity, closeDatabase: () => db.close() };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const dir = fileURLToPath(new URL('.', import.meta.url));
  const data = resolve(process.env.ACTIVITY_DATA_DIR || join(dir, 'data'));
  mkdirSync(data, { recursive: true, mode: 0o700 });
  const { server } = createActivityServer({
    origin: process.env.ACTIVITY_PUBLIC_ORIGIN, ojOrigin: process.env.OJ_BASE_URL,
    basePath: process.env.ACTIVITY_BASE_PATH, adminSecret: process.env.ACTIVITY_ADMIN_SECRET,
    encryptionKey: process.env.ACTIVITY_SESSION_KEY, database: join(data, 'activity.sqlite'),
    assetsDir: resolve(process.env.ACTIVITY_ASSETS_DIR || join(dir, '..', 'frontend', 'dist-activity')),
  });
  const host = process.env.ACTIVITY_HOST || '127.0.0.1';
  const port = Number(process.env.ACTIVITY_PORT || 4080);
  server.listen(port, host, () => console.log(`Activity server listening on ${host}:${port}`));
}
