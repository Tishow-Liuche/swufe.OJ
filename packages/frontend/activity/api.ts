export const base = import.meta.env.BASE_URL

export class ApiError extends Error {
  constructor(public status: number, message: string) { super(message) }
}

export async function api<T>(path: string, body?: object, method = body ? 'POST' : 'GET'): Promise<T> {
  let response: Response
  try {
    response = await fetch(`${base}api/${path}`, {
      method, headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined, credentials: 'same-origin', signal: AbortSignal.timeout(30_000),
    })
  } catch { throw new ApiError(503, '活动服务连接暂时中断。') }
  const data = await response.json().catch(() => null)
  if (!response.ok || data === null) throw new ApiError(response.status, data?.message || '活动服务暂时不可用。')
  return data as T
}

export function errorText(error: unknown) { return error instanceof Error ? error.message : '操作失败，请重试。' }
