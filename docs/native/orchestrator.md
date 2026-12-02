# Orchestrator (native)

`/orchestrator` turns a thread into a lead that runs other agents the way the
[herdr](https://herdr.dev) orchestrator skill does: each agent is a separate
chat session, the lead drives them with a small command set, and MonoCode tells
the lead when their work changes. It replaces the earlier plan runner, which
asked for a JSON task plan up front and then ran a fixed task graph with file
scopes on its own.

## How it behaves

- The lead is an ordinary conversation. The user can write to it at any time;
  a message sent while it works steers or queues like any other follow-up.
- Sending a message with Orchestrator selected makes the thread a lead for
  good (`orchestrator_enabled`, like Operator's `operator_enabled`). It keeps
  Operator's app actions and its access policy; it is not read-only.
- Any other local thread can delegate too, mid-session, when the user asks it
  to. Each of its turns carries a short hint (`orchestration::delegation_hint`)
  that names `agents.start` and `app help agents`, and it may call `agents.*`,
  `models.list` and `worktrees.list` without Operator. Its first successful
  `agents.start` makes it a lead for good, as a sent `/orchestrator` would
  (`Conversation::become_lead`); that result carries a `lead` note
  (`orchestration::BECAME_LEAD`) so the turn knows wake-ups follow. Plan,
  read-only and Mono turns get no hint. Remote turns get it through their
  host (see Remote projects below).
- The composer's bottom bar shows Orchestrator (the mode's icon and tint,
  after the checkout and branch) while the mode is selected and for as long as
  the thread is a lead, also one that became a lead by delegating.
- The first lead turn carries the full instructions
  (`orchestration::lead_context`); later turns carry a short reminder. A
  thread that became a lead by delegating gets only the reminder: it keeps
  the role it had and hands out what the user asked for, rather than taking
  over the herdr workflow (plan, brief, integrate) by itself.
- Agents appear on the lead's rail in the sidebar, not in the session list.
  Each can be opened and talked to directly. The rail's Stop stops the
  agent's turn like its own Stop button; the lead hears about it. Deleting an
  agent's session closes it for its lead.
- Each new agent also opens as a tab attached to its lead in the title strip,
  without taking focus (`reveal: true` selects it). One outline frames the lead
  and its agents, and only the selected tab has a fill (`shell/agent_tabs.rs`).
  Agents show their short names while the lead or an agent is in view, and fold
  to their marks otherwise or when the strip runs out of room. An agent's tab
  follows its lead's worktree scope, also when the agent has a worktree of its
  own. Dragging the lead moves the group, and an agent reorders inside it.
  Closing an agent's tab leaves it running and on the rail, and it does not
  come back by itself; opening it from the rail puts it back in the group.
  Closing the lead's tab closes the group's tabs with every agent still
  running, and opening the lead again restores them. With the lead pinned, its
  agents stay framed at the start of the strip. A lead whose tab is closed gets
  no tab for a new agent, and an agent split into a pane leaves the group.
- A lead keeps its orchestrator mark (the `share` glyph, "Orchestrator, 1
  agent, 3 past") and its rail for good, also after every agent closed and
  across restarts: the roster is saved per lead. Closed agents fold under
  "N past agents" below the open ones. Each says how its work ended
  (`SummaryTask::outcome`, kept by `close`: Done, Failed or Stopped; runs
  saved before that say Closed) and still opens its archived chat, or reads
  Deleted when that chat is gone. The rail unfolds while the lead is in view,
  chosen or working, as before.
- Two agents never share a worktree: `checkout` refuses a path another open
  agent works in. Parallel `agents.start` calls cannot take the same name.
- Agents get no app access of their own, so they cannot start agents:
  `Shell::add` gives an agent's session no app credentials, and app calls from
  a session on any lead's roster are refused.

## Remote projects

A thread in a remote project leads agents the same way; its agents are host
sessions in the same project on that machine. Two host modes are supported:

### Autonomous host orchestration (`sessions.orchestration`)

When a remote host advertises capability `sessions.orchestration` in
`environment.describe`, the host itself owns multi-agent execution:

- `agents.*`, roster persistence (`host.db`), and automatic wake-ups run on the
  host, so orchestration keeps running even when the desktop is closed or the
  SSH tunnel drops.
- Desktop GPUI suppresses duplicate desktop-side wake-ups for leads on a
  `sessions.orchestration` host and sends `mode: "orchestrator"` rather than
  desktop-constructed `context` instructions.
- `sessions.list`, `sessions.sync`, and host orchestration replies carry
  `orchestration` and `agentOf` metadata, which Desktop GPUI mirrors into the
  sidebar rail (`orchestration::Summary`), `remote_marks`, and attached agent
  tabs so remote leads behave identically to local leads.
- Desktop UI actions route directly to host RPCs: toggling Orchestrator calls
  `orchestration.enable`, stopping an agent calls `orchestration.stopAgent`,
  closing an agent calls `orchestration.closeAgent`, and stopping a lead and its
  agents calls `orchestration.stopAll`.
- "Allow for this session" works on the host for Claude (its own permission
  suggestions, scoped to the session), Codex (`acceptForSession`),
  Antigravity and Hermes (their "always allow" option). Those requests carry
  `approval.canRemember` (and Claude's `remembers`), so `agents.list`
  offers `session` with `sessionAllows`, and the desktop and phone cards offer
  it too; elsewhere `session` is a plain allow.
- A `read-only` agent runs with first-class `runtimeMode: "read-only"` natively
  across all 11 providers (capability `sessions.readOnly`), with `read_only`
  persisted on `orchestration_agents` so `HostEngine` locks it against
  permission-mode upgrades, `PhoneLink` suppresses approval pushes, and
  `HostOrchestration` denies any unexpected approval as defense-in-depth without
  waking the lead.
- Eligible lead and ordinary turns with app access receive the `monocode_app`
  stdio MCP server (`monocode-host app-mcp thread`, capability `sessions.mcp`)
  with `autoApprove` enabled for `/plan`, `read-only`, `auto`, and `full-access`
  turns (matching local policy), while harnesses without MCP (`pi`, `omp`,
  `opencode`) continue using the `monocode-host app` CLI fallback.
- `/plan` and `read-only` turns retain read-only `appAccess` (allowing `help`,
  `models.list`, `projects.list`, `sessions.list`, `sessions.search`,
  `sessions.read`, `worktrees.list`, `agents.list`, `agents.read`, and
  `agents.wait`, rejecting mutating actions) and defer automatic wake-up steers
  until the turn settles.
- Hosts advertising `sessions.orchestration.v2` serve `projects.list`,
  `sessions.list`, `sessions.search`, and `sessions.read` natively from
  `HostStore`, propagate worker PR links onto the lead's `linkedWorkItems`,
  enforce canonical sorted-key `--request-id` idempotency across all mutating
  actions (`agents.start`, `agents.prompt`, `agents.approve`, `agents.answer`,
  `agents.stop`, `agents.close`, `worktrees.create`), clean up `agents.wait`
  waiters on `AbortSignal`, preserve user drafts during wake-ups, and keep warm
  idle provider processes pooled in `HostEngine` (evicting on `closeAgent`,
  `sessions.delete`, or config/launch changes).
- An authenticated `GET /events` SSE stream (capability `sessions.events`)
  pushes microtask-coalesced `session`, `app_pending`, and `orchestration`
  events to desktop clients alongside the existing RPC polling path.
- A steered update counts as delivered only once the agent has it: Pi
  reports its steering queue (`queue_update`), and a steer still queued when
  Pi's turn ends runs as the next turn; Hermes's turn stays open until Hermes
  answers every prompt sent into it, so a prompt it queued is not lost when
  its process stops.
- A lead's turns run with `controlsAgents`, so a Codex lead's sandbox allows
  the loopback connection `monocode-host app` makes to the host's relay, as a
  local lead's does. Ordinary threads and agents keep the default sandbox.
- Only the desktop owning a running turn (tracked per device on `sessions.sync`
  while `status === "running"`, never on idle polls or non-owning desktops)
  counts as following it for `agents.open` and `agents.start { reveal: true }`.
  Without an active owning desktop follower `agents.open` answers `opened: false`.
- The desktop lists a remote project as soon as its host roster names an
  agent it has no chat for, even when another project is in view, and loads
  a waiting agent's chat so its request raises the approval toast and Dock
  badge, as a local agent's does.

### Legacy host relay (`sessions.appAccess`)

Older hosts that advertise `sessions.appAccess` without `sessions.orchestration`
continue to use the desktop-driven relay:

- The host runs a loopback relay (`host/app-relay.ts`). Every provider child
  gets `MONOCODE_APP_ENDPOINT`, `MONOCODE_APP_TOKEN` (an HMAC of the host
  session ID) and `MONOCODE_APP_SESSION`, and runs
  `"<node>" "<host bundle>" app ACTION --json JSON` (`environment.describe`
  names it as `appCli`). A call is accepted only while that session's running
  turn was sent with `appAccess: true` (never for background `text_only` jobs).
- The desktop sends the same hint or lead instructions as a local turn, as the
  send's `context`: the host puts it ahead of the agent's prompt and keeps
  only the user's text in the transcript (`runtime/remote.rs`, `app_context`).
  Retrying a send after a disconnect refreshes `environment.describe` once and
  recomputes `context` and `appAccess`.
- While following the turn, the desktop checks the `pendingAppRequests` hint on
  `sessions.sync` before polling `app.pending` (only disabling polling on an
  explicit unsupported-method error, not transient tunnel blips), routes each
  call to the owning window's bridge via `app_bridge_id`
  (`mono::bridge::relay_remote`), and answers with `app.reply`.
- Wake-up turns and steers propagate `internal: true` and
  `origin: "orchestration"` so host transcripts project them as `mono-system`
  rows and enforce `MAX_WAKEUPS`. Remote `create` carries `title` and `agentOf`
  so the host skips auto-naming child agents.
- On a remote caller, `agents.*`, `models.list` (the host's catalog) and
  `worktrees.list`/`worktrees.create` (host RPCs) work; `sessions.*`, notes and
  Operator stay local (`orchestration::remote_app_action`). `app help agents`
  returns remote-specific help (`orchestration::REMOTE_HELP`).
- `agents.start` (`shell/remote_agents.rs`) uses the cached remote catalog (with
  a live fetch fallback on cache miss), matches requested models against both
  host-prefixed and stripped IDs while preserving the host-prefixed format,
  reserves a remote binding, clears its `operator-app-launch:*` receipt on
  checkout rollback (`Store::release_app_session`), and makes the agent's
  worktree with `git.worktreeCreate` and `concurrent: true`. Unattached
  `agents.stop` and `agents.close` dispatch host cancel using the snapshot's
  `runId`, and `agents.close` archives on the host before marking closed
  locally.

## Mobile control

Paired phones control local and `remote://` orchestrations through the unified
mobile wire contract (`mobile/host.rs`, `shell/mobile_host.rs`):

- Capabilities advertise `approvals: true`, `orchestration: true`, and
  `orchestratorModes: true`.
- Child agents stay out of top-level `sessions` (so older mobile apps stay
  uncluttered) and are published in `agentSessions` with `agentOf: { sessionId,
  name, title? }`. Lead summaries carry `orchestration` (`enabled`, `live`,
  `driver: "host" | "desktop" | "offline"`, `agents`, `runningCount`,
  `blockedCount`, `failedCount`) with all session IDs mapped to mobile wire IDs.
- `conversation.read` and watch updates include `approval` (with `canRemember`),
  `question`, `orchestration`, `agentOf`, `agentRequests` (all pending approvals
  and questions of open child agents, kept out of the lead's top-level
  `approval` and `question`), `canSteer`, and `mode` (`"default" | "plan" |
  "orchestrator"`).
- Phones can decide approvals with `session.approve` (`allow`, `deny`, or
  `session`, loading unopened agent chats on demand before deciding), manage
  agents with `agents.stop`, `agents.close`, and `orchestration.enable`, select
  `mode` on `session.start` and `conversation.send` (including queued
  follow-ups), stop a lead and all running agents with
  `session.cancel { scope: "all" }`, and stop or keep open agents on
  `session.archive` / `session.delete` (`agents: "stop" | "keep"`, defaulting to
  `"stop"`).
- Mobile transcripts render `mono-system` `[Orchestration update]` rows as
  expandable `orchestration-update` notices and strip `<monocode_assignment>`
  wrappers.
- Push notification ownership stays active on a phone-started lead while it has
  live agents so wake-up turns still notify the phone, and blocked child-agent
  approvals or questions push `agentInput` notices with
  `{ projectId, sessionId, leadId }`.

## Commands

The lead runs `<monocode-gpui> app ACTION --json JSON` (or, on Claude Code, Codex,
and native ACP providers such as Antigravity, calls the `app` tool on the
`monocode_app` stdio MCP server started as `app-mcp thread`, which runs outside
the provider's terminal sandbox). Ordinary local threads can also use
`monocode_app` read-only across local projects (`projects.list`, `sessions.list`,
`sessions.search`, `sessions.read`, `folders.list`, `notes.list`, `notes.read`,
`models.list`, `worktrees.list`), while mutating session/folder/note/worktree
actions across projects require Operator or Orchestrator. `app help agents` (or
`action: "help"` with `{"topic":"agents"}`) prints the reference
(`orchestration::HELP`).

| Action | Does |
|---|---|
| `agents.start {name, prompt, title?, harness?, model?, effort?, modelSettings?, runtimeMode?, workspace?, base?, checkout?, reveal?}` | New session. Default `workspace: "worktree"` creates branch `mc/agent-<name>-<id>` from the lead's HEAD (or `base`) in a worktree under `<repo>-worktrees/` beside the repository; `"shared"` uses the lead's checkout; `checkout` reuses a listed worktree. Inherits the lead's provider, model (with its effort), access policy and account unless set. Like a herdr pane's `claude --model ID --effort LEVEL`, `model` and `effort` go to a Claude or Codex agent's CLI as given (`app_access::launch_settings_for` with `direct`): any model ID, listed in `models.list` or not (`claude-haiku-4-5`, `claude-opus-4-6[1m]`), and any effort level that CLI takes. The catalog only supplies defaults: a listed model without `effort` runs at the default `models.list` shows, and so does the ID a listed alias resolves to (`claude-haiku-5-5` for `haiku`), which keeps its pinned ID. Other harnesses still take only listed models. |
| `agents.list {}` | Name, state, since, checkout, branch, harness, model (and `resolvedModel` once an alias resolved to another ID), effort, runtimeMode, `needsInput` with the decisions each request takes, `error`, `queuedMessages` or `heldMessages`. Fields without a value are left out. `closedAgents` counts closed agents and `closedAgentNames` lists those `agents.read` can still read. |
| `agents.read {name, view?}` | `activity`: the latest turn's prompt, tool steps, latest text and last tool output. `last`: the final message and edited files. `history`: earlier exchanges. `auto` picks activity while working. A message steered into a running turn is a `Steer` step of that turn, not a new turn (`orchestration::steer_prompts` reads the turn receipts' `joined_turn`), so the turn's prompt, start time and the wake-up's duration stay the original turn's. A closed agent stays readable from its saved transcript, with `state: "closed"` and `outcome`; an open agent with the same name wins, then the newest closed one. |
| `agents.prompt {name, prompt, mode?}` | Idle agent: next turn. Working agent: steer (default) or queue. Blocked agents refuse. It goes through the agent's message queue, so a draft the user is writing in that agent's composer is never touched. |
| `agents.wait {names?, until?, timeoutSeconds?}` | Returns unreported events, waiting up to 45 s for one. Returned events are not sent again as a wake-up. |
| `agents.approve {name, requestId?, decision}` / `agents.answer {name, requestId?, answers \| skip}` | Decide an agent's approval or question through the same path as its cards. Request ids are the plain provider ids; the user can decide the same request in the agent's chat or an approval toast, and a request decided there is no longer pending. `session` (the card's "Allow for this session") sends Claude back its own permission suggestions with every destination set to `session`, and `needsInput` lists them as `sessionAllows` (`Bash(python3 -c 'print(1)')`, `acceptEdits mode`). Claude suggests a Bash rule for that exact command or its prefix, so a different command asks again. Claude's suggestions target `localSettings`; sent as they came, they were saved in the project's `.claude/settings.local.json`, for a worktree in the main checkout's. Without a suggestion, a Claude request does not offer `session`. |
| `agents.stop {name}` / `agents.close {name}` | Stop the turn and hold queued messages; close also archives the session, which `agents.read` can still read. Worktrees stay. |
| `agents.open {name}` | Select the agent's tab, opening it if the user closed it. |

States: `starting`, `working`, `blocked`, `idle`, `stopped`, `failed`,
`usageLimited`.

## Wake-ups

`Shell::orchestration_session_changed` observes each agent on every session
change (`orchestration::observe`). A turn that ends (finished, stopped, failed,
usage limit) or a new approval or question becomes an event in the lead's
mailbox. Once the lead is idle with an empty composer, MonoCode sends the
mailbox as one internal `[Orchestration update]` turn with each agent's final
message. The turn's first line is `[Orchestration update] api finished · docs
needs input`; the lead's chat draws it as a one-line "Update from agents"
marker that expands to the full text. A stop the lead asked for is not
reported, and neither is a request that was decided before the lead heard about it. Reading a settled agent with `agents.read` (view `last`) counts as
hearing about its turn, so that update is not sent again. A lead gets at most
60 automatic wake-ups in a row without answering one (a message from the user,
or a lead turn that answers with text, starts the count over, on the desktop
and on a host alike); the last one tells it to say that updates are paused,
and later updates wait until the user writes to it.

## Restart recovery & limits

- **Local restarts:** Local CLI turns do not survive quitting the desktop. After
  a restart the rail keeps its agents (the roster is the saved
  `orchestration::Summary`); local agents that were running read as stopped, and
  in-memory waits/events from before the restart are gone.
- **Remote restarts & disconnects:** Remote host turns survive desktop restarts
  and SSH tunnel drops. On startup, Desktop GPUI preserves remote leads' saved
  rosters, loads open agents and running remote leads, and seeds `Watch` from
  persisted `SummaryTask` status so turns that finished while the desktop was
  closed still emit `Finished` on legacy hosts. On `sessions.orchestration`
  hosts, the host drives wake-ups autonomously while the desktop is offline and
  re-syncs the roster on reconnect. The host keeps each lead's undelivered
  updates, wake-up hold, persisted `seen_turns` wake-up budget, and each
  agent's queued follow-ups in `host.db`, so a host restart (Update Host) loses
  none of them. During graceful shutdown, `closeHostServerResources()` closes
  orchestration, phone-link, and SSE resources synchronously before
  `engine.close()` interrupts running turns so persisted active status is
  preserved; on startup, `reconcileAfterRestart()` persists reconciled
  mailboxes immediately (closing crash windows before the wake-up timer fires)
  and reports interrupted agents to their lead as `stopped (MonoCode Host
  restarted)` with their queued follow-ups held, so the lead can resume them. Transient `load_session` failures retry with
  backoff and mark the session detached rather than dropping straight to `Idle`
  and emitting false `Finished` wake-ups. If the remote host itself restarts,
  interrupted notice blocks project as error rows so they classify as
  `Stopped`/`Failed` rather than `Finished`.
- Each `agents.*` call is a shell command in the lead. A Supervised lead asks
  the user before each one, which keeps the user in charge of what the lead
  approves for its agents; unattended runs need Auto or Full access.
- A lead can have 12 open agents.
- `models.list` shows what a moving alias runs today (`resolvesTo`, for
  example `haiku` → `claude-haiku-5-5`). Pass the full ID to pin a version.
- Claude Code holds the first turn of a new CLI process until every MCP server
  settles whenever a server arrives through `--mcp-config`, as MonoCode's
  visual server does; a terminal session does not wait. One hanging user
  server (an OData bridge whose host is down, a server that never lists its
  tools) then delayed every agent start and every lead wake-up by
  `MCP_TIMEOUT`, 30 s by default. MonoCode now sets `MCP_TIMEOUT=10000` for
  those launches unless the user set it (`provider::cap_claude_mcp_wait`).
- Lead wake-ups still start a new CLI process even when idle-agent reuse is
  on; the 2026-11-02 test run's eight lead turns all started cold. Why the
  parked process is not reused is not known yet.
- New worktrees have no installed dependencies or ignored files; the lead's
  briefs have to say how to set them up.
- A Codex thread that is not a lead yet runs without Operator's network
  allowance, so its sandbox may block the first `agents.start` until the user
  approves running it outside the sandbox. A lead has the allowance.
