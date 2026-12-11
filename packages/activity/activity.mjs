import { createHash, randomUUID } from 'node:crypto';
import { HttpError, drawProblems, normaliseVerdict, scoreProblems, teams, terminalStatuses, winnerFor } from './model.mjs';
import { accountService, reservedProblem, reservedStatus, OjError } from './oj.mjs';
import { currentWave, getSubmissions, transaction } from './store.mjs';

const problemIdPattern = /^[a-zA-Z0-9_-]{1,128}$/;
const requestIdPattern = /^[a-zA-Z0-9_-]{16,80}$/;
const maxSourceBytes = 4 * 1024 * 1024;

function problemSummary(problem) {
  return { id: problem.id, number: problem.number, title: problem.title };
}

function receipt(row) {
  return { id: row.oj_id, requestId: row.request_id, status: row.status, reason: row.reason };
}

function assertContestRole(role, team) {
  if (role !== 'TEACHER' && role !== 'ADMIN') {
    throw new HttpError(403, `${team.toUpperCase()} 队需要绑定 OJ 教师或管理员账号。`);
  }
}

export function createActivity(db, oj, encryptionKey, { now = Date.now, pollIntervalMs = 1000 } = {}) {
  const accounts = accountService(db, oj, encryptionKey, now);
  const nextPoll = new Map();
  const pollFailures = new Map();
  let verification;
  let polling = false;

  function assertWave(id, phases) {
    const wave = currentWave(db);
    if (!wave || wave.id !== id || !phases.includes(wave.phase)) {
      throw new HttpError(409, '波次状态已改变，请刷新后重试。');
    }
    return wave;
  }

  function poolProblems() {
    return db.prepare('SELECT problem FROM pool ORDER BY rowid').all()
      .map((row) => JSON.parse(row.problem))
      .filter((problem) => problem.status === reservedStatus);
  }

  function boundAccounts() {
    return teams.filter((team) => accounts.ready(team)).map((team) => accounts.get(team));
  }

  async function withCatalogAccount(read) {
    const candidates = boundAccounts();
    if (!candidates.length) throw new HttpError(409, '请先绑定至少一个 OJ 教师或管理员账号以访问比赛预备题库。');
    let failure;
    for (const account of candidates) {
      try {
        return await read(account);
      } catch (error) {
        if (!(error instanceof HttpError) || ![401, 403, 409].includes(error.status)) throw error;
        failure = error;
      }
    }
    if (failure?.status === 409) throw failure;
    throw new HttpError(403, '当前绑定的 OJ 账号无法访问比赛预备题库。请确认教师或管理员权限。');
  }

  async function fetchProblems(ids, account) {
    const problems = [];
    for (let i = 0; i < ids.length; i += 4) {
      const batch = await Promise.all(ids.slice(i, i + 4).map(async (id) => {
        const { data } = await accounts.request(account.team, account.user_id,
          `/api/problems/mine/created/${encodeURIComponent(id)}`);
        const problem = reservedProblem(data);
        if (problem.id !== id) throw new HttpError(502, 'OJ 返回的题目与请求不符。');
        if (!problem.languages.length) throw new HttpError(400, `题目「${problem.title}」没有可用的提交语言。`);
        return problem;
      }));
      problems.push(...batch);
    }
    return problems;
  }

  function freezeIfReady(wave) {
    if (!wave || wave.phase !== 'running') {
      verification = undefined;
      return;
    }
    const submissions = getSubmissions(db, wave.id);
    const winning = winnerFor(wave.problems, submissions);
    if (!winning) {
      verification = undefined;
      return;
    }
    // A second read of any still-pending verdicts lets both teams compete on OJ timestamps.
    verification = verification?.waveId === wave.id ? verification : { waveId: wave.id, after: now() };
    const unverified = submissions.some((row) => row.status === 'SENDING'
      || (row.ojId && row.judgedAt === null && row.checkedAt <= verification.after));
    if (unverified) return;
    const scores = Object.fromEntries(teams.map((team) => [team,
      scoreProblems(wave.problems, submissions.filter((row) => row.team === team), winning.judgedAt)]));
    db.prepare(`UPDATE waves SET phase = 'finished', ended_at = ?, winner = ?, frozen = ?
      WHERE id = ? AND phase = 'running'`)
      .run(Math.max(winning.judgedAt, wave.started_at), winning.team, JSON.stringify(scores), wave.id);
    verification = undefined;
  }

  async function pollTeam(team) {
    if ((nextPoll.get(team) ?? 0) > now()) return;
    const row = db.prepare(`SELECT s.* FROM submissions s JOIN accounts a ON a.team = s.team AND a.user_id = s.user_id
      WHERE s.team = ? AND s.oj_id IS NOT NULL AND s.judged_at IS NULL AND a.expired = 0
      ORDER BY s.checked_at ASC, s.created_at ASC LIMIT 1`).get(team);
    if (!row) return;
    const checkedAt = now();
    nextPoll.set(team, checkedAt + pollIntervalMs);
    try {
      const { data } = await accounts.request(team, row.user_id, `/api/submissions/${encodeURIComponent(row.oj_id)}`);
      if (data?.id !== row.oj_id || data.problemId !== row.problem_id
        || (data.userId ?? data.user?.id) !== row.user_id) {
        throw new HttpError(502, 'OJ 返回的提交与活动记录不符。');
      }
      const verdict = normaliseVerdict(data, checkedAt);
      db.prepare(`UPDATE submissions SET status = ?, created_at = ?, judged_at = ?, checked_at = ?,
        cases = ?, reason = ?, diagnostic = ? WHERE oj_id = ? AND judged_at IS NULL`).run(
        verdict.status, Number.isFinite(verdict.createdAt) ? verdict.createdAt : row.created_at,
        verdict.judgedAt, checkedAt, JSON.stringify(verdict.cases), verdict.reason, verdict.diagnostic, row.oj_id,
      );
      pollFailures.delete(team);
    } catch (error) {
      if (error instanceof OjError && error.status === 404) {
        db.prepare('UPDATE submissions SET status = ?, reason = ?, judged_at = ?, checked_at = ? WHERE oj_id = ? AND judged_at IS NULL')
          .run('SYSTEM_ERROR', 'OJ 提交记录已不可用', checkedAt, checkedAt, row.oj_id);
        return;
      }
      const retries = (pollFailures.get(team)?.retries ?? 0) + 1;
      pollFailures.set(team, { retries, message: error instanceof HttpError ? error.message : '无法读取评测结果。' });
      const backoff = Math.max(error.retryAfterMs || 0, Math.min(2 ** Math.min(retries, 6) * 1000, 60_000));
      nextPoll.set(team, now() + backoff);
    }
  }

  function side(wave, submissions, team, includeOwnDetails) {
    const own = submissions.filter((row) => row.team === team);
    const problems = wave.frozen?.[team] ?? scoreProblems(wave.problems, own);
    const firstIds = new Set(problems.map((problem) => problem.firstAcceptedId).filter(Boolean));
    const recent = own.filter((row) => includeOwnDetails || row.ojId);
    // Keep the most recent queue and any in-flight or first-AC rows needed by the animation.
    const queue = recent.filter((row, i) => i < 8 || firstIds.has(row.ojId)
      || (row.ojId && row.judgedAt === null) || (includeOwnDetails && row.status === 'SENDING'));
    const byId = new Map(wave.problems.map((problem) => [problem.id, problem]));
    return {
      problems: problems.map((score) => ({ ...score, number: byId.get(score.id).number })),
      submissions: queue.map((row) => ({
        id: row.ojId ?? row.requestId, label: byId.get(row.problemId).label, problemId: row.problemId,
        status: row.status, createdAt: row.createdAt, reason: row.reason, cases: row.cases,
        ...(includeOwnDetails ? { diagnostic: row.diagnostic } : {}),
      })),
    };
  }

  return {
    accounts,
    async poll() {
      if (polling) return;
      polling = true;
      try {
        await Promise.all(teams.map(pollTeam));
        freezeIfReady(currentWave(db));
      } finally {
        polling = false;
      }
    },
    state(role) {
      const wave = currentWave(db);
      const visible = wave && ['running', 'finished'].includes(wave.phase);
      const snapshot = {
        waveId: role === 'manage' || visible ? wave?.id ?? null : null,
        number: role === 'manage' || visible ? wave?.sequence ?? null : null,
        phase: role === 'manage' || visible ? wave?.phase ?? 'idle' : 'idle',
        serverNow: now(), startedAt: visible ? wave.started_at : null, endedAt: visible ? wave.ended_at : null,
        winner: visible ? wave.winner : null,
      };
      const submissions = visible ? getSubmissions(db, wave.id) : [];
      if (role === 'manage') {
        return {
          ...snapshot,
          pool: poolProblems().map(problemSummary),
          problems: wave?.problems.map(problemSummary) ?? [],
          accounts: Object.fromEntries(teams.map((team) => {
            const account = accounts.get(team);
            return [team, { username: account?.username ?? null, expired: Boolean(account?.expired), error: pollFailures.get(team)?.message ?? null }];
          })),
          sides: visible ? Object.fromEntries(teams.map((team) => [team, side(wave, submissions, team, false)])) : null,
          settling: verification?.waveId === wave?.id && Boolean(wave),
        };
      }
      if (role === 'board') return {
        ...snapshot, sides: visible ? Object.fromEntries(teams.map((team) => [team, side(wave, submissions, team, false)])) : null,
      };
      return {
        ...snapshot, problems: visible ? wave.problems : [],
        side: visible ? side(wave, submissions, role, true) : null,
        canSubmit: Boolean(wave?.phase === 'running' && verification?.waveId !== wave.id && accounts.ready(role)),
        accountReady: accounts.ready(role),
      };
    },
    async catalog({ keyword, page }) {
      const params = new URLSearchParams({ status: reservedStatus, page: String(page), pageSize: '20' });
      if (keyword) params.set('keyword', keyword);
      const { data } = await withCatalogAccount(({ team, user_id }) => (
        accounts.request(team, user_id, `/api/problems/mine/created?${params}`)
      ));
      if (!Array.isArray(data?.items)) throw new HttpError(502, 'OJ 题库响应不可用。');
      return {
        items: data.items.filter((item) => item.source === 'LOCAL' && item.status === reservedStatus
          && (!item.sourceInfo?.platform || item.sourceInfo.platform === 'LOCAL'))
          .map(({ id, problemNo, title }) => ({ id, number: problemNo, title })),
        total: data.total, page, pageSize: 20,
      };
    },
    async importProblems(ids) {
      if (!Array.isArray(ids) || !ids.length || ids.some((id) => typeof id !== 'string' || !problemIdPattern.test(id))) {
        throw new HttpError(400, '请选择有效的 OJ 题目。');
      }
      const existing = new Set(poolProblems().map((problem) => problem.id));
      const missing = [...new Set(ids)].filter((id) => !existing.has(id));
      if (missing.length > 80) throw new HttpError(400, '单次最多可导入 80 道题。');
      if (!missing.length) return;
      const problems = await withCatalogAccount((account) => fetchProblems(missing, account));
      transaction(db, () => {
        const insert = db.prepare('INSERT INTO pool (id, problem) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET problem = excluded.problem');
        for (const problem of problems) insert.run(problem.id, JSON.stringify(problem));
      });
    },
    removeProblem(id) {
      db.prepare('DELETE FROM pool WHERE id = ?').run(id);
    },
    prepare(size) {
      if (currentWave(db)?.phase === 'running') throw new HttpError(409, '请先结束或作废正在进行的波次。');
      const problems = drawProblems(poolProblems(), size);
      db.prepare(`INSERT INTO waves (id, phase, problems) VALUES (?, 'ready', ?)`)
        .run(randomUUID(), JSON.stringify(problems));
    },
    async start(waveId) {
      const wave = assertWave(waveId, ['ready']);
      const bound = boundAccounts();
      if (bound.length !== teams.length) throw new HttpError(409, '请先绑定两个可用的 OJ 教师或管理员账号。');
      await Promise.all(bound.map(async ({ team, user_id }) => {
        const { data } = await accounts.request(team, user_id, '/api/auth/me');
        if (data?.id !== user_id) throw new HttpError(502, 'OJ 返回的身份与队伍账号不符。');
        assertContestRole(data.role, team);
      }));
      const updated = await fetchProblems(wave.problems.map(({ id }) => id), bound[0]);
      assertWave(waveId, ['ready']);
      if (bound.some(({ team, generation }) => !accounts.ready(team) || accounts.get(team)?.generation !== generation)) {
        throw new HttpError(409, '队伍账号状态已改变，请重新确认。');
      }
      const problems = updated.map((problem, i) => ({ ...problem, label: wave.problems[i].label }));
      db.prepare(`UPDATE waves SET phase = 'running', problems = ?, started_at = ? WHERE id = ?`)
        .run(JSON.stringify(problems), now(), waveId);
    },
    voidWave(waveId) {
      assertWave(waveId, ['ready', 'running']);
      db.prepare(`UPDATE waves SET phase = 'void', ended_at = ? WHERE id = ?`).run(now(), waveId);
      verification = undefined;
    },
    async bind(team, account, password) {
      await accounts.bind(team, account, password, ({ id: userId, role }, old) => {
        assertContestRole(role, team);
        const other = accounts.get(team === 'a' ? 'b' : 'a');
        if (other?.user_id === userId) throw new HttpError(409, '两队需要使用不同的 OJ 账号。');
        if (old && old.user_id !== userId) {
          const pending = db.prepare(`SELECT 1 FROM submissions WHERE team = ? AND user_id = ?
            AND ((oj_id IS NOT NULL AND judged_at IS NULL) OR status = 'SENDING') LIMIT 1`).get(team, old.user_id);
          if (currentWave(db)?.phase === 'running' || pending) {
            throw new HttpError(409, '该队仍有进行中的波次或评测。可以重新绑定同一个账号。');
          }
        }
      });
      nextPoll.delete(team);
      pollFailures.delete(team);
    },
    async disconnect(team) {
      await accounts.disconnect(team, () => {
        if (currentWave(db)?.phase === 'running') throw new HttpError(409, '请先结束或作废本波再解除绑定。');
      });
    },
    async submit(team, { waveId, problemId, language, sourceCode, requestId }) {
      if (typeof waveId !== 'string' || typeof problemId !== 'string' || typeof language !== 'string'
        || typeof requestId !== 'string' || !requestIdPattern.test(requestId)
        || typeof sourceCode !== 'string' || !sourceCode.trim()) throw new HttpError(400, '提交参数或代码无效。');
      if (Buffer.byteLength(sourceCode, 'utf8') > maxSourceBytes) throw new HttpError(413, '源代码超过 4 MiB 上限。');
      const fingerprint = createHash('sha256').update(JSON.stringify([problemId, language, sourceCode])).digest('hex');
      const find = db.prepare('SELECT * FROM submissions WHERE wave_id = ? AND team = ? AND request_id = ?');
      const previous = find.get(waveId, team, requestId);
      if (previous) {
        if (previous.fingerprint !== fingerprint) throw new HttpError(409, '此提交编号已被使用。');
        return receipt(previous);
      }
      const wave = assertWave(waveId, ['running']);
      if (verification?.waveId === waveId) throw new HttpError(409, '本波正在结算。');
      const problem = wave.problems.find((item) => item.id === problemId);
      if (!problem || !problem.languages.includes(language)) throw new HttpError(400, '题目或提交语言不属于本波。');
      if (!accounts.ready(team)) throw new HttpError(409, '请在管理页确认该队的 OJ 账号绑定。');
      if (db.prepare(`SELECT 1 FROM submissions WHERE team = ? AND status = 'SENDING' LIMIT 1`).get(team)) {
        throw new HttpError(409, '上一次提交正在发送，请稍候。');
      }
      const { user_id: userId } = accounts.get(team);
      db.prepare(`INSERT INTO submissions (wave_id, team, request_id, problem_id, user_id, fingerprint, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, 'SENDING', ?)`)
        .run(waveId, team, requestId, problemId, userId, fingerprint, now());
      let result;
      try {
        const path = problem.status === reservedStatus ? '/api/submissions/preview' : '/api/submissions';
        result = (await accounts.request(team, userId, path, { problemId, language, sourceCode })).data;
        if (!result || typeof result.id !== 'string' || !problemIdPattern.test(result.id) || result.mode !== 'LOCAL') {
          throw new HttpError(502, 'OJ 未返回有效的本地提交编号。');
        }
      } catch (error) {
        const rejected = error instanceof HttpError && error.status >= 400 && error.status < 500;
        db.prepare('UPDATE submissions SET status = ?, reason = ? WHERE wave_id = ? AND team = ? AND request_id = ?')
          .run(rejected ? 'REJECTED' : 'UNKNOWN', rejected ? error.message : 'OJ 未确认这次提交，请检查后重新提交。', waveId, team, requestId);
        return receipt(find.get(waveId, team, requestId));
      }
      db.prepare(`UPDATE submissions SET oj_id = ?, status = ? WHERE wave_id = ? AND team = ? AND request_id = ?`)
        .run(result.id, terminalStatuses.has(result.status) ? 'PENDING' : 'QUEUING', waveId, team, requestId);
      return receipt(find.get(waveId, team, requestId));
    },
  };
}
