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
| `extensions/router/` | yes | the model router (below) |
| `extensions/omarchy-system-theme.ts` | yes | follows the desktop's light/dark mode |
| `themes/omarchy-system.json` | yes | a pi theme matching the desktop palette |
| `extensions/fleet.ts` | no: a symlink into fleet-stack | `/fleet-status`, `/fleet-pack` |
| `extensions/herdr-agent-state.ts` | no: herdr installs and overwrites it | reports pi's state (working, idle, blocked) to the herdr terminal |
| `extensions/worktrunk.ts` | no: worktrunk installs it | marks branches an agent is working in `wt list` |
| `skills/` | no: links to the OS's skills | `omarchy`, `diagnose-crash`, `omarchy-app` from `/usr/share/omarchy` |
| `git/`, `npm/` | no | packages pi installed (`pi list`) |
| `router.json` | no, ever | the router's exclusion list and preferences (below) |
| `auth.json`, `mcp-auth.json`, `models-store.json`, `trust.json`, `router.db`, `sessions/` | no, ever | credentials, caches, per-machine state, transcripts |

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

`extensions/router/` registers virtual models under a `router` provider:

- `router/auto`: every chat model pi has credentials for.
- `router/<provider>`: the same routing, limited to one provider's models. One appears for each
  provider with credentials, so logging in to a new provider adds it with no edit here.

No model, provider, plan or price is written in the code. On every request, including tool
follow-ups, a classifier model reads the task, the recent turns and the context size. For each
candidate it also reads the list price, context window and recent health, the provider's health
and newest diagnostic, what each provider has cost, the user's notes and preferences, and the
attempts that already failed on this task. It picks the model and the thinking level. Without a
classifier, or when it is slow or fails, the router keeps the current model unless it failed on
this task, and otherwise moves to one that has not.

When a request fails, the router takes the failed reply out of the model's context and the turn
continues, so the next pick sees the failure. Three failures that will not clear by themselves
(out of credits, authentication, a missing model) end the turn with one message. When every
candidate is rate limited, the router waits. If a provider reported its reset time, it waits for
that, up to six hours. Otherwise it backs off for up to thirty minutes. The wait shows only in
the footer, so in `-p` or JSON mode a waiting pane prints nothing and looks busy. A session pinned
to one physical model is left to pi.

A compaction summary is a `direct` request. The classifier picks its model from the same health
data, and pi retries that pick on failure. When another extension supplies the summary text, as
fleet lanes do, no model is called.

Every reply is recorded in `~/.pi/agent/router.db`, a SQLite file shared by every pi process on
the machine: outcome, error text, tokens, cost and small provider diagnostics such as
`claude-code.rate-limit`. That is the health the classifier reads.

`~/.pi/agent/router.json` is the user's own file, never tracked:

```json
{
	"exclude": ["provider-id"],
	"preferences": ["plain sentences the classifier weighs"],
	"aliases": { "old-name": "provider-id" }
}
```

Commands:

- `/router-status`: the health the router sees.
- `/router-note <about> <text>`: a fact for the classifier, such as credits added.
- `/router-notes-clear`: forget every note.
- `/router-exclude [--remove] <provider>`: edit the exclusion list.

The classifier is `typesafe/jev-latest`. Without those credentials the router still runs on its
fallback. It grew out of pi's own `examples/extensions/jev-router.ts`.

What it is not: part of fleet-stack. A fleet takes its lane model from the core pack's README
(`fleet` § 1). On this machine that is `router/auto` for most repos.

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
ln -s ~/pi-config/extensions/router ~/.pi/agent/extensions/router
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
