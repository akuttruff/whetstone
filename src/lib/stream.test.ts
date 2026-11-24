import { afterEach, describe, expect, it, vi } from 'vitest'
import { api, CUT_OFF } from './api.ts'
import type { ChatEvent } from './api.ts'

/** A response whose body is these chunks, then (if `breaks`) a network failure instead of an end. */
function streamOf(chunks: string[], breaks = false): Response {
  const enc = new TextEncoder()
  let i = 0
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      if (i < chunks.length) c.enqueue(enc.encode(chunks[i++]!))
      else if (breaks) c.error(new TypeError('network connection was lost'))
      else c.close()
    },
  })
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
}

const frame = (e: unknown): string => `data: ${JSON.stringify(e)}\n\n`
const problem = { id: 'p' } as never

afterEach(() => { vi.unstubAllGlobals() })

describe('streamed answers', () => {
  it('passes the events on and finishes quietly when the stream ends with done', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => streamOf([': ping\n\n', frame({ type: 'delta', text: 'Hi' }), frame({ type: 'done', message: 'x' })])))
    const seen: ChatEvent[] = []
    await api.ask('p', { about: true, problem, language: 'typescript', message: 'q' }, (e) => seen.push(e), new AbortController().signal)
    expect(seen.map((e) => e.type)).toEqual(['delta', 'done'])
  })

  it('says the answer was cut off when the stream ends without done or error', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => streamOf([frame({ type: 'delta', text: 'Half an ans' })])))
    await expect(api.ask('p', { about: true, problem, language: 'typescript', message: 'q' }, () => {}, new AbortController().signal)).rejects.toThrow(CUT_OFF)
  })

  it('says so when the connection breaks mid-answer', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => streamOf([frame({ type: 'delta', text: 'Half' })], true)))
    await expect(api.review({ problem, answer: '', run: null, language: 'typescript' }, () => {}, new AbortController().signal)).rejects.toThrow(CUT_OFF)
  })

  it('is quiet about a stream stopped on purpose', async () => {
    const ac = new AbortController()
    vi.stubGlobal('fetch', vi.fn(async () => streamOf([frame({ type: 'delta', text: 'Half' })])))
    ac.abort()
    await expect(api.ask('p', { about: true, problem, language: 'typescript', message: 'q' }, () => {}, ac.signal)).resolves.toBeUndefined()
  })
})
