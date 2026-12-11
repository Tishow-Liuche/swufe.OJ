import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, rmSync, rmdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createActivityServer } from '../server.mjs';
import { winnerFor } from '../model.mjs';

const origin = 'http://127.0.0.1:4098';
const adminSecret = 'local-test-activity-manager-secret';
const privateOutput = 'HIDDEN TEST DATA';
const problem = (id, source = 'LOCAL', status = 'CONTEST_RESERVED') => ({
  id, problemNo: id === 'p1' ? 1 : 2, title: `题目 ${id}`, source, status,
  timeLimit: 1000, memoryLimit: 128, allowLanguages: ['cpp'],
  versions: [{ id: `v-${id}`, description: '题面', sampleInput: '1', sampleOutput: '1',
    checker: { sourceCode: privateOutput } }], sourceInfo: null,
});

async function start(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

async function stop(server) { await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }

async function fakeOj(now) {
  let issued = 0;
  let posts = 0;
  let drop = false;
  const verdicts = new Map();
  const tokens = new Map();
  const refreshes = new Map();
  const rotated = [];
  const roles = new Map([['uid-student', 'STUDENT'], ['uid-admin', 'ADMIN']]);
  const problems = new Map([problem('p1'), problem('p2'), problem('remote', 'REMOTE'),
    problem('published', 'LOCAL', 'PUBLISHED'), problem('draft', 'LOCAL', 'DRAFT')].map((item) => [item.id, item]));
  const searches = [];
  const submittedPaths = [];
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, origin);
    const path = url.pathname;
    const user = tokens.get(request.headers.authorization?.slice('Bearer '.length));
    const role = roles.get(user) ?? 'TEACHER';
    const authorized = Boolean(user && (role === 'TEACHER' || role === 'ADMIN'));
    const cookie = request.headers.cookie?.match(/oj_refresh=([^;]+)/)?.[1];
    function send(status, data) { response.writeHead(status, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(data)); }
    function issue(identity) {
      const refresh = (++issued).toString(16).padStart(64, '0');
      const accessToken = `fixture.${Buffer.from(JSON.stringify({ sub: identity, exp: Math.floor(now() / 1000) + 900, issued })).toString('base64url')}.fixture`;
      tokens.set(accessToken, identity);
      refreshes.set(refresh, identity);
      response.setHeader('Set-Cookie', `oj_refresh=${refresh}; Path=/api/auth; HttpOnly`);
      send(200, { accessToken, expiresIn: '7d' });
    }
    async function body() {
      const parts = [];
      for await (const part of request) parts.push(part);
      return JSON.parse(Buffer.concat(parts).toString());
    }
    if (path === '/api/auth/login') { issue((await body()).account); return; }
    if (path === '/api/auth/refresh') {
      const owner = refreshes.get(cookie);
      if (!owner) return send(401, { message: 'expired' });
      assert.match(request.headers['x-refresh-attempt'], /^[a-f0-9]{64}$/);
      refreshes.delete(cookie);
      rotated.push(owner);
      return issue(owner);
    }
    if (path === '/api/auth/logout') { refreshes.delete(cookie); return send(200, {}); }
    if (path === '/api/auth/me') return user ? send(200, { id: user, username: user, role }) : send(401, {});
    if (path === '/api/problems/mine/created') {
      if (!authorized) return send(user ? 403 : 401, {});
      const status = url.searchParams.get('status');
      searches.push({ user, status, keyword: url.searchParams.get('keyword') });
      const items = [...problems.values()].filter((item) => !status || item.status === status);
      return send(200, { items, total: items.length });
    }
    if (path.startsWith('/api/problems/mine/created/')) {
      if (!authorized) return send(user ? 403 : 401, {});
      const id = path.split('/').at(-1);
      return problems.has(id) ? send(200, problems.get(id)) : send(404, {});
    }
    if (['/api/submissions', '/api/submissions/preview'].includes(path) && request.method === 'POST') {
      if (!user) return send(401, {});
      const dto = await body();
      const selected = problems.get(dto.problemId);
      if (path === '/api/submissions/preview' && !authorized) return send(403, {});
      if (!selected || (path === '/api/submissions' && selected.status !== 'PUBLISHED')) return send(404, {});
      submittedPaths.push({ path, user });
      posts++;
      if (drop) { drop = false; request.socket.destroy(); return; }
      if (dto.sourceCode === 'cooldown') return send(429, { message: '提交过于频繁' });
      const id = `submission-${posts}`;
      verdicts.set(id, { id, userId: user, problemId: dto.problemId, status: 'QUEUING', createdAt: new Date(now()).toISOString() });
      return send(200, { id, mode: 'LOCAL', status: 'QUEUING' });
    }
    if (path.startsWith('/api/submissions/')) {
      const row = verdicts.get(path.split('/').at(-1));
      if (!user || user !== row?.userId) return send(403, {});
      return send(200, { ...row, sourceCode: privateOutput });
    }
    return send(404, {});
  });
  return { server, address: await start(server), verdicts, rotated, searches, submittedPaths, roles, problems,
    get posts() { return posts; }, dropNext() { drop = true; } };
}

