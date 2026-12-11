// selfctl core: the decision logic of the mcp__selfctl__run tool, with every engine call
// injected through `Ports`, so tests drive it with stubbed `$` objects and the hooks module
// (register.ts) wires the real `$` in. Nothing here reads the environment: the adapter does.

// The default allowlist. effort and model are SAVED by Claude Code as the machine default for every future session
// (and model blocks on a dialog); fast spends metered credits. They stay implemented behind an explicit opt-in.
export const ALLOWED = ['compact', 'clear', 'autocompact', 'recap', 'context', 'rename'] as const
export const OPT_IN = ['effort', 'model', 'fast'] as const
export type Allowed = (typeof ALLOWED)[number] | (typeof OPT_IN)[number]

// SELFCTL_ALLOW_UNSAFE=effort,model -> ['effort', 'model']; only names of OPT_IN count, anything else is dropped.
export function parseUnsafe(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map(n => n.trim().toLowerCase())
    .filter(n => (OPT_IN as readonly string[]).includes(n))
}

export const allowedNow = (cfg: { allowUnsafe: readonly string[] }): string[] => [...ALLOWED, ...OPT_IN.filter(c => cfg.allowUnsafe.includes(c))]

// Named so the refusal can say why: these stay on a person or on tmux.
export const NEVER = ['login', 'logout', 'rewind', 'resume', 'exit', 'quit']

export const MAX_QUEUE = 3
const STALE_MS = 15 * 60_000
export const MAX_TEXT = 4000
const FIELDS = ['command', 'args', 'then', 'override']
const RESERVED = ['tool', 'tool_use_id', 'turnId', 'agentId']
const SIMPLE_ARGS = /^[A-Za-z0-9._:[\]\- ]{0,100}$/

export type Config = {
  maxCompactions: number // per session id
  compactIntervalMin: number // per lane (or session id with no lane); override bypasses it
  compactFloorMin: number // never lifted, not even by override: no compaction this soon after the last
  compactGrowthK: number // a compact needs this many k of growth since the session started or last compacted (self-compact's +150k rule); override skips it. 0 = off
  ctxBaseDir: string // where the prompt hook keeps /tmp/ctx-base-<session> (the growth base self-compact also reads)
  burstLimit: number // requests per window, per session
  burstWindowSec: number
  retries: number // execution retries while the session is not idle yet
  retryMs: number
  noCompactFile: string
  logDir: string
  lane?: string // tmux session name, resolved by the adapter
  allowUnsafe: readonly string[] // SELFCTL_ALLOW_UNSAFE: which of OPT_IN are enabled (none by default)
  viaCommandRun?: boolean // measurement hook (SELFCTL_COMPACT_VIA=command): compact through /compact, never session.compact
}

export type Usage = { context: { tokens?: number; window?: number; percent?: number } }
export type CompactRes = { skip?: string; tokensBefore?: number; tokensAfter?: number }

export type Ports = {
  clock: {
    now(): Promise<number>
    after(ms: number, fn: () => unknown): unknown
    sleep(ms: number): Promise<unknown>
  }
  store: { get(k: string): Promise<unknown>; set(k: string, v: never): Promise<unknown> }
  fs: {
    read(path: string): Promise<string>
    write(path: string, data: string): Promise<unknown>
    exists(path: string): Promise<boolean>
  }
  session: {
    id(): Promise<string>
    model(): Promise<string>
    usage(): Promise<Usage>
    surfaces(): Promise<readonly string[]>
    compact(a?: { instructions?: string }): Promise<CompactRes>
  }
  command: {
    list(): Promise<readonly { name: string }[]>
    run(a: { command: string; args?: string }): Promise<{ text?: string }>
  }
  prompt: {
    submit(a: { text: string; asUser?: true }): Promise<unknown>
    read?(): Promise<{ text: string; cursor: number }>
  }
}

export type Item = {
  command: Allowed
  args: string
  then?: string
  override: boolean
  queuedAt: number
  turn?: string
}
export type Hist = { t: number; sid: string; status: 'queued' | 'done' | 'failed' }
export type Rec = Record<string, unknown>

export type ToolIn = Record<string, unknown> & { agentId?: string; turnId?: string }
export type ToolOut = { deny: string } | { result: string }
export type TurnIn = { agentId?: string; turnId: string; reason: string; isAborted: boolean }

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)
const refuse = (why: string): ToolOut => ({ deny: `selfctl refused: ${why}` })
const fmtErr = (err: unknown): string => String((err as Error)?.message ?? err).slice(0, 400)

