import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { HttpError } from './model.mjs';
import { transaction } from './store.mjs';

export class OjError extends HttpError {}
export const reservedStatus = 'CONTEST_RESERVED';

function retryAfter(value) {
  if (!value) return 0;
  return /^\d+(\.\d+)?$/.test(value) ? Math.ceil(Number(value) * 1000) : Math.max(0, Date.parse(value) - Date.now()) || 0;
}

export function ojClient(origin, { timeoutMs = 8000, fetcher = fetch } = {}) {
  return {
    async request(path, { body, access, refresh, attempt } = {}) {
      let response;
      let data;
      try {
        response = await fetcher(new URL(path, origin), {
          method: body === undefined ? 'GET' : 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
          headers: {
            Accept: 'application/json',
            ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
            ...(access ? { Authorization: `Bearer ${access}` } : {}),
            ...(refresh ? { Cookie: `oj_refresh=${refresh}` } : {}),
            ...(attempt ? { 'X-Refresh-Attempt': attempt } : {}),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        const text = await response.text();
        try { data = text ? JSON.parse(text) : null; } catch { data = null; }
      } catch {
        throw new OjError(503, '暂时无法连接 OJ，请稍后重试。');
      }
      if (!response.ok) {
        const message = Array.isArray(data?.message) ? data.message.join('，') : data?.message;
        throw new OjError(response.status, typeof message === 'string' && response.status < 500
          ? message.slice(0, 300) : `OJ 请求失败 (${response.status})`, retryAfter(response.headers.get('retry-after')));
      }
      const cookie = response.headers.getSetCookie().find((header) => /^oj_refresh=/.test(header));
      const token = cookie?.match(/^oj_refresh=([a-f0-9]{64})(?:;|$)/)?.[1];
      return { data, refresh: token };
    },
  };
}

function seal(value, key) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString('base64');
}

function unseal(value, key) {
  const bytes = Buffer.from(value, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
  decipher.setAuthTag(bytes.subarray(12, 28));
  return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8');
}

function loginTokens(result) {
  const access = result?.data?.accessToken;
  if (typeof access !== 'string' || !result.refresh) throw new OjError(502, 'OJ 登录响应缺少会话凭据。');
  let expiresAt;
  try { expiresAt = JSON.parse(Buffer.from(access.split('.')[1], 'base64url').toString()).exp * 1000; } catch { }
  if (!Number.isFinite(expiresAt)) throw new OjError(502, 'OJ 登录响应缺少有效期。');
  return { access, expiresAt, refresh: result.refresh };
}

export function accountService(db, oj, key, now = Date.now) {
  const cached = new Map();
  const rotating = new Map();
  const changing = new Set();
  const get = (team) => db.prepare('SELECT * FROM accounts WHERE team = ?').get(team);
  const exists = (row) => get(row.team)?.generation === row.generation;

  async function revoke(token, attempt) {
    if (token) await oj.request('/api/auth/logout', { body: {}, refresh: token, attempt });
  }

  async function rotate(row) {
    const attempt = row.attempt || randomBytes(32).toString('hex');
    db.prepare('UPDATE accounts SET attempt = ? WHERE generation = ?').run(attempt, row.generation);
    try {
      const result = await oj.request('/api/auth/refresh', { body: {}, refresh: unseal(row.refresh, key), attempt });
      const tokens = loginTokens(result);
      if (!exists(row)) {
        await revoke(tokens.refresh).catch(() => {});
        throw new HttpError(409, '队伍账号已更新，请重试。');
      }
      db.prepare('UPDATE accounts SET refresh = ?, attempt = NULL WHERE generation = ?').run(seal(tokens.refresh, key), row.generation);
      cached.set(row.generation, { access: tokens.access, expiresAt: tokens.expiresAt });
      return tokens.access;
    } catch (error) {
      if (error instanceof OjError && [401, 403].includes(error.status)) {
        db.prepare('UPDATE accounts SET expired = 1 WHERE generation = ?').run(row.generation);
        throw new HttpError(409, 'OJ 会话已过期，请在管理页重新绑定该队账号。');
      }
      throw error;
    }
  }

  async function token(row) {
    const old = cached.get(row.generation);
    if (old && old.expiresAt - now() > 15_000) return old.access;
    if (rotating.has(row.generation)) return rotating.get(row.generation);
    const pending = rotate(get(row.team)).finally(() => rotating.delete(row.generation));
    rotating.set(row.generation, pending);
    return pending;
  }

  return {
    get,
    ready(team) {
      const row = get(team);
      return Boolean(row && !row.expired && !changing.has(team));
    },
    async bind(team, account, password, assertAllowed) {
      if (changing.has(team)) throw new HttpError(409, '该队账号正在更新。');
      changing.add(team);
      let fresh;
      try {
        const result = await oj.request('/api/auth/login', { body: { account, password } });
        fresh = result.refresh;
        if (result.data?.mustChangePassword) throw new HttpError(400, '请先在 OJ 修改该账号的初始密码。');
        const tokens = loginTokens(result);
        const { data: profile } = await oj.request('/api/auth/me', { access: tokens.access });
        if (typeof profile?.id !== 'string' || typeof profile.username !== 'string') throw new OjError(502, 'OJ 未返回账号身份。');

        const old = get(team);
        const generation = randomUUID();
        transaction(db, () => {
          assertAllowed(profile, old);
          db.prepare(`INSERT INTO accounts (team, user_id, username, generation, refresh, attempt, expired)
            VALUES (?, ?, ?, ?, ?, NULL, 0) ON CONFLICT(team) DO UPDATE SET user_id = excluded.user_id,
            username = excluded.username, generation = excluded.generation, refresh = excluded.refresh, attempt = NULL, expired = 0`)
            .run(team, profile.id, profile.username, generation, seal(tokens.refresh, key));
        });
        fresh = null;
        cached.set(generation, { access: tokens.access, expiresAt: tokens.expiresAt });
        if (old) {
          cached.delete(old.generation);
          await revoke(unseal(old.refresh, key), old.attempt).catch(() => {});
        }
      } catch (error) {
        if (fresh) await revoke(fresh).catch(() => {});
        throw error;
      } finally {
        changing.delete(team);
      }
    },
    async disconnect(team, assertAllowed) {
      if (changing.has(team)) throw new HttpError(409, '该队账号正在更新。');
      const row = get(team);
      if (!row) return;
      changing.add(team);
      try {
        assertAllowed();
        await rotating.get(row.generation)?.catch(() => {});
        const latest = get(team);
        await revoke(unseal(latest.refresh, key), latest.attempt);
        assertAllowed();
        db.prepare('DELETE FROM accounts WHERE generation = ?').run(row.generation);
        cached.delete(row.generation);
      } finally {
        changing.delete(team);
      }
    },
    async request(team, userId, path, body) {
      const row = get(team);
      if (!row || row.user_id !== userId || row.expired || changing.has(team)) {
        throw new HttpError(409, '请在管理页确认该队的 OJ 账号绑定。');
      }
      const access = await token(row);
      if (!exists(row)) throw new HttpError(409, '队伍账号已更新，请重试。');
      try {
        return await oj.request(path, { access, body });
      } catch (error) {
        if (!(error instanceof OjError) || error.status !== 401) throw error;
        if (!exists(row)) throw new HttpError(409, '队伍账号已更新，请重试。');
        if (cached.get(row.generation)?.access === access) cached.delete(row.generation);
        const renewed = await token(row);
        if (!exists(row)) throw new HttpError(409, '队伍账号已更新，请重试。');
        return oj.request(path, { access: renewed, body });
      }
    },
  };
}

export function reservedProblem(data) {
  if (data?.source !== 'LOCAL' || data.status !== reservedStatus
    || (data.sourceInfo?.platform && data.sourceInfo.platform !== 'LOCAL')
    || typeof data.id !== 'string' || typeof data.title !== 'string' || !data.versions?.[0]) {
    throw new HttpError(400, '题池只接收「比赛预备」状态且使用本地评测的 OJ 题目。');
  }
  const version = data.versions[0];
  return {
    id: data.id, number: data.problemNo, title: data.title, status: reservedStatus,
    timeLimit: data.timeLimit, memoryLimit: data.memoryLimit,
    languages: (Array.isArray(data.allowLanguages) ? data.allowLanguages : ['cpp', 'c', 'python', 'java'])
      .filter((language) => ['cpp', 'c', 'python', 'java'].includes(language)),
    ...Object.fromEntries(['description', 'inputFormat', 'outputFormat', 'sampleInput', 'sampleOutput', 'hint', 'dataRange']
      .map((field) => [field, typeof version[field] === 'string' ? version[field] : ''])),
  };
}
