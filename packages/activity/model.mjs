import { randomInt } from 'node:crypto';

export const teams = ['a', 'b'];
export const participants = ['board', ...teams];
export const activeStatuses = new Set(['PENDING', 'QUEUING', 'COMPILING', 'RUNNING', 'JUDGING']);
export const terminalStatuses = new Set([
  'ACCEPTED', 'WRONG_ANSWER', 'TIME_LIMIT_EXCEEDED', 'MEMORY_LIMIT_EXCEEDED',
  'RUNTIME_ERROR', 'COMPILE_ERROR', 'OUTPUT_LIMIT_EXCEEDED', 'PRESENTATION_ERROR',
  'SYSTEM_ERROR', 'CANCELLED', 'REMOTE_ERROR',
]);

const verdictLabels = {
  WRONG_ANSWER: '答案错误', TIME_LIMIT_EXCEEDED: '时间超限', MEMORY_LIMIT_EXCEEDED: '内存超限',
  RUNTIME_ERROR: '运行错误', COMPILE_ERROR: '编译错误', OUTPUT_LIMIT_EXCEEDED: '输出超限',
  PRESENTATION_ERROR: '格式错误', SYSTEM_ERROR: '评测系统异常', CANCELLED: '评测已取消',
  REMOTE_ERROR: '评测错误',
};

export class HttpError extends Error {
  constructor(status, message, retryAfterMs = 0) {
    super(message);
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

export function drawProblems(problems, count) {
  if (!Number.isSafeInteger(count) || count < 1 || count > problems.length) {
    throw new HttpError(400, `每队人数必须是 1 至 ${problems.length} 的整数`);
  }
  const shuffled = [...problems];
  for (let i = 0; i < count; i++) {
    const pick = randomInt(i, shuffled.length);
    [shuffled[i], shuffled[pick]] = [shuffled[pick], shuffled[i]];
  }
  return shuffled.slice(0, count).map((problem, i) => ({ ...problem, label: String(i + 1) }));
}

const compareAccepted = (a, b) => a.judgedAt - b.judgedAt || a.createdAt - b.createdAt
  || (a.ojId < b.ojId ? -1 : Number(a.ojId > b.ojId));

export function scoreProblems(problems, submissions, cutoff = Infinity) {
  const groups = new Map(problems.map((problem) => [problem.id, []]));
  for (const row of submissions) {
    if (row.ojId && row.createdAt <= cutoff) groups.get(row.problemId)?.push(row);
  }
  return problems.map(({ id, label }) => {
    const attempts = groups.get(id);
    const finished = attempts.filter((row) => row.judgedAt !== null && row.judgedAt <= cutoff);
    const first = finished.filter((row) => row.status === 'ACCEPTED').sort(compareAccepted)[0];
    const state = first ? 'accepted' : finished.length ? 'failed' : attempts.length ? 'running' : 'unsubmitted';
    return { id, label, state, firstAcceptedId: first?.ojId ?? null };
  });
}

export function winnerFor(problems, submissions) {
  const finishers = teams.flatMap((team) => {
    const own = submissions.filter((row) => row.team === team);
    const firstIds = scoreProblems(problems, own).map((problem) => problem.firstAcceptedId);
    if (!firstIds.length || firstIds.some((id) => id === null)) return [];
    const accepted = new Set(firstIds);
    const last = own.filter((row) => accepted.has(row.ojId)).sort(compareAccepted).at(-1);
    return [{ ...last, team }];
  });
  return finishers.sort(compareAccepted)[0];
}

export function normaliseVerdict(data, now) {
  const known = terminalStatuses.has(data.status);
  const status = known || activeStatuses.has(data.status) ? data.status : 'RUNNING';
  const cases = Array.isArray(data.cases) ? data.cases.flatMap((item) => (
    Number.isSafeInteger(item?.caseIndex) && item.caseIndex >= 0 && typeof item.status === 'string'
      ? [{ index: item.caseIndex, accepted: item.status === 'ACCEPTED' }] : []
  )).sort((a, b) => a.index - b.index) : [];
  const createdAt = typeof data.createdAt === 'string' ? Date.parse(data.createdAt) : NaN;
  const judgedAt = typeof data.judgedAt === 'string' ? Date.parse(data.judgedAt) : NaN;
  // Only the OJ's durable AC timestamp qualifies a submission for scoring.
  if (status === 'ACCEPTED' && !Number.isFinite(judgedAt)) {
    return { status: 'RUNNING', reason: null, diagnostic: null, cases, judgedAt: null, createdAt };
  }
  return {
    status, reason: verdictLabels[status] ?? null,
    diagnostic: status === 'COMPILE_ERROR' && typeof data.compileMessage === 'string'
      ? data.compileMessage.slice(0, 2_000) : null,
    cases, judgedAt: known ? (Number.isFinite(judgedAt) ? judgedAt : now) : null, createdAt,
  };
}
