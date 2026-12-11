import type { EngineInterface as Engine, Register } from 'claude-code'
import { allowedNow, createSelfctl, parseUnsafe, runDescription, STATUS_DESCRIPTION } from './core'
import type { Config, Ports } from './core'

const RUN = 'mcp__selfctl__run' as const
const STATUS = 'mcp__selfctl__status' as const

const num = (v: unknown, d: number): number => {
  const n = typeof v === 'string' ? Number(v) : v
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : d
}

// Filled from the environment at session.start / the first call (the adapter's job; core reads no env).
const cfg: Config = {
  maxCompactions: 3,
  compactIntervalMin: 90,
  compactFloorMin: 15,
  compactGrowthK: 150,
  ctxBaseDir: '/tmp',
  burstLimit: 5,
  burstWindowSec: 60,
  retries: 20,
  retryMs: 500,
  noCompactFile: '',
  logDir: '',
  allowUnsafe: [],
}
const ctl = createSelfctl(cfg)

// $ is only ever passed to top-level functions of this file (claude plugin validate follows it);
// the ports are spelled out call by call, so a change in the engine's API fails the type check here.
function portsOf($: Engine): Ports {
  return {
    clock: {
      now: () => $.clock.now(),
      after: (ms, fn) => $.clock.after(ms, async () => void (await fn())),
      sleep: ms => $.clock.sleep(ms),
    },
    store: { get: k => $.store.get(k), set: (k, v) => $.store.set(k, v) },
    fs: { read: p => $.fs.read(p) as Promise<string>, write: (p, d) => $.fs.write(p, d), exists: p => $.fs.exists(p) },
    session: {
      id: () => $.session.id(),
      model: () => $.session.model(),
      usage: () => $.session.usage(),
      surfaces: () => $.session.surfaces(),
      compact: a => $.session.compact(a),
    },
    command: { list: () => $.command.list(), run: a => $.command.run(a) },
    prompt: { submit: a => $.prompt.submit(a), read: () => $.prompt.read() },
  }
}
async function runCall($: Engine, e: unknown) {
  await resolveEnv($)
  return ctl.onToolCall(portsOf($), e as never)
}
async function statusCall($: Engine, e: unknown) {
  await resolveEnv($)
  return ctl.onStatus(portsOf($), e as never)
}
async function turnDone($: Engine, e: Parameters<typeof ctl.onTurnComplete>[1]) {
  await ctl.onTurnComplete(portsOf($), e)
}

// The tmux session name of this pane is the lane name (the same rule self-compact uses).
async function resolveEnv($: Engine): Promise<void> {
  if (cfg.logDir === '') {
    const home = (await $.env.get('HOME')) ?? ''
    const logDir = await $.env.get('SELFCTL_LOG_DIR')
    const lanes = await $.env.get('SELFCTL_NOCOMPACT_FILE')
    cfg.allowUnsafe = parseUnsafe(await $.env.get('SELFCTL_ALLOW_UNSAFE'))
    cfg.viaCommandRun = (await $.env.get('SELFCTL_COMPACT_VIA')) === 'command'
    cfg.logDir = logDir || `${home}/corpus/isaac-workspace-corpus/var/lib/selfctl`
    cfg.noCompactFile = lanes || `${home}/corpus/isaac-workspace-corpus/etc/no-compact-lanes.txt`
  }
  if (cfg.lane === undefined) {
    const forced = await $.env.get('SELFCTL_LANE')
    const pane = await $.env.get('TMUX_PANE')
    if (forced) cfg.lane = forced
    else if (pane) {
      const r = await $.process.run(['tmux', 'display', '-p', '-t', pane, '#S']).catch(() => undefined)
      const name = r?.exitCode === 0 ? r.stdout.trim() : ''
      if (name) cfg.lane = name
    }
  }
}

export const register: Register = (on, options) => {
  cfg.maxCompactions = num(options.maxCompactions, 3)
  cfg.compactIntervalMin = num(options.compactIntervalMinutes, 90)
  cfg.compactFloorMin = num(options.compactFloorMinutes, 15)
  cfg.compactGrowthK = num(options.compactGrowthK, 150)
  cfg.burstLimit = num(options.burstLimit, 5)
  cfg.burstWindowSec = num(options.burstWindowSeconds, 60)

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await resolveEnv($)
    await $.tool.register({
      name: 'run',
      description: runDescription(allowedNow(cfg)),
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['command'],
        properties: {
          command: { type: 'string', description: allowedNow(cfg).join(' | ') },
          args: { type: 'string', description: 'What you would type after the command name.' },
          then: { type: 'string', description: 'Plain-text prompt submitted as your next prompt after the command has run (not starting with "/").' },
          override: { type: 'boolean', description: 'Skip the +150k growth floor and the 90-minute compaction wait: only when the person asked you to compact now, never for a task end. Never lifts the 15-minute floor or the cap.' },
        },
      },
      isDeferred: false,
    })
    await $.tool.register({
      name: 'status',
      description: STATUS_DESCRIPTION,
      inputSchema: { type: 'object', properties: {} },
      isReadOnly: true,
      isDeferred: false,
    })
    return started
  })

  on('tool.call', { tool: RUN }, async ($, e) => {
    return runCall($, e)
  }).catch(() => ({ deny: 'selfctl failed internally; nothing was queued.' }))

  on('tool.call', { tool: STATUS }, async ($, e) => {
    return statusCall($, e)
  }).catch(() => ({ deny: 'selfctl failed internally.' }))

  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    await turnDone($, e)
    return done
  }).catch(($, e, next) => next(e))
}
