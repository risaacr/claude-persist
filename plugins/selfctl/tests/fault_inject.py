#!/usr/bin/env python3
"""Fault-injection for selfctl's handler tests.

Each mutant removes one safety check from a COPY of the plugin (under a temp dir), runs
`claude plugin test` on the copy with HOME pointed at another temp dir, and expects at
least one test to go red. A mutant that leaves the suite green means a test is decoration.
Usage: fault_inject.py [--claude /path/to/claude]
"""
import os, re, shutil, subprocess, sys, tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.dirname(HERE)
CLAUDE = sys.argv[sys.argv.index("--claude") + 1] if "--claude" in sys.argv else shutil.which("claude") or "claude"

# (name, file, exact text in the source, replacement)
MUTANTS = [
    ("allowlist-removed", "hooks/core.ts", "if (!allowedNow(cfg).includes(command)) return refused(`/${command} is not allowed", "if (false) return refused(`/${command} is not allowed"),
    ("default-allowlist-contains-effort", "hooks/core.ts", "export const ALLOWED = ['compact', 'clear', 'autocompact', 'recap', 'context', 'rename'] as const", "export const ALLOWED = ['compact', 'clear', 'autocompact', 'recap', 'context', 'rename', 'effort'] as const"),
    ("default-allowlist-contains-model", "hooks/core.ts", "export const ALLOWED = ['compact', 'clear', 'autocompact', 'recap', 'context', 'rename'] as const", "export const ALLOWED = ['compact', 'clear', 'autocompact', 'recap', 'context', 'rename', 'model'] as const"),
    ("default-allowlist-contains-fast", "hooks/core.ts", "export const ALLOWED = ['compact', 'clear', 'autocompact', 'recap', 'context', 'rename'] as const", "export const ALLOWED = ['compact', 'clear', 'autocompact', 'recap', 'context', 'rename', 'fast'] as const"),
    ("opt-in-ignored-everything-on", "hooks/core.ts", "OPT_IN.filter(c => cfg.allowUnsafe.includes(c))", "OPT_IN.filter(() => true)"),
    ("opt-in-one-name-enables-all", "hooks/core.ts", "OPT_IN.filter(c => cfg.allowUnsafe.includes(c))", "OPT_IN.filter(() => cfg.allowUnsafe.length > 0)"),
    ("opt-in-parse-accepts-any-name", "hooks/core.ts", ".filter(n => (OPT_IN as readonly string[]).includes(n))", ".filter(n => n !== '')"),
    ("opt-in-refusal-silent-allow", "hooks/core.ts", "if ((OPT_IN as readonly string[]).includes(command) && !allowedNow(cfg).includes(command)) {", "if (false) {"),
    ("never-list-removed", "hooks/core.ts", "if (NEVER.includes(command))", "if (false)"),
    ("live-list-ignored", "hooks/core.ts", "if (!live.some(c => c.name === cmd))", "if (false)"),
    ("live-list-error-fails-open", "hooks/core.ts", "return refused(`could not read this session's command list", "live = [{ name: command }]; if (false) return refused(`could not read this session's command list"),
    ("rate-limit-off", "hooks/core.ts", "recent.length >= cfg.burstLimit", "recent.length > 100000"),
    ("rate-limit-ignores-refused", "hooks/core.ts", "await ports.store.set(callsKey, [...recent, now] as never)", "if (false) await ports.store.set(callsKey, [...recent, now] as never)"),
    ("growth-floor-off", "hooks/core.ts", "if (g !== undefined && g < cfg.compactGrowthK) {", "if (false) {"),
    ("growth-floor-ignores-override", "hooks/core.ts", "if (!override && cfg.compactGrowthK > 0) {", "if (cfg.compactGrowthK > 0) {"),
    ("no-compact-lane-off", "hooks/core.ts", "if (hit !== undefined) return refused(", "if (false) return refused("),
    ("no-compact-lane-cached", "hooks/core.ts", "if (!(await ports.fs.exists(cfg.noCompactFile))) return { names: [] }", "if (!(await ports.fs.exists(cfg.noCompactFile))) return { names: [] }; if (cache) return cache; cache = { names: parseLaneFile(await ports.fs.read(cfg.noCompactFile)) }; return cache"),
    ("no-compact-unreadable-fails-open", "hooks/core.ts", "return { error: `could not read", "return { names: [] }; // `could not read"),
    ("interval-off", "hooks/core.ts", "if (!override && counted.length > 0 && waitMin > 0)", "if (false)"),
    ("override-lifts-cap", "hooks/core.ts", "if (mine >= cfg.maxCompactions)", "if (!override && mine >= cfg.maxCompactions)"),
    ("floor-lifted-by-override", "hooks/core.ts", "if (counted.length > 0 && sinceMin < cfg.compactFloorMin)", "if (!override && counted.length > 0 && sinceMin < cfg.compactFloorMin)"),
    ("floor-off", "hooks/core.ts", "if (counted.length > 0 && sinceMin < cfg.compactFloorMin)", "if (false)"),
    ("unconfirmed-reported-ok", "hooks/core.ts", "if (status === 'ok' && rec.confirmed === false) rec.status = 'unconfirmed'", ""),
    ("usage-not-settled", "hooks/core.ts", "apiTokensAfter ?? (await readUsageSettled())", "apiTokensAfter ?? (await readUsage())"),
    ("cap-off", "hooks/core.ts", "if (mine >= cfg.maxCompactions)", "if (false)"),
    ("subagent-allowed", "hooks/core.ts", "if (typeof e.agentId === 'string') return refused('only the main agent can run commands", "if (false) return refused('only the main agent can run commands"),
    ("then-slash-allowed", "hooks/core.ts", "if (then && (then.startsWith('/') || then.length > MAX_TEXT))", "if (false)"),
    ("abort-keeps-queue", "hooks/core.ts", "if (e.reason !== 'answer' || e.isAborted) {", "if (false) {"),
    ("runs-inside-turn-complete", "hooks/core.ts", "ports.clock.after(0, () => drain())", "await drain()"),
    ("always-confirmed", "hooks/core.ts", "if (status !== 'ok') return false", "return true"),
    ("failure-recorded-as-ok", "hooks/core.ts", "status = 'error'\n          error = r.error\n        }\n      }\n    } else {", "status = 'ok'\n          error = r.error\n        }\n      }\n    } else {"),
    ("compact-never-uses-session-compact", "hooks/core.ts", "const interactive = !cfg.viaCommandRun && (await ports.session.surfaces().catch(() => [] as readonly string[])).length > 0", "const interactive = false"),
    ("then-never-submitted", "hooks/core.ts", "if (thenText) {", "if (false && thenText) {"),
    ("args-unchecked", "hooks/core.ts", "if (bad) return refused(bad)", ""),
]

