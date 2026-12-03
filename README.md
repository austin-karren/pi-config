# pi-config

The tracked parts of one person's `~/.pi/agent`: how [pi](https://github.com/earendil-works/pi)
is set up on the machine that runs [fleet-stack](https://github.com/austin-karren/fleet-stack).
Published so a fleet-stack reader can see the whole harness behind the method, not because any
of it is recommended.

**Experimental.** Every piece here changes often, some of it is held together by one script,
and the router depends on a classifier only its author has credentials for. Copy ideas, not
files.

## What is in `~/.pi/agent`

| Path | Tracked here | What it is |
| --- | --- | --- |
| `settings.json` | yes | default model (`router/auto`), thinking level, installed packages, theme |
| `mcp.json` | yes, servers only | the MCP servers pi connects to (per-install OAuth fields stripped) |
| `extensions/router.ts` | yes | the model router (below) |
| `extensions/omarchy-system-theme.ts` | yes | follows the desktop's light/dark mode |
| `themes/omarchy-system.json` | yes | a pi theme matching the desktop palette |
| `extensions/fleet.ts` | no: a symlink into fleet-stack | `/fleet-status`, `/fleet-pack` |
| `extensions/herdr-agent-state.ts` | no: herdr installs and overwrites it | reports pi's state (working, idle, blocked) to the herdr terminal |
| `extensions/worktrunk.ts` | no: worktrunk installs it | marks branches an agent is working in `wt list` |
| `skills/` | no: links to the OS's skills | `omarchy`, `diagnose-crash`, `omarchy-app` from `/usr/share/omarchy` |
| `git/`, `npm/` | no | packages pi installed (`pi list`) |
| `auth.json`, `mcp-auth.json`, `models-store.json`, `trust.json`, `router-facts.json`, `sessions/` | no, ever | credentials, caches, per-machine state, transcripts |

Skills do not live here. pi reads them from `~/.agents/skills`, which fleet-stack's `install.sh`
fills from fleet-stack, a private core pack and per-repo packs.

## Packages

Installed with `pi install` and recorded in `settings.json`:

- **[pi-claude-code](https://github.com/earendil-works/pi-claude-code)**: routes Claude model
  requests through the Claude Code CLI, so a Claude subscription pays for them. Its replies carry
  a `claude-code.rate-limit` diagnostic that fleet-stack's `plan-usage.sh` reads to know how much
  of the 5-hour and 7-day windows is left. The package's own README says its future is uncertain.
- **[TokenEconomizer](https://github.com/microsoft/TokenEconomizer)**: Microsoft's cost-control
  plugin. Installed to try; not something the fleet relies on.

## The router

`extensions/router.ts` registers three virtual models under a `router` provider:

- `router/auto`: Claude (through pi-claude-code) and xAI's Grok, picked per turn.
- `router/claude`: Claude only, for work that must not leave Anthropic.
- `router/xai`: Grok only.

On every message the user writes, a small classifier model sees the prompt, the recent turns,
the current model, the phase of the task, the context size, what each subscription has left and
a short `PREFERENCES` list, and picks the lead model, the implementer model and the thinking
level. After the lead's first edit the session moves to the implementer until the next user
message, because every switch costs a prompt-cache miss. A provider that answers 402 is left out
for fifteen minutes. Usage comes from `plan-usage.sh` (Claude) and the catalog price of this
month's xAI replies in `~/.pi/agent/sessions` (Grok).

It grew out of pi's own `examples/extensions/jev-router.ts`. The classifier is `typesafe/jev-latest`;
without those credentials the router keeps the session's model and implements on Sonnet. Model
ids, the budget lines and the preferences are constants at the top of the file.

What it is not: part of fleet-stack. A fleet takes its lane model from the core pack's README
(`fleet` § 1); on this machine that is `router/auto` for most repos and a fixed Opus id for work
on fleet-stack itself, because the router under-picked for skills and infrastructure work.

## MCP servers

`mcp.json` names three remote servers, all through pi's codemode: Stripe (docs and API), Linear
(the task source for one repo) and Slack (messages). OAuth state lives in `mcp-auth.json`, which
is not tracked.

## Desktop

`omarchy-system-theme.ts` watches `~/.config/omarchy/current/theme/light.mode` and switches pi's
theme to match; `themes/omarchy-system.json` is the palette. Both are specific to
[Omarchy](https://omarchy.org); on another desktop delete them.

## Install

```
git clone https://github.com/austin-karren/pi-config ~/pi-config
ln -s ~/pi-config/extensions/router.ts ~/.pi/agent/extensions/router.ts
ln -s ~/pi-config/extensions/omarchy-system-theme.ts ~/.pi/agent/extensions/omarchy-system-theme.ts
ln -s ~/pi-config/themes/omarchy-system.json ~/.pi/agent/themes/omarchy-system.json
```

`settings.json` and `mcp.json` are references: merge what you want into your own, then
`pi install` each package and `pi mcp login` each server. `/reload` in pi picks up edits to a
linked extension.

## How it relates to fleet-stack

fleet-stack's method assumes a harness that reads skills from a folder, takes a prompt from a
terminal, and exposes its context usage. pi does all three on its own. Two fleet-stack scripts
also lean on things in this setup that are not pi itself:

- `pi-ready.sh` and `beat.sh` read the terminal's agent state through `hc get`; that state is
  reported by herdr's own `herdr-agent-state.ts`, which `herdr` installs into
  `~/.pi/agent/extensions/` and keeps current.
- `plan-usage.sh` and the sweep worker's RED rule read the `claude-code.rate-limit` diagnostic
  that only `pi-claude-code` emits. Without that package, plan usage is unknown and the sweep
  skips the check.

Both are named in fleet-stack's README under What runs it.
