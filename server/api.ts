import path from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Plugin } from 'vite'
import { Store, ValidationError } from './store.ts'
import { HealthCheck } from './health.ts'
import { LlmError, chatJson, chatStream, listModels } from './llm.ts'
import { ModelMemory, TooBigError } from './lm-memory.ts'
import { CHAT_HISTORY, CHAT_MAX_TOKENS, GUIDE_MAX_TOKENS, PORT_MAX_TOKENS, REQUEST_MAX_CHARS, REVIEW_MAX_TOKENS, THINKING_EXTRA_TOKENS, chatPrompt, aboutPrompt, aboutThreadId, primerChatPrompt, VARIANT_MAX_TOKENS, guideFromModel, guidePrompt, parseVerdict, portFromModel, portPrompt, reviewPrompt, validateProblem, variantFromModel, variantPrompt } from './prompts.ts'
import { runTests, sweepRuns } from './runner.ts'
import { availability } from './langs.ts'
import { DIRECTIONS, LANGUAGES, LANGUAGE_LABEL, TRACKS, isCode, langFor, portFor, workKey } from '../src/types.ts'
import { BUILTIN_PROBLEMS } from '../src/data/index.ts'
import { primerFor } from '../src/data/primers.ts'
import type { Direction, Language, Problem, RunResult, TestCase } from '../src/types.ts'

type Middleware = (req: IncomingMessage, res: ServerResponse, next: () => void) => void


/**
 * A comment line on a streaming answer every 15 s while the model is quiet
 * (reading a long prompt, or thinking): a connection with nothing on it for
 * long enough can be closed along the way (a proxy, a phone's network), and
 * that would cut the answer off.
 */
const HEARTBEAT_MS = 15_000
function heartbeat(res: import('node:http').ServerResponse): ReturnType<typeof setInterval> {
  return setInterval(() => { try { res.write(': ping\n\n') } catch { /* gone */ } }, HEARTBEAT_MS)
}

export interface ApiOptions {
  dir?: string
  fetchImpl?: typeof fetch
  /** Where test runs get their scratch directories (defaults to <dir>/runs). */
  runDir?: string
}

function json(res: ServerResponse, code: number, body: unknown): void {
  res.statusCode = code
  res.setHeader('Content-Type', 'application/json')
  res.setHeader('Cache-Control', 'no-store')
  res.end(JSON.stringify(body))
}

function readBody(req: IncomingMessage, limit = 2_000_000): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let body = ''
    req.on('data', (chunk: Buffer | string) => {
      body += chunk
      if (body.length > limit) {
        req.destroy()
        reject(new ValidationError('request too large'))
      }
    })
    req.on('end', () => {
      if (!body) return resolve({})
      try { resolve(JSON.parse(body)) } catch { reject(new ValidationError('invalid JSON')) }
    })
    req.on('error', reject)
  })
}

/**
 * A state-changing request must come from this app's own page: the server
 * runs code and talks to the model, so a page you happened to visit on the
 * same network must not be able to drive it.
 */
function sameOrigin(req: IncomingMessage): boolean {
  const method = (req.method || 'GET').toUpperCase()
  if (method === 'GET' || method === 'HEAD') return true
  const origin = req.headers.origin
  if (!origin) return true // curl and scripts send none
  try {
    return new URL(origin).host === req.headers.host
  } catch {
    return false
  }
}

const FALLBACK = { track: 'coding', topic: 'Generated', pattern: 'Generated', difficulty: 'medium' } as const

/** The problem a request is about, as sent by the client (built-in ones are not in the database). */
function problemFromBody(v: unknown): Problem {
  return validateProblem(v, FALLBACK)
}

/** The language a request is about; TypeScript when absent (clients from before the toggle). */
function languageFromBody(v: unknown): Language {
  if (v === undefined || v === null) return 'typescript'
  const l = LANGUAGES.find((x) => x.id === v)
  if (!l) throw new ValidationError('unknown language')
  return l.id
}

