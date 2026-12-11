import { expect, test } from 'claude-code/testing'
import { ALLOWED, OPT_IN, allowedNow, createSelfctl, parseLaneFile, parseUnsafe, runDescription } from './core'
import type { Config, Ports, Usage } from './core'

// Handler logic against stubbed `$` ports: nothing here touches a real session, tmux or file
// outside the in-memory maps below, so a mutant that removes a guard runs nothing real.

const T0 = 1_800_000_000_000
const MIN = 60_000

type Fake = ReturnType<typeof fake>
function fake(over: { cfg?: Partial<Config>; files?: Record<string, string>; surfaces?: string[] } = {}) {
  const log: string[] = []
  const store = new Map<string, unknown>()
  const files = new Map<string, string>(Object.entries(over.files ?? {}))
  const timers: Array<() => unknown> = []
  const st = {
    now: T0,
    sid: 'sess-1',
    model: 'claude-haiku-5-5',
    tokens: 150_000 as number | undefined,
    unreportedReads: 0, // usage() reports no size for this many reads (as right after /clear)
    surfaces: over.surfaces ?? ['terminal'],
    list: [...ALLOWED, ...OPT_IN, 'login', 'rewind', 'resume', 'exit', 'config', 'help'],
    listThrows: false,
    readThrows: false,
    writeThrows: false,
    compact: (async (a?: { instructions?: string }) => {
      st.tokens = 20_000
      return { tokensBefore: 150_000, tokensAfter: 20_000 }
    }) as Ports['session']['compact'],
    run: (async (a: { command: string; args?: string }) => {
      if (a.command === 'clear') {
        st.sid = 'sess-2'
        st.tokens = 3_000
      }
      if (a.command === 'compact') st.tokens = 25_000
      if (a.command === 'model') st.model = a.args ?? st.model
      return { text: `ran ${a.command}` }
    }) as Ports['command']['run'],
    submitted: [] as Array<{ text: string; asUser?: true }>,
  }
  const ports: Ports = {
    clock: {
      now: async () => st.now,
      after: (_ms, fn) => void timers.push(fn),
      sleep: async ms => void (st.now += ms),
    },
    store: {
      get: async k => (store.has(k) ? JSON.parse(JSON.stringify(store.get(k))) : undefined),
      set: async (k, v) => void store.set(k, JSON.parse(JSON.stringify(v))),
    },
    fs: {
      exists: async p => files.has(p),
      read: async p => {
        if (st.readThrows) throw new Error('EACCES')
        const f = files.get(p)
        if (f === undefined) throw new Error('ENOENT')
        return f
      },
      write: async (p, d) => {
        if (st.writeThrows) throw new Error('ENOSPC')
        files.set(p, d)
      },
    },
    session: {
      id: async () => st.sid,
      model: async () => st.model,
      usage: async () => ({ context: { tokens: st.unreportedReads-- > 0 ? undefined : st.tokens } }) as Usage,
      surfaces: async () => st.surfaces,
      compact: async a => {
        log.push(`session.compact ${a?.instructions ?? ''}`)
        return st.compact(a)
      },
    },
    command: {
      list: async () => {
        if (st.listThrows) throw new Error('list unavailable')
        return st.list.map(name => ({ name }))
      },
      run: async a => {
        log.push(`command.run ${a.command} ${a.args ?? ''}`.trimEnd())
        return st.run(a)
      },
    },
    prompt: {
      submit: async a => void st.submitted.push(a),
    },
  }
  const cfg: Config = {
    maxCompactions: 3,
    compactIntervalMin: 90,
    compactFloorMin: 15,
    compactGrowthK: 150,
    ctxBaseDir: '/tmp',
    burstLimit: 50,
    burstWindowSec: 60,
    retries: 2,
    retryMs: 10,
    noCompactFile: '/etc/no-compact-lanes.txt',
    logDir: '/var/selfctl',
    lane: 'loop',
    allowUnsafe: ['effort', 'model', 'fast'], // the handler tests below use effort/model as ordinary commands; the opt-in tests set their own
    ...over.cfg,
  }
  const ctl = createSelfctl(cfg)
  const flush = async () => {
    while (timers.length) await (timers.shift() as () => unknown)()
  }
  const call = (input: Record<string, unknown>) => ctl.onToolCall(ports, { tool: 'mcp__selfctl__run', tool_use_id: 't1', turnId: 'turn-1', ...input })
  const complete = async (extra: Record<string, unknown> = {}) => {
    await ctl.onTurnComplete(ports, { turnId: 'turn-1', reason: 'answer', isAborted: false, ...extra })
    await flush()
  }
  const audit = (sid = 'sess-1') =>
    (files.get(`${cfg.logDir}/${sid}.jsonl`) ?? '')
      .split('\n')
      .filter(Boolean)
      .map(l => JSON.parse(l) as Record<string, unknown>)
  return { st, cfg, ctl, ports, log, store, files, call, complete, audit, flush, timers }
}
const denied = (r: { deny?: string; result?: string }) => 'deny' in r && typeof r.deny === 'string'

