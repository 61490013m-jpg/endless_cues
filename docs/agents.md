# Endless Cues for agents

Endless Cues has an assistant built in, but you do not have to use it. Claude Code, Codex, your own scripts or any
other agent can work on a show from outside the app: read it, change it, check it, and (while you rehearse) run it.
This page is everything such an agent needs. Point your agent at it.

There are four ways in. Use whichever suits the job; they all change the show through the same checked edit
operations, so none of them can leave a show the app cannot open.

| Way in | When | What it can do |
|---|---|---|
| [**The show file**](#1-the-show-file) | The show is a folder of plain JSON. Edit it with anything, app open or not. | Everything about the show. With the app open, your edit arrives in it for review. |
| [**The `ec` command line**](#2-the-ec-command-line) | No app running: scripts, CI, a terminal. | Validate, outline, diff, dry-run, apply edit operations, check the rig, import QLab. |
| [**MCP**](#3-mcp-claude-code-codex) | Claude Code, Codex, any MCP client. | The assistant's own tools, plus (to the running app) the live show: its state, its log, GO. |
| [**The HTTP API**](#4-the-http-api) | Your own programs, against the running app. | Live state, a stream of events, proposals, check and dry-run, running the show, save. |

## Turning it on

In the app: **Settings ▸ Assistant ▸ Let coding agents work on the show**. It is this computer's setting and off until
you switch it on ([00-defaults](specs/00-defaults.md)). Until then the app answers no agent, reads in no change made to
`show.json` and offers no API. (It still notices one, says so, and never saves over it unasked: section 1. The show
file and the `ec` command line need no switch: they do not touch the running app.)

**Settings ▸ Assistant ▸ Apply at once** decides what happens to a change an agent makes: off (the default), it waits
for you in the cue list, each change with its own Accept and Reject; on, it lands at once, as one undoable edit. Never
in Show mode.

## The rules

- **A person runs the performance.** In Show mode an agent can read everything (the state, the events, the log) and
  change nothing: no GO, no edit. In Edit mode it can run the show as you would.
- **What an agent changes waits for you**, unless you have switched on *Apply at once*. It shows in the cue list where
  each change happens, and you take what you want.
- **Nothing is kept until it is saved.** An accepted change is an ordinary unsaved edit: undo takes it back. An agent
  can save through the API (a new version); a show that has never been saved is saved by a person the first time.
- **No equipment is sent a command by an agent.** A cue that sends one does, when it is played. (`ec try` at a
  terminal is a person trying a device.)
- **The app's own assistant never runs the show.** These live powers are for agents you run yourself.

## 1. The show file

A show is a folder, `My Show.ecshow/`, and its `show.json` is the whole show: cue lists, cues, buses, devices,
settings. It is plain JSON, two-space indented, keys always in the same order, written to be read and diffed. Its
format is [specs/03-show-file.md](specs/03-show-file.md); every cue type's fields are in
`GET /api/reference` (or the `read_reference` tool), from [`core/show/cue-types.ts`](../core/show/cue-types.ts), and
`ec outline` shows a show as the assistant sees it.

**With the app open** (and agents let in): the app watches `show.json`. When it changes, the app works out what you
changed since it last saved or read the file, brings only that onto the show as it is in the window (so unsaved
changes made in the window are kept), and shows it as a proposal in the cue list. A change it cannot bring across on
its own (a list added) is offered with the file as a whole, and the proposal says so. The app's own saves are not
taken for changes. If the show changes in the window while the proposal waits, Accept brings it onto the show as it is
then; only where both changed the same thing is it refused, in words.

**With agents not let in**, the app still watches `show.json`, reads nothing in, and says above the cue list that the
file changed and what changed, with *Turn on* (agents let in from then on) and *Reload from disk* (the change brought
in once, the window's unsaved changes kept, as an undoable edit).

**Saving never writes over a change made outside in silence.** While a change to `show.json` has not been accepted or
turned down, Save in the app asks: *Bring It In and Save* (when the file's change and the window's can both be kept),
*Keep Mine and Save*, or *Cancel*. Whatever the file held before a save writes over it is kept as a version (author
`outside`). `POST /api/save` is refused (409) while such a change waits.

**Tips for editing it by hand:**

- Keep every `id` you did not mean to change. A cue is matched by its id, so a renamed or renumbered cue is a change,
  not a removal and an addition. A new cue needs a new id: anything unique, such as `c_` and eight hex digits.
- Run `ec validate My.ecshow` after editing: it says what would not work in a performance.
- With the app closed, prefer `ec apply` (below): it checks each operation and saves a version.

## 2. The `ec` command line

`node bin/ec.js` from a checkout (from an installed app: the line **Help ▸ The Command Line (ec)…** shows for this
computer; it needs no switch). No window, no Electron.

```bash
ec outline  My.ecshow                 # every cue, as the assistant is shown it
ec validate My.ecshow                 # what would not work; exit code 1 if anything is broken
ec simulate My.ecshow [from] [gos]    # a dry run of pressing GO, second by second
ec apply    My.ecshow ops.json "note" # edit operations, checked, applied whole or not at all, saved as a version
ec diff     A.ecshow B.ecshow         # what changed, in an operator's words
ec check    My.ecshow [--ask]         # is it ready (the rows a folder can answer; --ask asks each device once)
ec devices  My.ecshow                 # the equipment and its commands
ec import-qlab Show.qlab5 [folder]    # what comes across from a QLab workspace, and the show it makes
```

`ec apply` is for a show that is not open in the app. Its operations are the ones below.

## 3. MCP (Claude Code, Codex)

Settings ▸ Assistant shows the exact line for this computer. For Claude Code it is:

```bash
claude mcp add endless-cues -- <the line Settings ▸ Assistant shows>
```

Then ask Claude for what you want ("in Scene 4, make Wave 3 fade in over four seconds", "GO, and tell me when 4.5
ends"). With the app open it works on the show that is open; with `--show My.ecshow` it works on a folder alone.

Its tools are the built-in assistant's (`read_show`, `find_cues`, `read_reference`, `edit_show`, `check_show`,
`simulate`, `propose_changes`, `rig_status`, `ask_device`, …), and, against the running app, three more:

| Tool | What it does |
|---|---|
| `live_state` | The show as it is playing: the mode, the cue standing by, each cue playing (elapsed, total, paused), unsaved changes, a change waiting for review, the Rig's summary. |
| `control` | Run the show (Edit mode only): `go`, `playhead`, `jump`, `start`, `stop`, `pause`, `resume`, `load`, `fadeall`, `panic`, `reset`, `level`, `bus`, `master`. |
| `show_log` | The show log since a line: every GO and what it started, cues starting and stopping, problems, saves. |

## 4. The HTTP API

The running app serves it on `127.0.0.1` only, on a port of the system's choosing, while agents are let in.

**Finding it.** The app writes where it is to a file only you can read:

| | |
|---|---|
| macOS | `~/Library/Application Support/EndlessCues/agent-bridge.json` |
| Windows | `%APPDATA%\EndlessCues\agent-bridge.json` |
| Linux | `~/.config/EndlessCues/agent-bridge.json` |

It holds `{ "port": …, "token": … }`. Send the token with every request, as `Authorization: Bearer <token>`. A
request from a web page (one with an `Origin` header) is refused, so a site in your browser cannot reach it. Name
yourself with `X-EC-Client: my script`: the review and the show log say who did what.

```bash
B=~/Library/Application\ Support/EndlessCues/agent-bridge.json
PORT=$(jq -r .port "$B"); TOKEN=$(jq -r .token "$B")
api() { curl -s -H "Authorization: Bearer $TOKEN" -H "X-EC-Client: my script" -H 'content-type: application/json' "http://127.0.0.1:$PORT$@"; }

api /api                                   # what it offers
api /api/state                             # what is playing
api /api/control -d '{"op":"go"}'          # GO
api /api/propose -d '{"summary":"quieter wind","ops":[{"op":"cue.set","id":"#2","props":{"gainDb":-12}}]}'
```

### Routes

| | | |
|---|---|---|
| `GET` | `/api` | The routes and the controls, and where this page is. |
| `GET` | `/api/state` | The show as it is playing (as `live_state`). |
| `GET` | `/api/events` | A stream (`text/event-stream`): `state` whenever it changes (at most ten a second), `log` for each new line of the show log. |
| `GET` | `/api/log?since=N` | The show log after line `N`. |
| `GET` | `/api/show` | The show document as the app has it (unsaved changes included) and its `hash`. |
| `GET` | `/api/outline` | Every cue, as the assistant is shown it. |
| `GET` | `/api/reference` | The edit operations and every cue type's fields. |
| `POST` | `/api/propose` | `{ ops, summary }`: edit operations, checked, staged for review (or applied, with *Apply at once*). Answers `{ proposal, applied, changes }`. |
| `POST` | `/api/check` | `{ ops? }`: what would not work in a performance, with these operations or as it is. |
| `POST` | `/api/simulate` | `{ from?, gos?, gap?, ops? }`: a dry run of pressing GO, second by second (with these operations first, if given). |
| `POST` | `/api/control` | `{ op, … }`: run the show (Edit mode only). |
| `POST` | `/api/accept` | `{ keys? }`: accept the waiting change, or some of it (as a person would). |
| `POST` | `/api/reject` | `{ keys? }`: turn it down, or some of it. |
| `POST` | `/api/save` | `{ note? }`: save the show as a new version. |
| `POST` | `/api/tool` | `{ name, input, session? }`: any of the assistant's tools by name. A `session` keeps a private draft across calls, as the MCP server does. |

A refusal comes back with its reason as `{ "error": "…" }`: `403` agents are not let in (or no token), `404` no such
route or nothing waiting, `409` not now (Show mode, a show with no folder), `422` the operations do not fit the show.

### Controls

| `op` | Takes | Does |
|---|---|---|
| `go` | | GO: the cue standing by, and what continues from it. |
| `playhead` | `id` or `number` | Stand by on that cue. |
| `jump` | `number` | Stand by on a cue by number, or on a section by its name. |
| `start` | `id` or `number` | Start that cue and what continues from it; the playhead stays. |
| `stop` / `pause` / `resume` | `id` or `number`, or nothing | That cue, or every cue. `stop` with `fade: true` fades it out first. |
| `load` | `secs`, `id?` | Load to Time: the cue standing by (or that one) starts this far in. |
| `fadeall` | `secs` | Fade everything out and stop it. |
| `panic` | | Stop everything now. |
| `reset` | | Stop everything and put the show back as it was saved to play. |
| `level` | `id`, `db` | One playing cue's level, for this playing only. |
| `bus` / `master` | `name`, `db` / `db` | A fader, not kept in the show. |

### Following the show

```python
import json, os, urllib.request
door = json.load(open(os.path.expanduser('~/Library/Application Support/EndlessCues/agent-bridge.json')))
req = urllib.request.Request(f"http://127.0.0.1:{door['port']}/api/events", headers={'Authorization': f"Bearer {door['token']}"})
event = None
for line in urllib.request.urlopen(req):
    line = line.decode().rstrip('\n')
    if line.startswith('event: '): event = line[7:]
    elif line.startswith('data: ') and event == 'log': print(json.loads(line[6:])['text'])
```

## Edit operations

Every change, from any of the four ways, is a list of operations ([`core/show/ops.ts`](../core/show/ops.ts);
`GET /api/reference` and `read_reference` give the full list with every field). The common ones:

```json
[
  { "op": "cue.add", "after": "#4.2", "ref": "w3", "cue": { "type": "audio", "number": "4.3", "name": "Wave 3", "file": "media/wave3.wav" } },
  { "op": "cue.add", "after": "@w3", "cue": { "type": "fade", "target": "@w3", "db": -60, "duration": 4, "stopTarget": true } },
  { "op": "cue.set", "id": "#4.5", "props": { "gainDb": -6, "continue": "auto-follow" } },
  { "op": "cue.move", "id": "#7", "after": "#3" },
  { "op": "cue.remove", "id": "#9" },
  { "op": "show.set", "path": "settings.audio.masterDb", "value": -3 }
]
```

A cue is named by its `id`, by `#` and its number (`#4.5`), or, within one list of operations, by `@` and the `ref`
given when it was added. A list is applied whole or not at all, and is refused with the reason when it does not fit.

## What has been tried

The API, the events, the controls and the watching of `show.json` are checked by the app's own test run (through the
host, and the door itself on loopback). An agent driving a real rehearsal through them has not been tried yet: tell
me what you build, and what it needed that is not here.