export function createApi(options: ApiOptions = {}) {
  const store = new Store({ dir: options.dir })
  const fetchImpl = options.fetchImpl ?? fetch
  /** A completion budget with room for thinking when that setting is on. */
  const budget = (base: number): number => base + (store.getSettings().thinking ? THINKING_EXTRA_TOKENS : 0)
  const runDir = options.runDir ?? path.join(options.dir ?? path.resolve(process.cwd(), '.data'), 'runs')
  // Scratch directories a previous server left behind when it stopped mid-run.
  sweepRuns(runDir)
  /** Reviews and tutor replies being streamed right now: what a restart would cut off. */
  let streaming = 0
  /** `GET /api/health`: the process, its data file, the model server and the language runtimes. */
  const health = new HealthCheck({
    app: 'whetstone',
    dataFile: path.join(options.dir ?? path.resolve(process.cwd(), '.data'), 'whetstone.sqlite'),
    busy: () => ({ streams: streaming }),
    deps: {
      model: () => listModels(store.getSettings(), fetchImpl),
      ruby: async () => { if (!availability().ruby) throw new Error('not installed') },
      java: async () => { if (!availability().java) throw new Error('not installed') },
      rust: async () => { if (!availability().rust) throw new Error('not installed') },
    },
  })

  // Which models LM Studio holds in memory, for ejecting and loading them from Settings.
  const memory = new ModelMemory(() => {
    const st = store.getSettings()
    return { base: st.baseUrl.replace(/\/v1$/, ''), token: st.apiKey, fetchImpl }
  })

  const route = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url || '/', 'http://local')
    const p = url.pathname.replace(/\/+$/, '')
    const method = req.method || 'GET'
    let m: RegExpExecArray | null

    if (p === '/api/settings') {
      if (method === 'GET') return json(res, 200, store.getPublicSettings())
      if (method === 'PUT') return json(res, 200, store.setSettings(await readBody(req)))
    }

    if (p === '/api/health' && method === 'GET') return json(res, 200, await health.report())

    if (p === '/api/models' && method === 'GET') {
      try {
        return json(res, 200, { models: await listModels(store.getSettings(), fetchImpl), error: null })
      } catch (err) {
        return json(res, 200, { models: [], error: (err as Error).message })
      }
    }

    if (p === '/api/lm-memory' && method === 'GET') {
      try {
        return json(res, 200, { ...(await memory.report()), error: null })
      } catch (err) {
        return json(res, 200, { models: [], totalBytes: 0, budgetBytes: 0, usedBytes: 0, errors: {}, error: (err as Error).message })
      }
    }
    if ((m = /^\/api\/lm-memory\/(load|eject)$/.exec(p)) && method === 'POST') {
      const { model, force } = await readBody(req) as { model?: unknown; force?: unknown }
      if (typeof model !== 'string' || !model) return json(res, 400, { error: 'say which model' })
      try {
        if (m[1] === 'eject') await memory.eject(model)
        else await memory.load(model, { force: force === true })
      } catch (err) {
        return json(res, err instanceof TooBigError ? 409 : 400, { error: (err as Error).message, tooBig: err instanceof TooBigError })
      }
      return json(res, 200, { ...(await memory.report()), error: null })
    }

    if (p === '/api/languages' && method === 'GET') return json(res, 200, availability())

    if (p === '/api/problems' && method === 'GET') return json(res, 200, store.listProblems())
    if ((m = /^\/api\/problems\/([^/]+)$/.exec(p)) && method === 'DELETE') {
      store.deleteProblem(decodeURIComponent(m[1]!))
      return json(res, 200, { ok: true })
    }

    if ((m = /^\/api\/drafts\/([^/]+)$/.exec(p))) {
      const id = decodeURIComponent(m[1]!)
      if (method === 'GET') return json(res, 200, { draft: store.getDraft(id) })
      if (method === 'PUT') {
        const { text } = (await readBody(req)) as { text?: unknown }
        return json(res, 200, { draft: store.setDraft(id, text) })
      }
      if (method === 'DELETE') {
        store.deleteDraft(id)
        return json(res, 200, { ok: true })
      }
    }

    if (p === '/api/reviews' && method === 'GET') {
      const id = url.searchParams.get('problem') || ''
      if (!id) throw new ValidationError('problem is required')
      return json(res, 200, store.listReviews(id))
    }
    if (p === '/api/progress' && method === 'GET') return json(res, 200, store.progress())

    // Run a draft against the problem's tests. The client sends both: built-in
    // problems live in the bundle, not the database.
    if (p === '/api/run' && method === 'POST') {
      const body = (await readBody(req)) as { code?: unknown; tests?: unknown; language?: unknown }
      const tests = Array.isArray(body.tests) ? (body.tests as TestCase[]).filter((t) => t && (typeof t.call === 'string' || (typeof t.fn === 'string' && Array.isArray(t.args)))).slice(0, 20) : []
      if (typeof body.code !== 'string') throw new ValidationError('code is required')
      return json(res, 200, await runTests(body.code, tests, { dir: runDir, language: languageFromBody(body.language) }))
    }

    // A model review, streamed as server-sent events: {type:'delta'} pieces,
    // then {type:'done', review} once it is saved, or {type:'error'}.
    if (p === '/api/review' && method === 'POST') {
      const body = (await readBody(req)) as { problem?: unknown; answer?: unknown; run?: unknown; language?: unknown }
      const problem = problemFromBody(body.problem)
      const language = langFor(problem, languageFromBody(body.language))
      const answer = typeof body.answer === 'string' ? body.answer.slice(0, 60_000) : ''
      const run = body.run && typeof body.run === 'object' ? (body.run as RunResult) : null
      const settings = store.getSettings()
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' })
      const send = (event: unknown): void => { res.write(`data: ${JSON.stringify(event)}\n\n`) }
      const ac = new AbortController()
      // The request body is already read, so its 'close' has come and gone;
      // the response closing before it finished is what a disconnect looks like.
      res.on('close', () => { if (!res.writableFinished) ac.abort() })
      const keepAlive = heartbeat(res)
      streaming++
      try {
        const { system, user } = reviewPrompt(problem, answer, run, language)
        const { text, model } = await chatStream(
          settings,
          { system, user, maxTokens: budget(REVIEW_MAX_TOKENS), temperature: 0.3, signal: ac.signal },
          (delta) => send({ type: 'delta', text: delta }),
          fetchImpl,
        )
        // Thinking can use up the whole budget and leave nothing to show: not a review worth saving.
        if (!text.trim()) throw new LlmError('The model returned no review (its thinking may have used up the token budget). Try again.')
        const verdict = parseVerdict(text)
        const review = store.addReview({
          problemId: workKey(problem, language), track: problem.track, topic: problem.topic, pattern: problem.pattern,
          score: verdict.score, correct: verdict.correct, focus: verdict.focus, text: verdict.text, model,
        })
        send({ type: 'done', review })
      } catch (err) {
        if (!ac.signal.aborted) send({ type: 'error', message: (err as Error).message })
      } finally {
        clearInterval(keepAlive)
        streaming--
      }
      res.end()
      return
    }

    // An easier, similar (same level, for repetition) or harder problem on
    // the same pattern, written by the model and, for code, checked: its own
    // solution must pass the tests it wrote. The model is told which titles
    // already exist on the pattern so repeated drills do not converge.
    if (p === '/api/variants' && method === 'POST') {
      const body = (await readBody(req)) as { problem?: unknown; direction?: unknown; request?: unknown; language?: unknown }
      const parent = problemFromBody(body.problem)
      const language = langFor(parent, languageFromBody(body.language))
      const direction: Direction = DIRECTIONS.find((d) => d === body.direction) ?? 'easier'
      if (body.request !== undefined && typeof body.request !== 'string') throw new ValidationError('request must be a string')
      const request = (body.request ?? '').trim()
      if (request.length > REQUEST_MAX_CHARS) throw new ValidationError(`request is too long (max ${REQUEST_MAX_CHARS} characters)`)
      const settings = store.getSettings()
      const all = [...BUILTIN_PROBLEMS, ...store.listProblems()]
      const avoid = all
        .filter((q) => q.id !== parent.id && q.track === parent.track && q.pattern === parent.pattern)
        .map((q) => q.title)
      // The pattern vocabulary of this track, so a harder variant that moves
      // to another technique names it the way the technique catalogue does.
      const known = [...new Set(all.filter((q) => q.track === parent.track).map((q) => q.pattern))]
      const { system, user, schema } = variantPrompt(parent, direction, avoid, request, known, language)
      const { data } = await chatJson<unknown>(settings, { system, user, maxTokens: budget(VARIANT_MAX_TOKENS), temperature: 0.7, signal: AbortSignal.timeout(600_000) }, schema, fetchImpl)
      let problem = variantFromModel(data, parent, direction, (id) => store.hasProblem(id), request, known, language)
      let verified: { passed: number; total: number } | null = null
      if (isCode(problem) && problem.tests.length > 0) {
        const port = portFor(problem, language)
        const run = await runTests(port?.solution ?? '', problem.tests, { dir: runDir, language })
        verified = { passed: run.passed, total: problem.tests.length }
        if (run.error) problem = { ...problem, tests: [] }
        else problem = { ...problem, tests: problem.tests.filter((_, i) => run.results[i]?.pass) }
      }
      return json(res, 201, { problem: store.addProblem(problem), verified })
    }

    // The same generated problem in another language: the model writes the
    // starter and solution, the solution must pass every test in that
    // language, and only then is the port saved. Built-in problems are
    // ported by hand in src/data, so this is for variants.
    if (p === '/api/port' && method === 'POST') {
      const body = (await readBody(req)) as { problem?: unknown; language?: unknown }
      const problem = problemFromBody(body.problem)
      const language = languageFromBody(body.language)
      if (!isCode(problem)) throw new ValidationError('only code problems have ports')
      if (!store.hasProblem(problem.id)) throw new ValidationError('built-in problems are ported by hand; this is for generated ones')
      if (portFor(problem, language)) throw new ValidationError(`already available in ${LANGUAGE_LABEL[language]}`)
      const { system, user, schema } = portPrompt(problem, language)
      const { data } = await chatJson<unknown>(store.getSettings(), { system, user, maxTokens: budget(PORT_MAX_TOKENS), temperature: 0.3, signal: AbortSignal.timeout(600_000) }, schema, fetchImpl)
      const port = portFromModel(data)
      const run = problem.tests.length > 0 ? await runTests(port.solution, problem.tests, { dir: runDir, language }) : null
      if (run && !run.ok) {
        const why = run.error ?? run.results.filter((r) => !r.pass).map((r) => `${r.name}: expected ${r.expected}, got ${r.actual}`).join('; ')
        return json(res, 422, { error: `The ${LANGUAGE_LABEL[language]} version the model wrote failed its tests (${run.passed} of ${run.total} passed). ${why.slice(0, 600)} Try again.` })
      }
      const saved = language === 'typescript' ? store.setTypeScript(problem.id, port) : store.setPort(problem.id, language, port)
      return json(res, 201, { problem: saved, verified: run ? { passed: run.passed, total: run.total } : null })
    }

    // The follow-up conversation under a problem's review. POST streams the
    // answer as server-sent events, like /api/review, then saves both turns.
    if ((m = /^\/api\/chat\/([^/]+)$/.exec(p))) {
      const id = decodeURIComponent(m[1]!)
      if (method === 'GET') return json(res, 200, store.listChat(id))
      if (method === 'DELETE') {
        store.clearChat(id)
        return json(res, 200, { ok: true })
      }
      if (method === 'POST') {
        const body = (await readBody(req)) as { problem?: unknown; primer?: { track?: unknown; topic?: unknown }; about?: unknown; answer?: unknown; run?: unknown; message?: unknown; language?: unknown }
        const message = typeof body.message === 'string' ? body.message.trim().slice(0, 8000) : ''
        if (!message) throw new ValidationError('message is empty')
        // The context is a problem's review (thread id = the problem's work key:
        // its id, or <id>@<language>), any question about a problem (about:<key>)
        // or a primer (primer:<track>:<topic>).
        let system: string
        if (body.about) {
          const problem = problemFromBody(body.problem)
          const language = langFor(problem, languageFromBody(body.language))
          if (aboutThreadId(workKey(problem, language)) !== id) throw new ValidationError('problem id mismatch')
          system = aboutPrompt(problem, language)
        } else if (body.primer) {
          const track = TRACKS.find((t) => t.id === body.primer?.track)?.id
          const topic = typeof body.primer.topic === 'string' ? body.primer.topic : ''
          const primer = track ? primerFor(track, topic) : undefined
          if (!primer) throw new ValidationError('no such primer')
          if (id !== `primer:${track}:${topic}`) throw new ValidationError('primer id mismatch')
          system = primerChatPrompt(primer, primer.track === 'coding' || primer.track === 'practical' ? languageFromBody(body.language) : 'typescript')
        } else {
          const problem = problemFromBody(body.problem)
          const language = langFor(problem, languageFromBody(body.language))
          if (workKey(problem, language) !== id) throw new ValidationError('problem id mismatch')
          const answer = typeof body.answer === 'string' ? body.answer.slice(0, 60_000) : ''
          const run = body.run && typeof body.run === 'object' ? (body.run as RunResult) : null
          system = chatPrompt(problem, answer, run, store.listReviews(id, 1)[0]?.text ?? null, language)
        }
        const history = store.listChat(id, CHAT_HISTORY).map((c) => ({ role: c.role, content: c.content }))
        const userTurn = store.addChat(id, 'user', message)
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' })
        const send = (event: unknown): void => { res.write(`data: ${JSON.stringify(event)}\n\n`) }
        send({ type: 'user', message: userTurn })
        const ac = new AbortController()
        res.on('close', () => { if (!res.writableFinished) ac.abort() }) // a disconnect, as for /api/review
        const keepAlive = heartbeat(res)
        streaming++
        try {
          const { text } = await chatStream(
            store.getSettings(),
            { system, history, user: message, maxTokens: budget(CHAT_MAX_TOKENS), temperature: 0.4, signal: ac.signal },
            (delta) => send({ type: 'delta', text: delta }),
            fetchImpl,
          )
          const reply = store.addChat(id, 'assistant', text || '(no reply)')
          send({ type: 'done', message: reply })
        } catch (err) {
          if (!ac.signal.aborted) send({ type: 'error', message: (err as Error).message })
        } finally {
          clearInterval(keepAlive)
          streaming--
        }
        res.end()
        return
      }
    }

    // A hint ladder for a problem: GET what exists, POST to (re)write one for
    // the current attempt, PUT revealed to remember how far it has been read.
    if ((m = /^\/api\/guides\/([^/]+)$/.exec(p))) {
      const id = decodeURIComponent(m[1]!)
      if (method === 'GET') return json(res, 200, { guide: store.getGuide(id) })
      if (method === 'POST') {
        const body = (await readBody(req)) as { problem?: unknown; answer?: unknown; run?: unknown; language?: unknown }
        const problem = problemFromBody(body.problem)
        const language = langFor(problem, languageFromBody(body.language))
        if (workKey(problem, language) !== id) throw new ValidationError('problem id mismatch')
        const answer = typeof body.answer === 'string' ? body.answer.slice(0, 60_000) : ''
        const run = body.run && typeof body.run === 'object' ? (body.run as RunResult) : null
        const { system, user, schema } = guidePrompt(problem, answer, run, language)
        const { data, model } = await chatJson<unknown>(store.getSettings(), { system, user, maxTokens: budget(GUIDE_MAX_TOKENS), temperature: 0.5, signal: AbortSignal.timeout(600_000) }, schema, fetchImpl)
        return json(res, 201, { guide: store.saveGuide(id, guideFromModel(data), model) })
      }
      if (method === 'PUT') {
        const { revealed } = (await readBody(req)) as { revealed?: unknown }
        return json(res, 200, { guide: store.setGuideRevealed(id, revealed) })
      }
    }

    return json(res, 404, { error: 'no such endpoint' })
  }

  const middleware: Middleware = (req, res, next) => {
    if (!(req.url || '').startsWith('/api/')) return next()
    if (!sameOrigin(req)) return json(res, 403, { error: 'cross-origin write refused' })
    route(req, res).catch((err: unknown) => {
      if (res.headersSent) return res.end()
      if (err instanceof ValidationError) return json(res, 400, { error: err.message })
      if (err instanceof LlmError) return json(res, 502, { error: err.message })
      if ((err as Error)?.name === 'TimeoutError') return json(res, 504, { error: 'The model took too long.' })
      console.log(`[whetstone] ${req.method} ${req.url}: ${(err as Error)?.message}`)
      return json(res, 500, { error: 'server error' })
    })
  }

  return { middleware, store }
}

export default function api(options: ApiOptions = {}): Plugin {
  const { middleware } = createApi(options)
  // Built assets carry a content hash in their name, so they can be cached for good; index.html keeps the default revalidation.
  const immutableAssets: Middleware = (req, res, next) => {
    if ((req.url || '').startsWith('/assets/')) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable')
    next()
  }
  return {
    name: 'whetstone-api',
    configureServer(server) { server.middlewares.use(middleware) },
    configurePreviewServer(server) {
      server.middlewares.use(immutableAssets)
      server.middlewares.use(middleware)
    },
  }
}