// ---- allowlist ----------------------------------------------------------------------------

test('allowlist: commands outside it are refused and nothing is queued or run', async () => {
  const f = fake()
  for (const command of ['login', 'logout', 'rewind', 'resume', 'exit', 'config', 'help', 'bash', '', '/LOGIN', 'compact; rm -rf']) {
    const r = await f.call({ command })
    expect(denied(r)).toBe(true)
  }
  expect(f.ctl._queue().length).toBe(0)
  await f.complete()
  expect(f.log.length).toBe(0)
})

test('allowlist: the commands that stay with the person are refused by name, with that reason', async () => {
  const f = fake()
  for (const command of ['login', 'logout', 'rewind', 'resume', 'exit']) {
    const r = await f.call({ command })
    expect((r as { deny: string }).deny).toContain('stays with the person')
  }
})

test('default allowlist is exactly compact, clear, autocompact, recap, context, rename', () => {
  expect([...ALLOWED]).toEqual(['compact', 'clear', 'autocompact', 'recap', 'context', 'rename'])
  expect(allowedNow({ allowUnsafe: [] })).toEqual([...ALLOWED])
  expect([...OPT_IN]).toEqual(['effort', 'model', 'fast'])
})

test('default: effort, model and fast are refused with the reason and the opt-in name; nothing is queued or run', async () => {
  const f = fake({ cfg: { allowUnsafe: [] } })
  for (const [command, args, why] of [
    ['effort', 'low', 'machine default'],
    ['model', 'opus', 'dialog'],
    ['fast', 'on', 'metered'],
    ['/EFFORT', 'low', 'machine default'],
  ] as const) {
    const r = await f.call({ command, args })
    expect(denied(r)).toBe(true)
    expect((r as { deny: string }).deny).toContain('off by default')
    expect((r as { deny: string }).deny).toContain(why)
    expect((r as { deny: string }).deny).toContain('SELFCTL_ALLOW_UNSAFE')
  }
  expect(f.ctl._queue().length).toBe(0)
  await f.complete()
  expect(f.log.length).toBe(0)
})

test('opt-in enables only the commands it names', async () => {
  const one = fake({ cfg: { allowUnsafe: ['effort'] } })
  expect(denied(await one.call({ command: 'effort', args: 'low' }))).toBe(false)
  expect(denied(await one.call({ command: 'model', args: 'opus' }))).toBe(true)
  expect(denied(await one.call({ command: 'fast', args: 'on' }))).toBe(true)
  const two = fake({ cfg: { allowUnsafe: ['model', 'fast'] } })
  expect(denied(await two.call({ command: 'effort', args: 'low' }))).toBe(true)
  expect(denied(await two.call({ command: 'model', args: 'opus' }))).toBe(false)
  expect(denied(await two.call({ command: 'fast', args: 'on' }))).toBe(false)
  // naming one never unlocks the never-list or anything else
  const odd = fake({ cfg: { allowUnsafe: ['effort'] } })
  expect(denied(await odd.call({ command: 'login' }))).toBe(true)
  expect(denied(await odd.call({ command: 'config' }))).toBe(true)
})

test('SELFCTL_ALLOW_UNSAFE parsing keeps only the opt-in names', () => {
  expect(parseUnsafe('effort,model')).toEqual(['effort', 'model'])
  expect(parseUnsafe(' Effort , bogus,login, fast ')).toEqual(['effort', 'fast'])
  expect(parseUnsafe('compact,rewind,exit')).toEqual([])
  expect(parseUnsafe('')).toEqual([])
  expect(parseUnsafe(undefined)).toEqual([])
})

