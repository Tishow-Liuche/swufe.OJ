export const teams = ['a', 'b'] as const
export type Team = typeof teams[number]
export type Participant = Team | 'board'
export type Role = Participant | 'manage'
export type Phase = 'idle' | 'ready' | 'running' | 'finished' | 'void'
export type TileState = 'unsubmitted' | 'running' | 'failed' | 'accepted'

export const rolePaths: Record<Role, string> = { manage: 'manage/', board: 'board/', a: 'team/a/', b: 'team/b/' }
export const roleNames: Record<Role, string> = { manage: '管理页', board: '展示大屏', a: 'A 队', b: 'B 队' }

export interface CommonState {
  waveId: string | null
  number: number | null
  phase: Phase
  serverNow: number
  startedAt: number | null
  endedAt: number | null
  winner: Team | null
}

export interface ProblemSummary { id: string; number: number; title: string }
export interface Problem extends ProblemSummary {
  label: string
  timeLimit: number
  memoryLimit: number
  languages: string[]
  description: string
  inputFormat: string
  outputFormat: string
  sampleInput: string
  sampleOutput: string
  hint: string
  dataRange: string
}

export interface Attempt {
  id: string
  label: string
  problemId: string
  status: string
  createdAt: number
  reason: string | null
  cases: Array<{ index: number; accepted: boolean }>
  diagnostic?: string | null
}

export interface ProblemStatus { id: string; number: number; label: string; state: TileState; firstAcceptedId: string | null }
export interface Side { problems: ProblemStatus[]; submissions: Attempt[] }
export interface BoardState extends CommonState { sides: Record<Team, Side> | null }
export interface ManagerState extends BoardState {
  pool: ProblemSummary[]
  problems: ProblemSummary[]
  accounts: Record<Team, { username: string | null; expired: boolean; error: string | null }>
  links: Record<Participant, string>
  settling: boolean
}

export interface TeamState extends CommonState {
  problems: Problem[]
  side: Side | null
  canSubmit: boolean
  accountReady: boolean
  ojOrigin: string
}

export interface Catalog { items: ProblemSummary[]; page: number; total: number; pageSize: number }
export interface Receipt { id: string | null; requestId: string; status: string; reason: string | null }

export function clockText(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  const minute = String(Math.floor(seconds / 60) % 60).padStart(2, '0')
  const second = String(seconds % 60).padStart(2, '0')
  return seconds >= 3600 ? `${Math.floor(seconds / 3600)}:${minute}:${second}` : `${minute}:${second}`
}

export function verdictText(row: Attempt) {
  if (row.status === 'ACCEPTED') return 'accepted'
  if (row.status === 'SENDING') return '正在发送'
  return row.reason || 'running'
}