def run(cmd, cwd, env):
    p = subprocess.run(cmd, cwd=cwd, env=env, capture_output=True, text=True, timeout=170)
    return p.returncode, p.stdout + p.stderr

def main():
    base_home = tempfile.mkdtemp(prefix="selfctl-fi-home-")
    env = dict(os.environ, HOME=base_home)
    work = tempfile.mkdtemp(prefix="selfctl-fi-")
    results = []
    # control: the unmutated copy must be green
    ctl = os.path.join(work, "control")
    shutil.copytree(SRC, ctl, ignore=shutil.ignore_patterns(".git", "types", "node_modules"))
    rc, out = run([CLAUDE, "plugin", "test", ctl], work, env)
    m = re.search(r"(\d+) pass\s+(\d+) fail", out)
    print(f"control: rc={rc} {m.group(0).split() if m else out[-300:]}")
    if rc != 0:
        sys.exit("control run is not green; fix that first")
    caught = 0
    for name, rel, old, new in MUTANTS:
        d = os.path.join(work, name)
        shutil.copytree(SRC, d, ignore=shutil.ignore_patterns(".git", "types", "node_modules"))
        path = os.path.join(d, rel)
        text = open(path).read()
        if text.count(old) != 1:
            results.append((name, "BAD-MUTANT (pattern found %d times)" % text.count(old), []))
            continue
        text = text.replace(old, new)
        if "cache" in new and "let cache" not in text:
            text = text.replace("export function createSelfctl(cfg: Config) {", "export function createSelfctl(cfg: Config) {\n  let cache: { names: string[] } | undefined", 1)
        open(path, "w").write(text)
        rc, out = run([CLAUDE, "plugin", "test", d], work, env)
        failed = re.findall(r"^\(fail\) (.*?) \[", out, re.M)
        if rc != 0 and failed:
            caught += 1
            results.append((name, "CAUGHT", failed))
        elif rc != 0:
            results.append((name, "RED but no failing test named (compile error?)", [out[-200:]]))
        else:
            results.append((name, "SURVIVED (suite stayed green)", []))
    for name, verdict, failed in results:
        print(f"{verdict:12} {name}")
        for f in failed[:3]:
            print(f"             red: {f}")
    print(f"{caught} of {len(MUTANTS)} mutants caught")
    shutil.rmtree(base_home, ignore_errors=True)
    shutil.rmtree(work, ignore_errors=True)
    sys.exit(0 if caught == len(MUTANTS) else 1)

main()
