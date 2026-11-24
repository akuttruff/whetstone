import { noReply, reachFetch } from './reach.ts'
import type { ChatMessage, Direction, Guide, Language, ModelOption, Problem, Progress, PublicSettings, Review, RunResult, Settings, Track } from '../types.ts'

/** The server answered with an error; status 0 when it gave no answer at all (see lib/reach.ts). */
export class ApiError extends Error {
  readonly status: number
  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  let res: Response
  try {
    res = await reachFetch(path, {
      ...init,
      headers: { ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...init.headers },
    })
  } catch (err) {
    if (!noReply(err)) throw err
    throw new ApiError("Can't reach Whetstone. Check that Tailscale is connected, then try again.", 0)
  }
  if (!res.ok) {
    let message = `HTTP ${res.status}`
    try {
      const body = (await res.json()) as { error?: string }
      if (body.error) message = body.error
    } catch { /* no body */ }
    throw new ApiError(message, res.status)
  }
  return (await res.json()) as T
}

const enc = encodeURIComponent

export interface ReviewEvent {
  type: 'delta' | 'done' | 'error'
  text?: string
  review?: Review
  message?: string
}

export interface ChatEvent {
  type: 'user' | 'delta' | 'done' | 'error'
  text?: string
  message?: ChatMessage | string
}

/** What a stream cut off before its end is reported as: the server stops writing when the page goes, so the answer is lost. */
export const CUT_OFF = 'The connection dropped before this finished, so it was lost. Try again.'

/**
 * Read a server-sent event stream, calling `onEvent` per `data:` frame.
 * Every stream ends with a `done` or an `error` event; one that stops
 * without either was cut off (a phone that slept, a network that changed),
 * and is reported as such rather than ending quietly with half an answer.
 */
async function readSse<T extends { type: string }>(res: Response, onEvent: (e: T) => void, signal?: AbortSignal): Promise<void> {
  if (!res.ok || !res.body) {
    let message = `HTTP ${res.status}`
    try { message = ((await res.json()) as { error?: string }).error ?? message } catch { /* no body */ }
    throw new ApiError(message, res.status)
  }
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let finished = false
  for (;;) {
    let chunk: ReadableStreamReadResult<Uint8Array>
    try {
      chunk = await reader.read()
    } catch (err) {
      // Stopped on purpose: the caller knows. Anything else is a dropped connection.
      if (signal?.aborted) throw err
      throw new ApiError(CUT_OFF, 0)
    }
    if (chunk.done) break
    buffer += decoder.decode(chunk.value, { stream: true })
    let at: number
    while ((at = buffer.indexOf('\n\n')) >= 0) {
      const frame = buffer.slice(0, at)
      buffer = buffer.slice(at + 2)
      const line = frame.split('\n').find((l) => l.startsWith('data:'))
      if (!line) continue
      let event: T
      try { event = JSON.parse(line.slice(5)) as T } catch { continue }
      if (event.type === 'done' || event.type === 'error') finished = true
      try { onEvent(event) } catch { /* a handler's own trouble is not the stream's */ }
    }
  }
  if (!finished && !signal?.aborted) throw new ApiError(CUT_OFF, 0)
}

export const api = {
  settings: () => request<PublicSettings>('/api/settings'),
  saveSettings: (patch: Partial<Settings>) => request<PublicSettings>('/api/settings', { method: 'PUT', body: JSON.stringify(patch) }),
  models: () => request<{ models: ModelOption[]; error: string | null }>('/api/models'),
  /** Which languages the server machine can run (Ruby and Java need their toolchains installed). */
  languages: () => request<Record<Language, boolean>>('/api/languages'),

  generated: () => request<Problem[]>('/api/problems'),
  deleteProblem: (id: string) => request<{ ok: true }>(`/api/problems/${enc(id)}`, { method: 'DELETE' }),

  draft: (id: string) => request<{ draft: { text: string; updatedAt: string } | null }>(`/api/drafts/${enc(id)}`),
  saveDraft: (id: string, text: string) => request<{ draft: { text: string; updatedAt: string } }>(`/api/drafts/${enc(id)}`, { method: 'PUT', body: JSON.stringify({ text }) }),
  deleteDraft: (id: string) => request<{ ok: true }>(`/api/drafts/${enc(id)}`, { method: 'DELETE' }),

  reviews: (id: string) => request<Review[]>(`/api/reviews?problem=${enc(id)}`),
  progress: () => request<Progress>('/api/progress'),

  guide: (id: string) => request<{ guide: Guide | null }>(`/api/guides/${enc(id)}`),
  writeGuide: (key: string, problem: Problem, answer: string, run: RunResult | null, language: Language) =>
    request<{ guide: Guide }>(`/api/guides/${enc(key)}`, { method: 'POST', body: JSON.stringify({ problem, answer, run, language }) }),
  revealGuide: (id: string, revealed: number) =>
    request<{ guide: Guide }>(`/api/guides/${enc(id)}`, { method: 'PUT', body: JSON.stringify({ revealed }) }),

  run: (code: string, tests: unknown[], language: Language) => request<RunResult>('/api/run', { method: 'POST', body: JSON.stringify({ code, tests, language }) }),

  variant: (problem: Problem, direction: Direction, steer = '', language: Language = 'typescript') =>
    request<{ problem: Problem; verified: { passed: number; total: number } | null }>('/api/variants', {
      method: 'POST',
      body: JSON.stringify({ problem, direction, request: steer, language }),
    }),

  /** Have the model write a generated problem in another language; saved only once its solution passes the tests. */
  port: (problem: Problem, language: Language) =>
    request<{ problem: Problem; verified: { passed: number; total: number } | null }>('/api/port', {
      method: 'POST',
      body: JSON.stringify({ problem, language }),
    }),

  /** Stream a review; resolves once the server has sent done or error, or the signal aborts. */
  async review(
    body: { problem: Problem; answer: string; run: RunResult | null; language: Language },
    onEvent: (e: ReviewEvent) => void,
    signal: AbortSignal,
  ): Promise<void> {
    const res = await fetch('/api/review', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal })
    await readSse(res, onEvent, signal)
  },

  chat: (id: string) => request<ChatMessage[]>(`/api/chat/${enc(id)}`),
  clearChat: (id: string) => request<{ ok: true }>(`/api/chat/${enc(id)}`, { method: 'DELETE' }),
  /** Ask a question in a thread (under a review, about the problem, or on a primer); streams the reply. */
  async ask(
    id: string,
    body: ({ problem: Problem; answer: string; run: RunResult | null; language: Language } | { primer: { track: Track; topic: string }; language: Language } | { about: true; problem: Problem; language: Language }) & { message: string },
    onEvent: (e: ChatEvent) => void,
    signal: AbortSignal,
  ): Promise<void> {
    const res = await fetch(`/api/chat/${enc(id)}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal })
    await readSse(res, onEvent, signal)
  },
}