test('the tool description lists what is enabled and says why the rest is not', () => {
  const d = runDescription(allowedNow({ allowUnsafe: [] }))
  expect(d).toContain('compact, clear, autocompact, recap, context, rename')
  expect(d).not.toMatch(/command: one of [^.]*(effort|model|fast)/)
  expect(d).toContain('effort, model and fast are not available here')
  const o = runDescription(allowedNow({ allowUnsafe: ['effort'] }))
  expect(o).toContain('rename, effort')
  expect(o).toContain('enabled on this machine by an operator opt-in')
})

test('allowlist: every listed command is accepted, with a slash or capitals too', async () => {
  for (const command of ALLOWED) {
    const f = fake()
    const args = command === 'rename' ? 'new-name' : command === 'clear' ? '' : command === 'compact' ? 'keep: x' : 'low'
    const r = await f.call({ command: `/${command.toUpperCase()}`, args })
    expect(denied(r)).toBe(false)
    expect(f.ctl._queue()[0]?.command).toBe(command)
  }
})

test('the live command list must also have the command; an unreadable list refuses', async () => {
  const f = fake()
  f.st.list = ['effort']
  expect(denied(await f.call({ command: 'model', args: 'opus' }))).toBe(true)
  expect(denied(await f.call({ command: 'effort', args: 'low' }))).toBe(false)
  const g = fake()
  g.st.listThrows = true
  expect(denied(await g.call({ command: 'effort', args: 'low' }))).toBe(true)
})

test('bad arguments, unknown fields and a then that starts with / are refused', async () => {
  const f = fake()
  expect(denied(await f.call({ command: 'effort', args: 'low; rm -rf /' }))).toBe(true)
  expect(denied(await f.call({ command: 'model', args: '../../x' }))).toBe(true)
  expect(denied(await f.call({ command: 'clear', args: 'now' }))).toBe(true)
  expect(denied(await f.call({ command: 'rename', args: '' }))).toBe(true)
  expect(denied(await f.call({ command: 'effort', args: 'low', resume: 'x' }))).toBe(true)
  expect(denied(await f.call({ command: 'clear', then: '/compact' }))).toBe(true)
  expect(denied(await f.call({ command: 'compact', args: 'x'.repeat(4001) }))).toBe(true)
  expect(denied(await f.call({ command: 'effort', args: 5 }))).toBe(true)
  expect(f.ctl._queue().length).toBe(0)
})

test('a sub-agent cannot queue a command', async () => {
  const f = fake()
  expect(denied(await f.call({ command: 'effort', args: 'low', agentId: 'agent-7' }))).toBe(true)
  expect(f.ctl._queue().length).toBe(0)
})

// ---- rate limit ---------------------------------------------------------------------------

test('rate limit: burst refuses the request after the limit and the window frees it again', async () => {
  const f = fake({ cfg: { burstLimit: 3, burstWindowSec: 60 } })
  for (let i = 0; i < 3; i++) expect(denied(await f.call({ command: 'context' }))).toBe(false)
  f.ctl._queue().length = 0 // free the queue slots; the rate limit is what is under test
  const r = await f.call({ command: 'context' })
  expect(denied(r)).toBe(true)
  expect((r as { deny: string }).deny).toContain('rate limit')
  f.st.now += 61_000
  expect(denied(await f.call({ command: 'context' }))).toBe(false)
})

test('rate limit: refused and malformed requests count too', async () => {
  const f = fake({ cfg: { burstLimit: 2 } })
  await f.call({ command: 'login' })
  await f.call({ command: 'login' })
  const r = await f.call({ command: 'effort', args: 'low' })
  expect((r as { deny: string }).deny).toContain('rate limit')
})

// ---- no-compact lanes ---------------------------------------------------------------------

test('no-compact lane: compact and clear are refused, read at call time; other commands still run', async () => {
  const file = '/etc/no-compact-lanes.txt'
  const f = fake({ cfg: { lane: 'chat' }, files: { [file]: '# header\nchat\n  conversation # trailing\n' } })
  const a = await f.call({ command: 'compact', args: 'keep: x' })
  expect(denied(a)).toBe(true)
  expect((a as { deny: string }).deny).toContain('never compacts')
  expect(denied(await f.call({ command: 'clear' }))).toBe(true)
  expect(denied(await f.call({ command: 'compact', args: 'x', override: true }))).toBe(true)
  expect(denied(await f.call({ command: 'effort', args: 'low' }))).toBe(false)
  // read at call time: the lane is taken off the file and the next call goes through
  f.files.set(file, '# nobody\n')
  expect(denied(await f.call({ command: 'compact', args: 'keep: x' }))).toBe(false)
  // and put back
  f.ctl._queue().length = 0
  f.files.set(file, 'chat\n')
  f.st.now += 200 * MIN
  expect(denied(await f.call({ command: 'compact', args: 'keep: x' }))).toBe(true)
})

