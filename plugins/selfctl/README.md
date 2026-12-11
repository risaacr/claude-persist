# selfctl: a lane runs a slash command on itself, without typing into its own tmux pane

A Claude Code mod (a plugin with a TypeScript hooks module; Claude Code 2.1.287 or later, built and measured on 2.1.340).
It registers two tools the model sees as `mcp__selfctl__run` and `mcp__selfctl__status`. The model asks for `/compact keep: ...`,
`/clear`, `/autocompact`, `/recap`, `/context` or `/rename` (the default allowlist; `/effort`, `/model` and `/fast` exist behind an opt-in, below); the mod checks the request, queues it, and runs it
when the turn ends, then writes what actually happened (tokens before and after, model, new session id, the text or the
error) to the store and a per-session log. It replaces the `self-compact` script's habit of `tmux send-keys`-ing `/compact` into the pane.

Spec and evidence: `isaac-workspace-corpus/reference/research/agent-self-slash-commands-2026-11-15.md`
(Isaac's ruling 2026-12-09 07:15: build it).

Where it lives: `~/projects/claude-persist/plugins/selfctl`, the second plugin of the `claude-persist` directory marketplace
(`~/projects/claude-persist`, registered by Ansible in `claude_code_plugin_marketplaces`). `~/projects/claude-plugins` was not used: its
`plugins/claude-persist` is a dangling symlink to a WSL path and nothing registers its `life-plugins` marketplace.

## The tool

```
mcp__selfctl__run  { command, args?, then?, override? }
mcp__selfctl__status {}
```

| field | meaning |
|---|---|
| `command` | by default `compact`, `clear`, `autocompact`, `recap`, `context`, `rename` (slash and capitals tolerated). `effort`, `model` and `fast` are refused unless an operator opted in (below). Anything else is refused; `login logout rewind resume exit` are refused by name. |
| `args` | what you would type after the name. `compact`: what the summary must keep. The other commands take a short value (letters, digits `. _ : [ ] -` and space, 100 characters); `clear` takes none; `rename` takes a name. |
| `then` | optional plain text submitted as your next prompt after the command ran (as the user, so you keep working). It cannot start with `/` (`$.prompt.submit` refuses that). Without it the session waits for a new prompt. |
| `override` | skips only the 90-minute compaction wait (see below). |

`status` returns the queue, compactions used and minutes since the last, the last result, the log path and the session's live
command list.

What happens, in order:

1. `tool.call` validates and queues. It runs nothing (the engine refuses `$.command.run` and `$.session.compact` from a hook the turn waits on).
   The model is told to end its turn with one short line.
2. At `turn.complete`, if the turn answered normally, the mod starts the run outside the hook (`$.clock.after(0, ...)`). If the turn was
   interrupted (Esc) or errored, the queue is dropped and the drop is logged. A sub-agent's turn ending is ignored.
3. `compact`: interactive sessions use `$.session.compact({instructions})` (retrying while the session is not idle, then falling back to
   `$.command.run`); a headless host uses `$.command.run` only. Every other command is `$.command.run`.
4. The outcome is appended to `~/corpus/isaac-workspace-corpus/var/lib/selfctl/<session-id>.jsonl` and written to `$.store`
   (`selfctl.last.<session>`, `selfctl.last.lane.<lane>`). Events: `queued`, `refused`, `dropped`, `result`, `then_submitted`.
   A `result` row has `status` (`ok`, `unconfirmed`, `skipped`, `error`), `confirmed` (true/false/null), `tokensBefore`, `tokensAfter`,
   `modelBefore`, `modelAfter`, `sessionAfter`, `via`, `text`, `error`, `durationMs`, `draftBefore`, `draftAfter`.
   A command that ran but changed nothing (a `/model` dialog answered No, a compact that freed nothing) is `unconfirmed`, never `ok`.
   `/clear` outcomes are logged under the OLD session id (the new id is `sessionAfter`).

## Safety

| check | rule | tested by |
|---|---|---|
| allowlist | the six default commands only, and each must also be in the live `$.command.list()` (an unreadable list refuses) | `allowlist`, `live command list` tests |
| opt-in only: `effort`, `model`, `fast` | refused by default, with the reason and the opt-in name. `effort` and `model` are SAVED by Claude Code as the machine default for every future session (measured, fact 6), `model` also blocks on a dialog (fact 7), `fast` spends metered credits (Isaac bans offering it). `SELFCTL_ALLOW_UNSAFE=effort,model` in the Claude process environment enables exactly the names it lists; other names in it are dropped; nothing sets it by default | `default: effort, model and fast are refused`, `opt-in enables only the commands it names`, `SELFCTL_ALLOW_UNSAFE parsing` tests |
| sub-agents | refused: only the main agent runs commands on the session | `a sub-agent cannot queue` |
| rate limit | at most 5 requests per 60 s per session, refused and malformed ones counting too | `rate limit` tests |
| no-compact lanes | the lane (tmux session name of the pane) or the session id listed in `etc/no-compact-lanes.txt` (read at every call; `#` comments; one name per line): `compact` AND `clear` refused. A missing file means no restriction; an unreadable one refuses | `no-compact lane` tests |
| one compaction per 90 minutes | per lane (per session id when there is no tmux lane). `override: true` skips it, only when the person asked you to compact now (since 2026-12-11 a task end does NOT lift it: `self-compact --taskend` keeps the cooldown too) | `90 minutes` test |
| growth floor | a compact needs +150k since the session started or last compacted (`plugin.json` `compactGrowthK`; base = `/tmp/ctx-base-<session>`, the file the prompt hook keeps and `self-compact --taskend` reads; no base or no reading = cannot measure, not refused). `override: true` skips it. Added 2026-12-11: selfctl had 30 compact calls in 2 days, 14 with override, with no growth check and a task-end text that said +75k | `growth floor` tests |
| 15-minute floor | no compaction within 15 minutes of the last, override or not (the `--taskend` rule) | `15-minute floor` test |
| cap | 3 compactions per session id; `override` does not lift it. A compaction that failed or was dropped does not count | `90 minutes` and `failed` tests |
| queue | at most 3 queued commands, one compact | `bounded` test |

Options (`userConfig`): `maxCompactions` 3, `compactIntervalMinutes` 90, `compactFloorMinutes` 15, `burstLimit` 5, `burstWindowSeconds` 60.
Environment (read once): `SELFCTL_ALLOW_UNSAFE` (opt-in list above; nothing sets it), and for tests `SELFCTL_LOG_DIR`, `SELFCTL_NOCOMPACT_FILE`, `SELFCTL_LANE`, `SELFCTL_COMPACT_VIA=command`
(compact through `/compact` instead of `$.session.compact`, to measure that path).

## Measured facts (2026-12-09, Claude Code 2.1.340, interactive claude in a scratch tmux pane, `--plugin-dir`, haiku/sonnet, cwd under /tmp)

These answer OPEN GAP 1 and OPEN GAP 4 of the research note. Quote them with the date; the build moves.

1. **`$.command.list()` interactively returns 151 commands on this machine** (built-ins plus user skills and plugin commands), and it INCLUDES
   `login`, `logout`, `rewind`, `resume`, `exit`, `config`, `plugin`, `mcp`, `hooks`, `permissions`, `restart`, `rate-limit-options` and the commands we allow.
   Headless it returned 57 without those (research note, 2.1.325). So interactively the live list is not a safety boundary; the allowlist is.
2. **The tool works in the TUI**: the model sees `mcp__selfctl__run` at once (not deferred), calls it, the call returns the queued text, the turn ends, and the
   command runs. The lane name resolves from `$TMUX_PANE` (`tmux display -p -t $TMUX_PANE '#S'`).
3. **`/compact` with instructions, through `$.session.compact({instructions})`: works.** Three runs with `keep_only_the_word_BANANA`:
   on Sonnet 5.5 (session a) 51,994 tokens before, 7,360 after (the API's own count), `compact_boundary` `trigger: manual`, the summary was exactly `BANANA`, and the `then` prompt
   ("reply with the one word you were told to keep") was answered `BANANA`, in 0.8 s. On Haiku 5.5 (session c, final code) 48,545 before, 7,436 after, 8.7 s, and the model answered `BANANA`, but the summary was the standard
   structured one, quoting the instruction under "All user messages" rather than obeying it.
4. **`/compact` through `$.command.run('compact', args)` in the TUI: runs, and the instruction reaches the summarizer the same way.** (`SELFCTL_COMPACT_VIA=command`, Haiku, session b): 48,386 before, 8,040 after (`compact_boundary` `postTokens`), 8.8 s; the transcript shows
   `/compact keep_only_the_word_BANANA` as typed and the summary lists the instruction among the user's messages, exactly as in the Haiku `session.compact` run. So the two paths behaved alike (I first read this as command.run ignoring
   instructions; that was wrong, the difference between runs was the summarizer model). How strongly a summary obeys an instruction depends on the model; a "keep: open asks, lane state" request is advice, not a filter.
   Not measured: `command.run('compact')` on Sonnet or Opus. `session.compact` is still preferred because it returns `tokensBefore`/`tokensAfter` itself (`command.run` leaves the size unreported for a moment).
5. **`/clear` works**: new session id (`sessionAfter`), the mod's hooks survived (the queue and the `then` ran in the new session), and the `then` prompt was answered. `$.session.usage()` reports no
   context size for a moment afterwards, so the mod asks again for up to 3 seconds.
6. **`/effort low` works and is SAVED**: the transcript says "Set effort level to low (saved as your default for new sessions)", the status line changed, and Claude Code wrote
   `modelSettings.<model>.effortLevel` into the shared `~/.claude/settings.json`. Same for `/model`: it wrote `model`. A lane that sets `effort low` therefore changes the default for EVERY
   future session of that model on this machine until someone sets it back. (My test did this to the live file twice and I put the keys back by hand; see the report.)
7. **`/model <id>` opens a blocking dialog** in the TUI ("Switch model? ... This conversation is cached for the current model ... the full history gets re-read", 1 Yes / 2 No), at 8k tokens of context
   too. `$.command.run` does not resolve until a person answers (it sat 23-34 s until I pressed a key). Answering No resolves it without an error ("Kept model as Sonnet 5.5"), which the mod records as `unconfirmed`.
   So `/model` needs a person at the pane (or stays on tmux) for now; the tool says so in its description and in the queued text.
8. **Text half-typed in the prompt box (OPEN GAP 4): it survives.** With a draft in the box, `$.prompt.read()` returned the same draft before and after `/model`, `/compact` (session.compact) and `/clear`;
   the command executed anyway (it is not deferred or merged with the draft), the `then` prompt went in as its own turn, and the draft was still in the box afterwards, unsent. During the `/model` dialog the box is hidden but keeps its text.
   The mod records `draftBefore` / `draftAfter` on every result so this stays observable. It does not wait for an empty box.
9. **Refusals in the TUI** reach the model as tool errors (`is_error`): the no-compact lane (compact and clear, file edited between calls), the 90-minute wait ("the last was 1 minutes ago, try again in 89"), the 15-minute floor with `override: true`.
10. Not measured: `session.receive` on an idle peer (OPEN GAP 2; peer control not built), whether #102134 is fixed (OPEN GAP 3), the rate limit in the TUI (handler tests only).

## How a lane calls it

Today the corpus rule says: at the end of the task, update the handoff and the daily log, then run `self-compact "keep: <open asks, lane state, live builders>"`
(or `self-compact --taskend "keep: ..."` past +150k of growth) as the turn's last tool call, which types `/compact` into the pane. With selfctl loaded the same step is:

```
mcp__selfctl__run { command: "compact",
                    args: "keep: <open asks, lane state, live builders>",
                    then: "Compaction done. Re-read your handoff file and continue with the next task." }
```

and add `override: true` only when Isaac asked you to compact now (it skips the +150k floor and the 90-minute wait; the 15-minute floor and the cap of 3 still hold); a task end past +150k needs no override. At a true topic switch do not compact: write the handoff and run `self-compact --handoff <file>`. The lane says one line
("Compacting now, resuming from the handoff") and ends its turn; it starts no other tool call. After the turn ends the compaction runs, the `then` text arrives as the next
prompt, and `mcp__selfctl__status` (or the last row of `var/lib/selfctl/<session>.jsonl`) shows `confirmed: true` with `tokensBefore` and `tokensAfter`. A refusal comes back as an error:
a no-compact lane (`chat`, `conversation`) stops there and does not retry; a too-soon refusal says when to try again. `/clear` is for a TRUE topic switch (Isaac voice 2026-12-11 05:27: clear at true topic switches; before that: compact, never clear, 2026-11-16): write the handoff and
use `self-compact --handoff <file>`, which also tells the fresh session to read it; call `clear` here only when Isaac asked. `effort`, `model` and `fast` are not available to a lane.
`self-compact` stays as the fallback for a pane without the mod (it types the command) and for `--restart`/`--fresh` (process restarts, which this mod cannot do).

## Install

The marketplace is a directory marketplace, so the plugin is whatever the checked-out branch of `~/projects/claude-persist` holds.

```bash
# 1. land the plugin (the marketplace repo; on branch selfctl-mod until then)
cd ~/projects/claude-persist && git checkout main && git merge --ff-only selfctl-mod && git push origin main

# 2. land the Ansible change (infrastructure repo, branch selfctl-mod: adds selfctl@claude-persist to claude_code_plugins)
cd ~/projects/infrastructure && git merge --ff-only selfctl-mod    # or the usual route

# 3. look first, then apply
cd ~/projects/infrastructure
ansible-playbook -i inventory/hosts.yml desktop.yml --tags claude-code --check --diff
ansible-playbook -i inventory/hosts.yml desktop.yml --tags claude-code
```

The role's `Install enabled plugins` task runs `claude plugin install selfctl@claude-persist` (user scope) and its update task moves it when `version` in
`.claude-plugin/marketplace.json` changes (bump it to ship a fix). Without Ansible, the same by hand: `claude plugin marketplace update claude-persist && claude plugin install selfctl@claude-persist`.
A running lane does NOT get the mod until its Claude process restarts (`lane-restart`) or someone types `/reload-plugins` in the pane; new sessions load it at start. Check a lane with
`mcp__selfctl__status` or `claude plugin list`. Roll back: `claude plugin disable selfctl@claude-persist` (or remove the line from `claude_code_plugins` and `claude plugin uninstall selfctl@claude-persist`).

## Tests

```bash
cd ~/projects/claude-persist/plugins/selfctl
claude plugin validate .          # manifest + what the module calls
claude plugin test .              # 39 handler tests on stubbed ports (in-memory store, files, clock)
PATH=$HOME/.local/share/typecheck-hook/node_modules/.bin:$PATH tsc -p . --noEmit   # needs .claude-plugin/types/, which the engine lays when it loads the mod
python3 tests/fault_inject.py --claude "$(command -v claude)"   # 32 mutants; each removes one safety check and must turn the suite red
```

The tests call no real tool and touch no real file: every port (`$.store`, `$.fs`, `$.command`, `$.session`, `$.prompt`, `$.clock`) is a stub.
The real-pane run (scratch tmux session `test-selfctl-*`, `--plugin-dir`, stub `voice-msg ntfy-send vr agent-tmux` first on PATH) is described in the measured facts above;
its logs were `/tmp/selfctl-scratch/log*`.

## Not built (second phase)

Peer control (an HMAC envelope over cross-session messaging that makes another lane's mod run a command, with `session.receive` returning `{consumed}` and an acked nonce) was skipped:
the first phase surfaced three findings that change the design first (items 4, 6, 7 above). No `agent-tmux cmd` subcommand, as instructed.
`effort`/`model`/`fast` are implemented and tested but gated off (2026-12-09 coordinator ruling). A better `effort`/`model` than `/effort`/`/model` is probably a `turn.step` override (`next({...e, model})`, `next({...e, effort})`): session-scoped, no settings write, no dialog.
It was not built or measured.