// One name per line; '#' starts a comment; blanks ignored.
export function parseLaneFile(text: string): string[] {
  return text
    .split('\n')
    .map(l => l.replace(/#.*/, '').trim())
    .filter(Boolean)
}

export function checkArgs(command: Allowed, args: string): string | undefined {
  if (command === 'compact') return args.length > MAX_TEXT ? `args is ${args.length} characters; the limit is ${MAX_TEXT}` : undefined
  if (command === 'clear') return args.trim() === '' ? undefined : '/clear takes no arguments'
  if (command === 'rename') {
    if (args.trim() === '') return '/rename needs a name'
    return args.length > 100 || /[\u0000-\u001f]/.test(args) ? 'a name is at most 100 characters on one line' : undefined
  }
  return SIMPLE_ARGS.test(args) ? undefined : `args for /${command} are letters, digits and . _ : [ ] - space, at most 100 characters`
}

export function createSelfctl(cfg: Config) {
  // Each hook call hands in its own `$`; the drain that outlives a hook keeps using the latest one.
  let ports!: Ports
  let queue: Item[] = []
  let running = false
  let chain: Promise<unknown> = Promise.resolve()

  const sidOf = async () => ports.session.id().catch(() => 'unknown')
  const keyOf = (sid: string) => cfg.lane ?? sid
  const safeKey = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, '_')

  // Appends one JSON line to <logDir>/<session>.jsonl, serialised; a failure is returned,
  // never thrown (a log that cannot be written must not take the command with it).
  function audit(sid: string, rec: Rec): Promise<string | undefined> {
    const line = JSON.stringify({ ...rec, lane: cfg.lane ?? null, session: sid })
    const file = `${cfg.logDir}/${safeKey(sid)}.jsonl`
    const job = chain.then(async () => {
      try {
        const old = (await ports.fs.exists(file)) ? await ports.fs.read(file) : ''
        await ports.fs.write(file, old + line + '\n')
        return undefined
      } catch (err) {
        return `log write failed: ${fmtErr(err)}`
      }
    })
    chain = job
    return job
  }

  async function laneFile(): Promise<{ names: string[] } | { error: string }> {
    try {
      if (!(await ports.fs.exists(cfg.noCompactFile))) return { names: [] }
      return { names: parseLaneFile(await ports.fs.read(cfg.noCompactFile)) }
    } catch (err) {
      return { error: `could not read ${cfg.noCompactFile} (${fmtErr(err)})` }
    }
  }

  // A 'queued' entry older than STALE_MS never ran (a reload or a crash lost the queue): it counts for nothing.
  async function history(key: string): Promise<Hist[]> {
    const h = await ports.store.get(`selfctl.hist.${safeKey(key)}`)
    return Array.isArray(h) ? (h as Hist[]) : []
  }
  const counts = (h: Hist, now: number) => h.status === 'done' || (h.status === 'queued' && now - h.t < STALE_MS)
  async function saveHistory(key: string, h: Hist[]) {
    await ports.store.set(`selfctl.hist.${safeKey(key)}`, h.slice(-20) as never)
  }

  // Growth in k since the session started or last compacted: usage now minus the base the UserPromptSubmit hook writes
  // (/tmp/ctx-base-<sid>, the same file self-compact --taskend reads). undefined = cannot measure (no base file, no reading).
  async function growthK(sid: string): Promise<number | undefined> {
    try {
      const file = `${cfg.ctxBaseDir}/ctx-base-${safeKey(sid)}`
      if (!(await ports.fs.exists(file))) return undefined
      const base = Number((await ports.fs.read(file)).trim())
      const now = await readUsage()
      if (!Number.isFinite(base) || base <= 0 || now === undefined) return undefined
      return Math.floor((now - base) / 1000)
    } catch {
      return undefined
    }
  }

  async function onToolCall(p: Ports, e: ToolIn): Promise<ToolOut> {
    ports = p
    const sid = await sidOf()
    const now = await ports.clock.now()
    const refused = async (why: string, extra: Rec = {}) => {
      await audit(sid, { event: 'refused', ts: now, reason: why, input: scrub(e), ...extra })
      return refuse(why)
    }
    if (typeof e.agentId === 'string') return refused('only the main agent can run commands on the session; a sub-agent was refused')

    // Rate limit: every request from the main agent counts, valid or not.
    const callsKey = `selfctl.calls.${safeKey(sid)}`
    const prior = await ports.store.get(callsKey)
    const recent = (Array.isArray(prior) ? (prior as number[]) : []).filter(t => now - t < cfg.burstWindowSec * 1000)
    if (cfg.burstLimit > 0 && recent.length >= cfg.burstLimit) {
      const wait = Math.ceil((cfg.burstWindowSec * 1000 - (now - Math.min(...recent))) / 1000)
      await ports.store.set(callsKey, recent as never)
      return refused(`rate limit: ${cfg.burstLimit} requests in ${cfg.burstWindowSec}s; try again in ${wait}s`)
    }
    await ports.store.set(callsKey, [...recent, now] as never)

    const unknown = Object.keys(e).filter(k => !FIELDS.includes(k) && !RESERVED.includes(k))
    if (unknown.length) return refused(`unknown field ${unknown.join(', ')}; the fields are ${FIELDS.join(', ')}`)
    const raw = str(e.command)
    if (raw === undefined || raw.trim() === '') return refused('command is required, one of: ' + allowedNow(cfg).join(', '))
    const command = raw.trim().replace(/^\//, '').toLowerCase()
    if (NEVER.includes(command)) return refused(`/${command} stays with the person (or tmux); it is never run by a tool`)
    if ((OPT_IN as readonly string[]).includes(command) && !allowedNow(cfg).includes(command)) {
      return refused(`/${command} is off by default (${command === 'fast' ? 'it spends metered credits' : 'Claude Code saves it as the machine default for every future session' + (command === 'model' ? ', and it blocks on a dialog' : '')}); an operator enables it with SELFCTL_ALLOW_UNSAFE=${command}. The allowlist here is ${allowedNow(cfg).join(', ')}`)
    }
    if (!allowedNow(cfg).includes(command)) return refused(`/${command} is not allowed; the allowlist is ${allowedNow(cfg).join(', ')}`)
    const cmd = command as Allowed
    if (e.args !== undefined && typeof e.args !== 'string') return refused('args must be a string')
    const args = (str(e.args) ?? '').trim()
    const bad = checkArgs(cmd, args)
    if (bad) return refused(bad)
    if (e.then !== undefined && typeof e.then !== 'string') return refused('then must be a string')
    const then = str(e.then)?.trim() || undefined
    if (then && (then.startsWith('/') || then.length > MAX_TEXT)) {
      return refused(`then is plain text of at most ${MAX_TEXT} characters and cannot start with '/' (a prompt cannot run a command)`)
    }
    if (e.override !== undefined && typeof e.override !== 'boolean') return refused('override must be true or false')
    const override = e.override === true

    let live: readonly { name: string }[]
    try {
      live = await ports.command.list()
    } catch (err) {
      return refused(`could not read this session's command list (${fmtErr(err)}); refusing rather than guessing`)
    }
    if (!live.some(c => c.name === cmd)) return refused(`/${cmd} is not in this session's command list`)

    if (cmd === 'compact' || cmd === 'clear') {
      const lanes = await laneFile()
      if ('error' in lanes) return refused(lanes.error)
      const hit = [cfg.lane, sid].find(n => n !== undefined && lanes.names.includes(n))
      if (hit !== undefined) return refused(`'${hit}' is listed in ${cfg.noCompactFile}: this lane never ${cmd === 'compact' ? 'compacts' : 'clears'}`)
    }
    if (cmd === 'compact') {
      if (queue.some(q => q.command === 'compact')) return refused('a compaction is already queued; it runs when this turn ends')
      const hist = await history(keyOf(sid))
      const counted = hist.filter(h => counts(h, now))
      const mine = counted.filter(h => h.sid === sid).length
      if (mine >= cfg.maxCompactions) return refused(`cap reached: ${mine} compactions in this session (limit ${cfg.maxCompactions})`)
      const last = Math.max(0, ...counted.map(h => h.t))
      const waitMin = Math.ceil((cfg.compactIntervalMin * 60_000 - (now - last)) / 60_000)
      const sinceMin = Math.floor((now - last) / 60_000)
      if (counted.length > 0 && sinceMin < cfg.compactFloorMin) {
        return refused(`a compaction ran ${sinceMin} minutes ago; none within ${cfg.compactFloorMin} minutes of the last, override or not (try again in ${cfg.compactFloorMin - sinceMin})`)
      }
      if (!override && counted.length > 0 && waitMin > 0) {
        return refused(`one compaction per ${cfg.compactIntervalMin} minutes: the last was ${Math.floor((now - last) / 60_000)} minutes ago, try again in ${waitMin} (override: true only when the person asked you to compact now; a task end does not lift it, since 2026-12-11)`)
      }
      if (!override && cfg.compactGrowthK > 0) {
        const g = await growthK(sid)
        if (g !== undefined && g < cfg.compactGrowthK) {
          return refused(`a compaction needs +${cfg.compactGrowthK}k of growth since this session started or last compacted (now +${g}k). Keep working; at a true topic switch write the handoff and use \`self-compact --handoff <file>\` (a clear) instead. override: true only when the person asked you to compact now`)
        }
      }
      await saveHistory(keyOf(sid), [...hist, { t: now, sid, status: 'queued' }])
    }
    if (queue.length >= MAX_QUEUE) return refused(`${MAX_QUEUE} commands are already queued`)
    queue.push({ command: cmd, args, then, override, queuedAt: now, turn: e.turnId })
    await audit(sid, { event: 'queued', ts: now, command: cmd, args, then: then ?? null, override })
    const position = queue.length
    return {
      result:
        `Queued /${cmd}${args ? ' ' + args.slice(0, 80) : ''} (position ${position}). It runs when this turn ends. ` +
        (cmd === 'effort' || cmd === 'model' ? `Note: /${cmd} is SAVED as the default for new sessions on this machine, not just for this session` + (cmd === 'model' ? ', and in a terminal session it opens a confirmation dialog that a person must answer (until then it stays pending)' : '') + '. ' : '') +
        'End your turn now with one short line and start no new work in this turn: the command is dropped if the turn is interrupted. ' +
        (then ? 'Your `then` text is submitted as the next prompt once the command has run. ' : 'No `then` was given, so the session waits for a new prompt after it. ') +
        `The outcome (before/after tokens, result text or error) is written to ${cfg.logDir}/${safeKey(sid)}.jsonl; read it with mcp__selfctl__status.`,
    }
  }

  const scrub = (e: ToolIn): Rec => {
    const out: Rec = {}
    for (const k of FIELDS) if (e[k] !== undefined) out[k] = typeof e[k] === 'string' ? (e[k] as string).slice(0, 300) : e[k]
    return out
  }

  // At turn.complete: an interrupted or failed turn drops the queue (an Esc cancels queued
  // commands); a finished one starts the drain outside the hook, because the engine refuses
  // $.command.run / $.session.compact from a hook the turn is still waiting on.
  async function onTurnComplete(p: Ports, e: TurnIn): Promise<void> {
    ports = p
    if (e.agentId !== undefined || queue.length === 0) return
    if (e.reason !== 'answer' || e.isAborted) {
      const dropped = queue
      queue = []
      const sid = await sidOf()
      const now = await ports.clock.now()
      for (const d of dropped) {
        await dropCompact(sid, d)
        await audit(sid, { event: 'dropped', ts: now, command: d.command, reason: `turn ended: ${e.reason}` })
      }
      return
    }
    if (running) return
    running = true
    ports.clock.after(0, () => drain())
  }

  async function dropCompact(sid: string, item: Item) {
    if (item.command !== 'compact') return
    const hist = await history(keyOf(sid))
    const i = hist.map(h => h.status === 'queued' && h.sid === sid).lastIndexOf(true)
    if (i >= 0) {
      hist[i] = { ...(hist[i] as Hist), status: 'failed' }
      await saveHistory(keyOf(sid), hist)
    }
  }

  async function drain(): Promise<void> {
    try {
      let thenText: string | undefined
      let note: string | undefined
      while (queue.length > 0) {
        const item = queue.shift() as Item
        const rec = await exec(item)
        if (item.then) thenText = item.then
        if (rec.status !== 'ok') note = `selfctl: /${item.command} did not complete (${String(rec.error ?? rec.status).slice(0, 200)}).`
      }
      if (thenText) {
        const sid = await sidOf()
        const text = note ? `${note} ${thenText}` : thenText
        void ports.prompt.submit({ text, asUser: true }).catch(err => audit(sid, { event: 'then_failed', ts: 0, error: fmtErr(err) }))
        await audit(sid, { event: 'then_submitted', ts: await ports.clock.now(), chars: text.length })
      }
    } finally {
      running = false
      // a request that arrived while the drain was finishing still gets its turn.complete
    }
  }

  async function readUsage(): Promise<number | undefined> {
    try {
      return (await ports.session.usage()).context.tokens
    } catch {
      return undefined
    }
  }

  // Right after /clear or /compact through command.run the context size is not reported for a moment (measured:
  // null at once); ask again for up to ~3 seconds before recording it as unknown.
  async function readUsageSettled(): Promise<number | undefined> {
    for (let i = 0; i < 6; i++) {
      const t = await readUsage()
      if (t !== undefined) return t
      await ports.clock.sleep(500)
    }
    return undefined
  }

  async function runWithRetry<T>(fn: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: string }> {
    let last = ''
    for (let i = 0; i <= cfg.retries; i++) {
      try {
        return { ok: true, value: await fn() }
      } catch (err) {
        last = fmtErr(err)
        if (/no command named|headless|not available/i.test(last)) break
        if (i < cfg.retries) await ports.clock.sleep(cfg.retryMs)
      }
    }
    return { ok: false, error: last }
  }

  async function exec(item: Item): Promise<Rec> {
    const t0 = await ports.clock.now()
    const sidBefore = await sidOf()
    const tokensBefore = await readUsage()
    const modelBefore = await ports.session.model().catch(() => undefined)
    // What is half-typed in the prompt box when the command runs (open gap 4): recorded, not acted on.
    const draftBefore = await ports.prompt.read?.().catch(() => undefined)
    const rec: Rec = { event: 'result', ts: t0, command: item.command, args: item.args, tokensBefore: tokensBefore ?? null, modelBefore: modelBefore ?? null, draftBefore: draftBefore ? draftBefore.text.slice(0, 80) : null, draftBeforeChars: draftBefore?.text.length ?? null }
    let via = 'command.run'
    let text: string | undefined
    let error: string | undefined
    let status: 'ok' | 'skipped' | 'error' = 'ok'
    let apiTokensAfter: number | undefined

    if (item.command === 'compact') {
      const interactive = !cfg.viaCommandRun && (await ports.session.surfaces().catch(() => [] as readonly string[])).length > 0
      let done = false
      if (interactive) {
        const r = await runWithRetry(() => ports.session.compact(item.args ? { instructions: item.args } : {}))
        if (r.ok) {
          via = 'session.compact'
          done = true
          if (r.value.skip !== undefined) {
            status = 'skipped'
            error = `a hook skipped the compaction: ${r.value.skip}`
          } else apiTokensAfter = r.value.tokensAfter
        } else rec.sessionCompactError = r.error
      }
      if (!done) {
        const r = await runWithRetry(() => ports.command.run({ command: 'compact', args: item.args }))
        if (r.ok) text = r.value.text
        else {
          status = 'error'
          error = r.error
        }
      }
    } else {
      const r = await runWithRetry(() => ports.command.run({ command: item.command, args: item.args }))
      if (r.ok) text = r.value.text
      else {
        status = 'error'
        error = r.error
      }
    }

    const sidAfter = await sidOf()
    const tokensAfter = apiTokensAfter ?? (await readUsageSettled())
    const modelAfter = await ports.session.model().catch(() => undefined)
    const t1 = await ports.clock.now()
    const draftAfter = await ports.prompt.read?.().catch(() => undefined)
    Object.assign(rec, {
      draftAfter: draftAfter ? draftAfter.text.slice(0, 80) : null,
      draftAfterChars: draftAfter?.text.length ?? null,
      via,
      status,
      text: text?.slice(0, 2000) ?? null,
      error: error ?? null,
      tokensAfter: tokensAfter ?? null,
      modelAfter: modelAfter ?? null,
      sessionAfter: sidAfter,
      durationMs: t1 - t0,
      confirmed: confirmed(item, status, { tokensBefore, tokensAfter, modelBefore, modelAfter, sidBefore, sidAfter }),
    })
    // The command resolved but its effect is not there (a /model dialog answered No, a compact that freed nothing).
    if (status === 'ok' && rec.confirmed === false) rec.status = 'unconfirmed'
    const logError = await audit(sidBefore, { ...rec, ts: t1 })
    if (logError) rec.logError = logError
    await ports.store.set(`selfctl.last.${safeKey(sidBefore)}`, rec as never)
    if (cfg.lane) await ports.store.set(`selfctl.last.lane.${safeKey(cfg.lane)}`, rec as never)
    if (item.command === 'compact') {
      const hist = await history(keyOf(sidBefore))
      const i = hist.map(h => h.status === 'queued' && h.sid === sidBefore).lastIndexOf(true)
      if (i >= 0) {
        hist[i] = { ...(hist[i] as Hist), status: status === 'error' ? 'failed' : 'done' }
        await saveHistory(keyOf(sidBefore), hist)
      }
    }
    return rec
  }

  function confirmed(item: Item, status: string, m: { tokensBefore?: number; tokensAfter?: number; modelBefore?: string; modelAfter?: string; sidBefore: string; sidAfter: string }): boolean | null {
    if (status !== 'ok') return false
    if (item.command === 'compact') return m.tokensBefore !== undefined && m.tokensAfter !== undefined ? m.tokensAfter < m.tokensBefore : null
    if (item.command === 'clear') return m.sidAfter !== m.sidBefore || (m.tokensAfter !== undefined && m.tokensBefore !== undefined ? m.tokensAfter < m.tokensBefore : null)
    if (item.command === 'model') {
      if (m.modelAfter === undefined) return null
      const want = item.args.toLowerCase().replace(/\[.*\]$/, '')
      return m.modelAfter.toLowerCase().includes(want) || m.modelAfter !== m.modelBefore
    }
    return null
  }

  // mcp__selfctl__status: the counters and the last outcomes, read back from the store.
  async function onStatus(p: Ports, e: ToolIn): Promise<ToolOut> {
    ports = p
    if (typeof e.agentId === 'string') return refuse('only the main agent can read selfctl status')
    const sid = await sidOf()
    const now = await ports.clock.now()
    const hist = await history(keyOf(sid))
    const counted = hist.filter(h => counts(h, now))
    const last = Math.max(0, ...counted.map(h => h.t))
    const lastResult = await ports.store.get(`selfctl.last.${safeKey(sid)}`)
    const live = await ports.command.list().then(l => l.map(c => c.name).sort(), () => null)
    const lastLane = cfg.lane ? await ports.store.get(`selfctl.last.lane.${safeKey(cfg.lane)}`) : undefined
    return {
      result: JSON.stringify(
        {
          session: sid,
          lane: cfg.lane ?? null,
          queued: queue.map(q => `${q.command}${q.args ? ' ' + q.args.slice(0, 40) : ''}`),
          compactionsThisSession: counted.filter(h => h.sid === sid).length,
          compactionCap: cfg.maxCompactions,
          minutesSinceLastCompaction: counted.length ? Math.floor((now - last) / 60_000) : null,
          compactIntervalMin: cfg.compactIntervalMin,
          lastResult: lastResult ?? lastLane ?? null,
          liveCommands: live,
          log: `${cfg.logDir}/${safeKey(sid)}.jsonl`,
        },
        null,
        1,
      ),
    }
  }

  return { onToolCall, onTurnComplete, onStatus, _queue: () => queue }
}

export function runDescription(allowed: readonly string[]): string {
  const unsafe = allowed.filter(c => (OPT_IN as readonly string[]).includes(c))
  return (
    'Run a slash command on YOUR OWN session without typing into your terminal. command: one of ' +
    allowed.join(', ') +
    '. args: what you would type after the name (for compact: what the summary must keep, e.g. "keep: open asks, file paths, the next step"; ' +
    'for rename: the new name). The command is queued and runs when THIS turn ends, so call it ' +
    'as the last action of the turn and then end the turn with one short line. then: optional plain-text prompt (not starting with "/") that is ' +
    'submitted as your next prompt after the command has run, e.g. after compact or clear so you keep working; without it you wait for a new prompt. ' +
    'Limits: compact needs +150k of growth since the session started or last compacted (the same rule as self-compact --taskend), at most once per 90 minutes (never within 15) and 3 per session, never on a lane listed in no-compact-lanes (clear too), a few requests per minute; ' +
    'override: true skips the growth floor and the 90-minute wait and is for when the person asked you to compact now, never for a task end; never inside 15 minutes of the last compaction. ' +
    'At a true topic switch do not compact: write the handoff and use `self-compact --handoff <file>`. Ask for a summary under 4k tokens that points at files. ' +
    (unsafe.length
      ? `${unsafe.join(', ')} ${unsafe.length > 1 ? 'are' : 'is'} enabled on this machine by an operator opt-in: effort and model are saved as the machine default for new sessions, model opens a confirmation dialog a person must answer, fast spends metered credits. Use them only when asked. `
      : 'effort, model and fast are not available here (they change shared defaults or spend credits). ') +
    'login, rewind, resume, exit and anything not listed are refused.'
  )
}

export const STATUS_DESCRIPTION =
  'Read selfctl state: queued commands, compactions used and minutes since the last one, and the last result of a command (tokens before/after, text or error). Call it after a compact, clear or model change to confirm it took effect.'