test('no-compact lane: a lane not on the list, a missing file, an unreadable file', async () => {
  const file = '/etc/no-compact-lanes.txt'
  const other = fake({ cfg: { lane: 'loop' }, files: { [file]: 'chat\nconversation\n' } })
  expect(denied(await other.call({ command: 'compact', args: 'k' }))).toBe(false)
  const missing = fake({ cfg: { lane: 'chat' } })
  expect(denied(await missing.call({ command: 'compact', args: 'k' }))).toBe(false)
  const unreadable = fake({ cfg: { lane: 'loop' }, files: { [file]: 'chat\n' } })
  unreadable.st.readThrows = true
  const r = await unreadable.call({ command: 'compact', args: 'k' })
  expect(denied(r)).toBe(true)
  expect((r as { deny: string }).deny).toContain('could not read')
})

test('the lane file parser: comments, blanks, trailing comments, spaces', () => {
  expect(parseLaneFile('# a\n\nchat\n  conversation  # x\n#chat2\n')).toEqual(['chat', 'conversation'])
})

// ---- compaction limits --------------------------------------------------------------------

test('90 minutes between compactions per lane; override lifts it; the cap does not lift', async () => {
  const f = fake({ cfg: { compactIntervalMin: 90, maxCompactions: 3 } })
  expect(denied(await f.call({ command: 'compact', args: 'keep: a' }))).toBe(false)
  await f.complete()
  expect(f.log.filter(l => l.startsWith('session.compact')).length).toBe(1)
  f.st.now += 30 * MIN
  const soon = await f.call({ command: 'compact', args: 'keep: b' })
  expect(denied(soon)).toBe(true)
  expect((soon as { deny: string }).deny).toContain('one compaction per 90 minutes')
  expect(denied(await f.call({ command: 'compact', args: 'keep: b', override: true }))).toBe(false)
  await f.complete()
  f.st.now += 91 * MIN
  expect(denied(await f.call({ command: 'compact', args: 'keep: c' }))).toBe(false)
  await f.complete()
  // three done: the fourth is refused even after the interval and even with override
  f.st.now += 200 * MIN
  const capped = await f.call({ command: 'compact', args: 'keep: d', override: true })
  expect(denied(capped)).toBe(true)
  expect((capped as { deny: string }).deny).toContain('cap reached')
})

test('the interval is kept per lane across /clear (a new session id), the cap per session id', async () => {
  const f = fake()
  await f.call({ command: 'compact', args: 'k' })
  await f.complete()
  f.st.sid = 'sess-9' // after a /clear
  f.st.now += 20 * MIN
  expect(denied(await f.call({ command: 'compact', args: 'k' }))).toBe(true) // same lane, 20 min later
  expect(denied(await f.call({ command: 'compact', args: 'k', override: true }))).toBe(false) // cap counts sess-9 only
})

test('15-minute floor: no compaction that soon after the last, override or not', async () => {
  const f = fake()
  await f.call({ command: 'compact', args: 'k' })
  await f.complete()
  f.st.now += 10 * MIN
  const r = await f.call({ command: 'compact', args: 'k', override: true })
  expect(denied(r)).toBe(true)
  expect((r as { deny: string }).deny).toContain('within 15 minutes')
  f.st.now += 6 * MIN
  expect(denied(await f.call({ command: 'compact', args: 'k', override: true }))).toBe(false)
})

// ---- growth floor (2026-12-11, gap row 4c: selfctl compacted at +20k..+100k with override at task end) ----------