async function fixture(t) {
  let time = 1_800_000_000_000;
  const now = () => time;
  const fake = await fakeOj(now);
  const dir = mkdtempSync(join(tmpdir(), 'swufe-activity-'));
  const config = { origin, ojOrigin: fake.address, adminSecret, encryptionKey: 'af'.repeat(32),
    database: join(dir, 'activity.sqlite'), assetsDir: dir, now, polling: false, pollIntervalMs: 0 };
  let runtime = createActivityServer(config);
  let address = await start(runtime.server);
  t.after(async () => {
    await stop(runtime.server);
    runtime.closeDatabase();
    await stop(fake.server);
    for (const file of readdirSync(dir)) rmSync(join(dir, file));
    rmdirSync(dir);
  });

  async function call(path, { body, cookie, method = body ? 'POST' : 'GET', referer = origin, status = 200 } = {}) {
    const response = await fetch(`${address}/activity/api/${path}`, { method, headers: {
      Origin: referer, ...(cookie ? { Cookie: cookie } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}),
    }, body: body && JSON.stringify(body) });
    const data = await response.json();
    assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(data)}`);
    return { data, cookie: response.headers.getSetCookie()[0]?.split(';')[0] };
  }
  const { cookie: manager } = await call('access/manage', { body: { password: adminSecret } });
  const manage = (path, body, status) => call(`manage/${path}`, { cookie: manager, body, status });

  async function activate(role) {
    const { data } = await manage('invite', { role });
    const token = new URLSearchParams(new URL(data.url).hash.slice(1)).get('access');
    return { ...(await call('access/redeem', { body: { role, token } })), token };
  }

  async function begin(size = 2) {
    await manage('waves/prepare', { size });
    const { data } = await manage('state');
    await manage('waves/start', { waveId: data.waveId });
    return data.waveId;
  }

  let serial = 0;
  const submit = async (team, cookie, waveId, problemId, options = {}) => {
    const body = { waveId, problemId, language: 'cpp', sourceCode: 'int main(){}', requestId: `request-number-${++serial}`, ...options.body };
    return { ...(await call(`${team}/submit`, { body, cookie, status: options.status })), body };
  };
  async function poll(count = 1) {
    for (let i = 0; i < count; i++) { time += 10; await runtime.activity.poll(); }
  }
  function verdict(id, status, timestamp, cases = []) {
    const row = fake.verdicts.get(id);
    Object.assign(row, { status, judgedAt: timestamp === null ? null : new Date(timestamp).toISOString(), cases });
  }
  async function restart() {
    await stop(runtime.server);
    runtime.closeDatabase();
    runtime = createActivityServer(config);
    address = await start(runtime.server);
  }
  function updateDatabase(action) {
    const db = new DatabaseSync(config.database);
    try { action(db); } finally { db.close(); }
  }
  function legacyLink(role, token) {
    updateDatabase((db) => db.prepare('INSERT INTO invites VALUES (?, ?, ?)').run(role, createHash('sha256').update(token).digest('hex'), now() - 1));
  }
  return { call, manage, activate, begin, submit, verdict, poll, now, fake, restart, legacyLink, updateDatabase, advance(ms) { time += ms; } };
}

test('one teacher can import reserved problems and launch requires both team roles and reserved status', async (t) => {
  const f = await fixture(t);
  await f.manage('catalog', undefined, 409);
  await f.manage('pool', { problemIds: ['p1'] }, 409);
  await f.manage('bind', { team: 'a', account: 'uid-student', password: 'fixture' }, 403);
  await f.manage('bind', { team: 'b', account: 'uid-b', password: 'fixture' });
  const { data: catalog } = await f.manage('catalog?keyword=P1');
  assert.deepEqual(catalog.items.map(({ id }) => id), ['p1', 'p2']);
  assert.deepEqual(f.fake.searches, [{ user: 'uid-b', status: 'CONTEST_RESERVED', keyword: 'P1' }]);

  f.updateDatabase((db) => db.prepare('INSERT INTO pool VALUES (?, ?)').run('p1', JSON.stringify({ id: 'p1', number: 1, title: '旧公开题' })));
  assert.deepEqual((await f.manage('state')).data.pool, []);
  await f.manage('pool', { problemIds: ['p1', 'published'] }, 400);
  await f.manage('pool', { problemIds: ['draft'] }, 400);
  assert.deepEqual((await f.manage('state')).data.pool, []);
  await f.manage('pool', { problemIds: ['p1'] });
  const { data: imported } = await f.manage('state');
  assert.deepEqual(imported.pool, [{ id: 'p1', number: 1, title: '题目 p1' }]);
  await f.manage('waves/prepare', { size: 1 });
  const { data: { waveId } } = await f.manage('state');
  await f.manage('waves/start', { waveId }, 409);

  await f.manage('bind', { team: 'a', account: 'uid-admin', password: 'fixture' });
  f.fake.roles.set('uid-admin', 'STUDENT');
  await f.manage('catalog');
  assert.equal(f.fake.searches.at(-1).user, 'uid-b');
  await f.manage('waves/start', { waveId }, 403);
  f.fake.roles.set('uid-admin', 'ADMIN');
  f.fake.problems.get('p1').status = 'PUBLISHED';
  await f.manage('waves/start', { waveId }, 400);
  assert.equal((await f.manage('state')).data.phase, 'ready');
  f.fake.problems.get('p1').status = 'CONTEST_RESERVED';
  await f.manage('waves/start', { waveId });
});

test('role isolation, scoped OJ ownership, live cases, single AC and first all-AC settlement', async (t) => {
  const f = await fixture(t);
  await f.call('board/state', { status: 401 });
  await f.call('access/manage', { body: { password: adminSecret }, referer: 'https://different.example', status: 403 });
  await f.manage('bind', { team: 'a', account: 'uid-a', password: 'fixture' });
  await f.manage('bind', { team: 'b', account: 'uid-a', password: 'fixture' }, 409);
  await f.manage('bind', { team: 'b', account: 'uid-b', password: 'fixture' });
  const { cookie: a, token } = await f.activate('a');
  const { cookie: b } = await f.activate('b');
  const { cookie: board } = await f.activate('board');
  await f.call('access/redeem', { body: { role: 'b', token }, status: 401 });
  await f.call('b/state', { cookie: a, status: 401 });
  await f.call('manage/state', { cookie: board, status: 401 });
  await f.call('board/submit', { cookie: board, body: {}, status: 404 });
  const { data: catalog } = await f.manage('catalog');
  assert.equal(catalog.items.length, 2);
  await f.manage('pool', { problemIds: ['p1', 'remote'] }, 400);
  assert.equal((await f.manage('state')).data.pool.length, 0);
  await f.manage('pool', { problemIds: ['p1', 'p1', 'p2'] });
  await f.manage('waves/prepare', { size: 3 }, 400);
  const wave = await f.begin();
  const { data: aState } = await f.call('a/state', { cookie: a });
  const { data: bState } = await f.call('b/state', { cookie: b });
  assert.deepEqual(aState.problems, bState.problems);
  assert.ok(!JSON.stringify(aState).includes(privateOutput));
  assert.equal(new Set(aState.problems.map((item) => item.id)).size, 2);
  await f.submit('a', a, wave, 'off-list', { status: 400 });
  const first = await f.submit('a', a, wave, 'p1');
  const id = first.data.id;
  const repeat = await f.call('a/submit', { cookie: a, body: first.body });
  assert.equal(repeat.data.id, id);
  assert.equal(f.fake.posts, 1);
  const b1 = (await f.submit('b', b, wave, 'p1')).data.id;
  assert.equal(f.fake.verdicts.get(id).userId, 'uid-a');
  assert.equal(f.fake.verdicts.get(b1).userId, 'uid-b');
  assert.deepEqual(f.fake.submittedPaths, [
    { path: '/api/submissions/preview', user: 'uid-a' },
    { path: '/api/submissions/preview', user: 'uid-b' },
  ]);
  f.verdict(id, 'RUNNING', null, [{ caseIndex: 1, status: 'ACCEPTED', input: privateOutput }]);
  await f.poll();
  const { data: running } = await f.call('board/state', { cookie: board });
  const problemNumbers = aState.problems.map((problem) => problem.number);
  for (const side of Object.values(running.sides)) {
    assert.deepEqual(side.problems.map((problem) => problem.number), problemNumbers);
  }
  assert.deepEqual(running.sides.a.submissions[0].cases, [{ index: 1, accepted: true }]);
  assert.ok(!JSON.stringify(running).includes(privateOutput));
  f.verdict(id, 'ACCEPTED', f.now());
  f.verdict(b1, 'ACCEPTED', f.now());
  await f.poll();
  const duplicate = (await f.submit('a', a, wave, 'p1')).data.id;
  f.advance(10);
  f.verdict(duplicate, 'ACCEPTED', f.now());
  await f.poll();
  const { data: partial } = await f.call('board/state', { cookie: board });
  assert.equal(partial.phase, 'running');
  assert.equal(partial.winner, null);
  assert.equal(partial.sides.a.problems.find((item) => item.id === 'p1').firstAcceptedId, id);
  assert.equal(partial.sides.a.problems.filter((item) => item.state === 'accepted').length, 1);
  const a2 = (await f.submit('a', a, wave, 'p2')).data.id;
  const b2 = (await f.submit('b', b, wave, 'p2')).data.id;
  const firstFinish = f.now();
  f.advance(20);
  f.verdict(a2, 'ACCEPTED', f.now());
  await f.poll();
  assert.equal((await f.call('board/state', { cookie: board })).data.phase, 'running');
  f.verdict(b2, 'ACCEPTED', firstFinish);
  await f.poll(2);
  const { data: result } = await f.call('board/state', { cookie: board });
  assert.equal(result.phase, 'finished');
  assert.equal(result.winner, 'b');
  assert.equal(result.endedAt, firstFinish);
  assert.deepEqual(result.sides.b.problems.map((problem) => problem.number), problemNumbers);
  assert.equal(result.sides.a.problems.find((item) => item.id === 'p2').state, 'running');
  await f.restart();
  const { data: restored } = await f.call('board/state', { cookie: board });
  assert.equal(restored.winner, 'b');
  assert.deepEqual(restored.sides, result.sides);
});

test('each private link stays unique and reusable after restart, time passing and a team rebind', async (t) => {
  const f = await fixture(t);
  const { data: { links } } = await f.manage('state');
  const tokens = Object.values(links).map((url) => new URLSearchParams(new URL(url).hash.slice(1)).get('access'));
  assert.equal(new Set(tokens).size, 3);
  for (const token of tokens) assert.match(token, /^[a-f0-9]{64}$/);

  await f.manage('bind', { team: 'a', account: 'uid-a', password: 'fixture' });
  const a = await f.activate('a');
  const second = await f.call('access/redeem', { body: { role: 'a', token: a.token } });
  assert.notEqual(second.cookie, a.cookie);
  await f.manage('disconnect', { team: 'a' });
  assert.equal((await f.call('a/state', { cookie: a.cookie })).data.accountReady, false);
  await f.manage('bind', { team: 'a', account: 'replacement-a', password: 'fixture' });
  assert.equal((await f.call('a/state', { cookie: a.cookie })).data.accountReady, true);

  const legacy = '3c'.repeat(32);
  f.legacyLink('board', legacy);
  f.advance(31 * 60_000);
  await f.restart();
  assert.deepEqual((await f.manage('state')).data.links, links);
  const reopened = await f.activate('a');
  assert.equal(reopened.token, a.token);
  await f.call('a/state', { cookie: reopened.cookie });
  for (let i = 0; i < 2; i++) {
    const { cookie } = await f.call('access/redeem', { body: { role: 'board', token: legacy } });
    await f.call('board/state', { cookie });
  }
});

test('ambiguous receipts stay local, accounts rotate, and late judging targets only the original wave', async (t) => {
  const f = await fixture(t);
  await f.manage('bind', { team: 'a', account: 'uid-a', password: 'fixture' });
  await f.manage('bind', { team: 'b', account: 'uid-b', password: 'fixture' });
  await f.manage('pool', { problemIds: ['p1', 'p2'] });
  const { cookie: a } = await f.activate('a');
  const { cookie: b } = await f.activate('b');
  const { cookie: board } = await f.activate('board');
  const firstWave = await f.begin();
  const pending = (await f.submit('a', a, firstWave, 'p1')).data.id;
  f.fake.dropNext();
  const unknown = await f.submit('b', b, firstWave, 'p2');
  assert.equal(unknown.data.status, 'UNKNOWN');
  await f.call('b/submit', { cookie: b, body: unknown.body });
  assert.equal(f.fake.posts, 2);
  assert.equal((await f.call('board/state', { cookie: board })).data.sides.b.submissions.length, 0);
  const limited = await f.submit('b', b, firstWave, 'p1', { body: { sourceCode: 'cooldown' } });
  assert.equal(limited.data.status, 'REJECTED');
  assert.equal(limited.data.reason, '提交过于频繁');
  await f.manage('waves/void', { waveId: firstWave });
  assert.equal((await f.call('board/state', { cookie: board })).data.phase, 'idle');
  const secondWave = await f.begin();
  assert.notEqual(secondWave, firstWave);
  f.advance(901_000);
  f.verdict(pending, 'ACCEPTED', f.now());
  await f.poll(2);
  assert.deepEqual(f.fake.rotated, ['uid-a']);
  const { data: newBoard } = await f.call('board/state', { cookie: board });
  assert.equal(newBoard.winner, null);
  assert.ok(newBoard.sides.a.problems.every((item) => item.state === 'unsubmitted'));
  assert.equal(newBoard.sides.a.submissions.length, 0);
});

test('simultaneous wins break a tie by the decisive submission time and then ID', () => {
  const problems = [{ id: 'p1', label: '1' }];
  const a = { team: 'a', ojId: 'z', problemId: 'p1', status: 'ACCEPTED', createdAt: 10, judgedAt: 40 };
  const b = { ...a, team: 'b', ojId: 'a', createdAt: 20 };
  assert.equal(winnerFor(problems, [a, b]).team, 'a');
  assert.equal(winnerFor(problems, [a, { ...b, createdAt: 10 }]).team, 'b');
});