test('growth floor: a compact under +150k since the base is refused, with the topic-switch alternative', async () => {
  const f = fake({ files: { '/tmp/ctx-base-sess-1': '300000' } })
  f.st.tokens = 400_000 // +100k
  const r = await f.call({ command: 'compact', args: 'keep: a' })
  expect(denied(r)).toBe(true)
  expect((r as { deny: string }).deny).toContain('+150k of growth')
  expect((r as { deny: string }).deny).toContain('+100k')
  expect((r as { deny: string }).deny).toContain('self-compact --handoff')
  expect(f.ctl._queue().length).toBe(0)
  f.st.tokens = 460_000 // +160k
  expect(denied(await f.call({ command: 'compact', args: 'keep: a' }))).toBe(false)
})

test('growth floor: override (the person asked) skips it; no base file or no reading means it cannot measure and does not refuse', async () => {
  const f = fake({ files: { '/tmp/ctx-base-sess-1': '300000' } })
  f.st.tokens = 320_000
  expect(denied(await f.call({ command: 'compact', args: 'k', override: true }))).toBe(false)
  const g = fake() // no base file
  g.st.tokens = 320_000
  expect(denied(await g.call({ command: 'compact', args: 'k' }))).toBe(false)
  const h = fake({ files: { '/tmp/ctx-base-sess-1': '300000' } })
  h.st.unreportedReads = 99 // usage reports no size
  expect(denied(await h.call({ command: 'compact', args: 'k' }))).toBe(false)
})

test('growth floor: 0 turns it off; the interval refusal no longer offers override for a task end', async () => {
  const off = fake({ cfg: { compactGrowthK: 0 }, files: { '/tmp/ctx-base-sess-1': '300000' } })
  off.st.tokens = 310_000
  expect(denied(await off.call({ command: 'compact', args: 'k' }))).toBe(false)
  const f = fake()
  await f.call({ command: 'compact', args: 'k' })
  await f.complete()
  f.st.now += 30 * MIN
  const r = await f.call({ command: 'compact', args: 'k' })
  expect((r as { deny: string }).deny).toContain('only when the person asked')
  expect((r as { deny: string }).deny).not.toContain('+75k')
})

test('the tool description says 150k and keeps override for the person, not the task end', () => {
  const d = runDescription(['compact'])
  expect(d).toContain('+150k')
  expect(d).not.toContain('+75k')
  expect(d).toContain('never for a task end')
  expect(d).toContain('self-compact --handoff')
})

test('a compaction that failed to run does not use up the interval or the cap', async () => {
  const f = fake()
  f.st.compact = async () => {
    throw new Error('boom')
  }
  f.st.run = async () => {
    throw new Error('no command named /compact in this session')
  }
  await f.call({ command: 'compact', args: 'k' })
  await f.complete()
  expect(f.audit()[1]?.status).toBe('error')
  expect(denied(await f.call({ command: 'compact', args: 'k' }))).toBe(false)
})

test('a second compaction cannot be queued while one waits; the queue is bounded', async () => {
  const f = fake()
  await f.call({ command: 'compact', args: 'k' })
  expect(denied(await f.call({ command: 'compact', args: 'k2', override: true }))).toBe(true)
  await f.call({ command: 'effort', args: 'low' })
  await f.call({ command: 'context' })
  expect(denied(await f.call({ command: 'recap' }))).toBe(true)
})

test('a queued compaction that never ran (older than 15 minutes) does not block the next one', async () => {
  const f = fake()
  await f.call({ command: 'compact', args: 'k' }) // queued, then the process reloaded: queue lost
  f.ctl._queue().length = 0
  f.st.now += 16 * MIN
  expect(denied(await f.call({ command: 'compact', args: 'k' }))).toBe(false)
})

// ---- execution at turn.complete -----------------------------------------------------------

test('nothing runs in tool.call; the command runs at turn.complete', async () => {
  const f = fake()
  const r = await f.call({ command: 'effort', args: 'high' })
  expect(denied(r)).toBe(false)
  expect((r as { result: string }).result).toContain('End your turn')
  expect(f.log.length).toBe(0)
  await f.ctl.onTurnComplete(f.ports, { turnId: 'turn-1', reason: 'answer', isAborted: false })
  expect(f.log.length).toBe(0) // started outside the hook, not inside it
  expect(f.timers.length).toBe(1)
  await f.flush()
  expect(f.log).toEqual(['command.run effort high'])
})

test('an interrupted or failed turn drops the queue; a sub-agent turn ending is ignored', async () => {
  const f = fake()
  await f.call({ command: 'compact', args: 'k' })
  await f.ctl.onTurnComplete(f.ports, { turnId: 'x', reason: 'answer', isAborted: false, agentId: 'a1' })
  expect(f.timers.length).toBe(0)
  expect(f.ctl._queue().length).toBe(1)
  await f.complete({ reason: 'aborted', isAborted: true })
  expect(f.log.length).toBe(0)
  expect(f.ctl._queue().length).toBe(0)
  expect(f.audit().some(r => r.event === 'dropped')).toBe(true)
  // the dropped compaction left no mark: another is allowed at once
  expect(denied(await f.call({ command: 'compact', args: 'k' }))).toBe(false)
  const g = fake()
  await g.call({ command: 'effort', args: 'low' })
  await g.complete({ reason: 'error' })
  expect(g.log.length).toBe(0)
})

test('compact: interactive prefers session.compact with the instructions', async () => {
  const f = fake()
  await f.call({ command: 'compact', args: 'keep: the open asks' })
  await f.complete()
  expect(f.log).toEqual(['session.compact keep: the open asks'])
  const rec = f.audit().at(-1) as Record<string, unknown>
  expect(rec.via).toBe('session.compact')
  expect(rec.tokensBefore).toBe(150_000)
  expect(rec.tokensAfter).toBe(20_000)
  expect(rec.confirmed).toBe(true)
})

test('compact: headless uses command.run only; a headless rejection falls back to command.run', async () => {
  const h = fake({ surfaces: [] })
  await h.call({ command: 'compact', args: 'keep: z' })
  await h.complete()
  expect(h.log).toEqual(['command.run compact keep: z'])
  const f = fake()
  f.st.compact = async () => {
    throw new Error('not available in a headless (-p / SDK) session yet')
  }
  await f.call({ command: 'compact', args: 'keep: z' })
  await f.complete()
  expect(f.log).toEqual(['session.compact keep: z', 'command.run compact keep: z'])
  expect(f.audit().at(-1)?.via).toBe('command.run')
})

test('compact: a busy session is retried, then command.run is the fallback', async () => {
  const f = fake()
  let tries = 0
  f.st.compact = async () => {
    tries++
    if (tries < 3) throw new Error('session is busy: run it from a later event')
    return { tokensBefore: 100, tokensAfter: 10 }
  }
  await f.call({ command: 'compact', args: 'k' })
  await f.complete()
  expect(tries).toBe(3)
  expect(f.log.filter(l => l.startsWith('command.run')).length).toBe(0)
  const g = fake()
  g.st.compact = async () => {
    throw new Error('busy')
  }
  await g.call({ command: 'compact', args: 'k' })
  await g.complete()
  expect(g.log.filter(l => l.startsWith('session.compact')).length).toBe(3) // 1 try + 2 retries
  expect(g.log.at(-1)).toBe('command.run compact k')
})

test('a command that ran but had no effect is recorded as unconfirmed, and then says so', async () => {
  const f = fake()
  f.st.run = async () => ({ text: 'Kept model as Sonnet 5.5' }) // the /model dialog was answered No
  await f.call({ command: 'model', args: 'claude-opus-4-8', then: 'carry on' })
  await f.complete()
  const rec = f.audit().find(r => r.event === 'result') as Record<string, unknown>
  expect(rec.status).toBe('unconfirmed')
  expect(rec.confirmed).toBe(false)
  expect(f.st.submitted[0]?.text).toContain('did not complete')
})

test('effort and model queue results warn that the change is saved machine-wide', async () => {
  const f = fake()
  expect(((await f.call({ command: 'effort', args: 'low' })) as { result: string }).result).toContain('SAVED as the default')
  expect(((await f.call({ command: 'model', args: 'opus' })) as { result: string }).result).toContain('confirmation dialog')
  expect(((await f.call({ command: 'context' })) as { result: string }).result).not.toContain('SAVED')
})

test('a hook that skips the compaction is recorded as skipped, not as done', async () => {
  const f = fake()
  f.st.compact = async () => ({ skip: 'PreCompact blocked' })
  await f.call({ command: 'compact', args: 'k' })
  await f.complete()
  const rec = f.audit().at(-1) as Record<string, unknown>
  expect(rec.status).toBe('skipped')
  expect(rec.confirmed).toBe(false)
})

// ---- confirmation -------------------------------------------------------------------------

test('every outcome is written to the per-session log and the store', async () => {
  const f = fake()
  await f.call({ command: 'model', args: 'claude-sonnet-5-5' })
  await f.complete()
  const events = f.audit().map(r => r.event)
  expect(events).toEqual(['queued', 'result'])
  const rec = f.audit()[1] as Record<string, unknown>
  expect(rec.command).toBe('model')
  expect(rec.modelBefore).toBe('claude-haiku-5-5')
  expect(rec.modelAfter).toBe('claude-sonnet-5-5')
  expect(rec.confirmed).toBe(true)
  expect(rec.lane).toBe('loop')
  expect(f.store.get('selfctl.last.sess-1')).toBeDefined()
  expect(f.store.get('selfctl.last.lane.loop')).toBeDefined()
})

test('a command that errors is recorded as an error with the message, never as success', async () => {
  const f = fake()
  f.st.run = async () => {
    throw new Error('no command named /effort in this session')
  }
  await f.call({ command: 'effort', args: 'low' })
  await f.complete()
  const rec = f.audit().at(-1) as Record<string, unknown>
  expect(rec.status).toBe('error')
  expect(String(rec.error)).toContain('no command named')
  expect(rec.confirmed).toBe(false)
})

test('the size after a command.run compaction is asked for again until the engine reports it', async () => {
  const f = fake({ surfaces: [] })
  await f.call({ command: 'compact', args: 'k' })
  f.st.run = async () => {
    f.st.tokens = 9_000
    f.st.unreportedReads = 3 // the first reads after the command say nothing
    return { text: '' }
  }
  await f.complete()
  const rec = f.audit().at(-1) as Record<string, unknown>
  expect(rec.tokensAfter).toBe(9_000)
  expect(rec.confirmed).toBe(true)
})

test('a compact that did not shrink the context is not confirmed', async () => {
  const f = fake()
  f.st.compact = async () => {
    f.st.tokens = 150_000
    return { tokensBefore: 150_000, tokensAfter: 150_000 }
  }
  await f.call({ command: 'compact', args: 'k' })
  await f.complete()
  expect(f.audit().at(-1)?.confirmed).toBe(false)
})

test('clear is confirmed by the new session id; its outcome is logged under the old id', async () => {
  const f = fake()
  await f.call({ command: 'clear' })
  await f.complete()
  const rec = f.audit('sess-1').at(-1) as Record<string, unknown>
  expect(rec.sessionAfter).toBe('sess-2')
  expect(rec.confirmed).toBe(true)
})

test('a log that cannot be written does not lose the command; the failure is on the record', async () => {
  const f = fake()
  f.st.writeThrows = true
  await f.call({ command: 'effort', args: 'low' })
  await f.complete()
  expect(f.log).toEqual(['command.run effort low'])
  expect((f.store.get('selfctl.last.sess-1') as Record<string, unknown>).logError).toContain('log write failed')
})

// ---- then ---------------------------------------------------------------------------------

test('then: submitted as the user once the commands have run; absent means nothing is submitted', async () => {
  const f = fake()
  await f.call({ command: 'clear', then: 'Read HANDOFF.md and continue.' })
  await f.complete()
  expect(f.st.submitted).toEqual([{ text: 'Read HANDOFF.md and continue.', asUser: true }])
  const g = fake()
  await g.call({ command: 'clear' })
  await g.complete()
  expect(g.st.submitted.length).toBe(0)
})

test('then after a failed command carries a note saying so', async () => {
  const f = fake()
  f.st.run = async () => {
    throw new Error('boom')
  }
  await f.call({ command: 'effort', args: 'low', then: 'carry on' })
  await f.complete()
  expect(f.st.submitted[0]?.text).toContain('did not complete')
  expect(f.st.submitted[0]?.text).toContain('carry on')
})

// ---- status -------------------------------------------------------------------------------

test('status reports the counters and the last result', async () => {
  const f = fake()
  await f.call({ command: 'compact', args: 'k' })
  await f.complete()
  const r = await f.ctl.onStatus(f.ports, { tool: 'mcp__selfctl__status' })
  const s = JSON.parse((r as { result: string }).result) as Record<string, unknown>
  expect(s.compactionsThisSession).toBe(1)
  expect(s.compactionCap).toBe(3)
  expect((s.lastResult as Record<string, unknown>).confirmed).toBe(true)
  expect(denied(await f.ctl.onStatus(f.ports, { tool: 'x', agentId: 'a' }))).toBe(true)
})
