# Code Review: PR #128 – PR #131

- **Branch:** `dev` (`origin/dev`)
- **Commit Range:** `8c66e2f6..d52d0620`
- **Review Date:** 2026-11-28

## Scope

| PR | Merge Commit | Branch | Summary | Findings |
| --- | --- | --- | --- | --- |
| #128 | `3f8ee43b` | `fix/windows-host-providers` | Find Codex, Pi, and Antigravity on Windows hosts | 1 (3 sub-items, Medium/Low) |
| #127* | `aced3ac3` | `fix/antigravity-model-effort` | Fix Antigravity model reporting and per-model effort selection | 4 (Medium/Low) |
| #129 | `122d3172` | `fix/windows-host-update` | Update Windows hosts from the source branch | 3 (Medium/Low) |
| #130 | `cb27f5e5` | `feat/remote-orchestration` | Let remote threads delegate to agents on their machine | 15 (Critical/High/Medium/Low) |
| #131 | `d52d0620` | `fix/build-warnings` | Remove two dead-code warnings from the native build | 0 (Clean) |

\* PR #127 has a lower PR number than #128, but was merged chronologically onto `dev` between #128 and #129 and is included in this range.

---

## Summary Index

| ID | PR | Severity | Category | Area | Summary |
| --- | --- | --- | --- | --- | --- |
| [F-01](#f-01) | #130 | Critical | Logic Bug | `remote_agents` / `app_access` | `agents.start` with `model` fails on remote hosts (`qualify_model` stripped by `native_model`) |
| [F-02](#f-02) | #130 | Critical | Gap / Bug | `store/app_access` | `agents.read` with `view: "history"` fails on remote agents in production (`shared` store) |
| [F-03](#f-03) | #130 | High | Architecture Bug | `mono/bridge` | Process-global `REMOTE_RELAY` breaks remote orchestration across multiple desktop windows |
| [F-04](#f-04) | #130 | High | Platform Bug | `host/server.ts` | `hostAppCli` on Windows produces a PowerShell parse error and expands `$` in paths |
| [F-05](#f-05) | #130 | High | Logic Bug | `runtime/remote` | Three transient `app.pending` errors permanently disable app-call relaying for the turn |
| [F-06](#f-06) | #130 | High | Logic Bug | `runtime/remote` | Disconnect on send + `Retry` silently drops `context` and `appAccess`, even in Orchestrator mode |
| [F-07](#f-07) | #130 | Medium | Logic Bug | `runtime/remote` / `host/engine` | Remote `[Orchestration update]` wake-ups save as `role: "user"`, bypassing `MAX_WAKEUPS` |
| [F-08](#f-08) | #130 | Medium | Logic Bug | `remote_agents` / `host/engine` | Remote agent `<name>: <title>` is overwritten by host auto-titling on first turn |
| [F-09](#f-09) | #130 | Medium | Logic Bug | `remote_agents` / `store` | Failed checkout poisons `requestId`; idempotent retry returns wrong `checkout` and `branch: null` |
| [F-10](#f-10) | #130 | Medium | Security / Limit Bug | `host/app-relay.ts` | `MAX_LINE` bypassed when `\n` is in chunk; `MAX_PENDING_PER_SESSION` (32) unreachable under `MAX_CONNECTIONS` (16) |
| [F-11](#f-11) | #130 | Medium | Race Condition | `host/engine.ts` | `withIdleProject` and `withUnswitchedProject` do not serialize against each other |
| [F-12](#f-12) | #130 | Low | Lifecycle Bug | `host/cli.ts` | Shutdown awaits `engine.close()` before `relay.close()`, delaying unblock of in-flight CLI calls |
| [F-13](#f-13) | #130 | Low | Inconsistency | `orchestration` / `runtime/remote` | Remote `app help agents` advertises local-only `sessions.*`; `remote_app_access` omits `!settings.text_only` |
| [F-14](#f-14) | #130 | Medium | Optimization | `runtime/remote` | Every running remote chat polls `app.pending` every 750 ms, doubling SSH RPC volume |
| [F-15](#f-15) | #130 | Low | Optimization | `remote_agents` | Every remote `agents.start` fires 3 sequential SSH RPCs instead of reusing cached catalog |
| [F-16](#f-16) | #129 | Medium | Platform Gap | `host_source` / `package.mjs` | Cross-platform packaging issues: bare `tar` on Windows, lost `+x` bits (Win→Unix), unchecked `zip`/`unzip` (Linux→Win) |
| [F-17](#f-17) | #129 | Medium | Gap / UX | `remote/ssh.rs` | `run_script_from_file` leaks `.monocode-script-*.ps1` on failure; Windows updates need 7 SSH/SCP connections |
| [F-18](#f-18) | #129 | Low | Optimization / Robustness | `host_tools.rs` / `ssh.rs` | ~40 MB zip double-copied via RAM+temp file; `join_paths().unwrap_or_default()` PATH wipe; eager `installed("npm")`; unretried Windows `rename` |
| [F-19](#f-19) | #128 | Medium | Logic / Gap | `host/process.ts` / `windows.ts` | `npmEntry` short-circuits on broken first Pi package; `agy.cmd` unsupported & Tauri mismatch; `windowsTaskScript` PATH precedence |
| [F-20](#f-20) | #127 | Medium | Logic Bug | `conversation` / `mobile_host` | Stale effort aliases in `model_settings` are not stripped when `settings.effort` is `None` or when `effort` matches |
| [F-21](#f-21) | #127 | Low | Migration Gap | `catalog.rs` | `migrate_saved_catalogs` checks remote `models` keys but not `providers` |
| [F-22](#f-22) | #127 | Low | Inconsistency | `quick_composer.rs` | `QuickComposer::resolved_effort` drops effort for models using an effort control instead of `model.efforts` |
| [F-23](#f-23) | #127 | Low | Inconsistency | `antigravityProtocol.ts` / `antigravity.ts` | TS `modelsFromSessionNew` clobbers `sessionThoughtCurrent` before `values.length < 2` and diverges from Rust effort detection |

---

## PR #130 — Remote Orchestration (`cb27f5e5`)

### <a id="f-01"></a>[F-01] `agents.start` with `model` fails on remote hosts (`qualify_model` stripped by `native_model`)

- **Severity:** Critical
- **Category:** Logic Bug
- **Locations:**
  - [crates/monocode-gpui/src/shell/remote_agents.rs](../../crates/monocode-gpui/src/shell/remote_agents.rs#L58-L66)
  - [crates/monocode-gpui/src/shell/remote_agents.rs](../../crates/monocode-gpui/src/shell/remote_agents.rs#L120-L128)
  - [crates/monocode-core/src/app_access.rs](../../crates/monocode-core/src/app_access.rs#L247-L285)
  - [crates/monocode-core/src/store/monocode_import.rs](../../crates/monocode-core/src/store/monocode_import.rs#L238-L254)
- **Root Cause:**
  1. `catalog::remote_catalog` populates `Model.id` with host-prefixed IDs (e.g. `pi:explabs/deepseek`, `antigravity:gemini-4-neon`, `claude:opus`).
  2. `remote_agents::qualify_model` prepends `{harness}:` to `launch["model"]` so it matches `models`.
  3. Immediately afterward, `app::launch_settings_for` calls `crate::store::native_model(&m, kind.id())`, which strips `{harness}:` back off (`"pi:explabs/deepseek"` → `"explabs/deepseek"`).
  4. `models.iter().find(|m| m.id == id)` then fails to match any host-prefixed entry in `models`.
- **Impact:**
  - For every non-`claude`/`codex` harness (`pi`, `antigravity`, `cursor`, `opencode`, `omp`, `grok`, `fx`, `hermes`, `devin`), `direct` is `false`, so **every** `agents.start` passing `model` (even the exact ID returned by `models.list`) fails with `"Unknown model; run models.list for exact model IDs"`.
  - For `claude` and `codex`, `listed` is `None` (`unlisted == true`), so catalog `default_effort` is dropped, non-`context` `modelSettings` are rejected with `"modelSettings needs a model listed in models.list"`, and digit-bearing Claude model IDs can be rewritten by `native_model`.
  - The unit test only exercises `qualify_model` alone and never calls `launch_settings_for`.
- **Suggested Fix:**
  - In `launch_settings_for` (or via a dedicated host-model parameter/lookup), preserve host-prefixed IDs when matching against host-prefixed `models` (or match against both `m.id` and `native_model(&m.id, kind.id())` while preserving the matched `m.id` / host format).
  - Add an integration unit test calling `qualify_model` followed by `app::launch_settings_for` for both `pi`/`antigravity` and `claude`/`codex` host catalogs.

---

### <a id="f-02"></a>[F-02] `agents.read` with `view: "history"` fails on remote agents in production (`shared` store)

- **Severity:** Critical
- **Category:** Gap / Logic Bug
- **Locations:**
  - [crates/monocode-gpui/src/shell/orchestration.rs](../../crates/monocode-gpui/src/shell/orchestration.rs#L661-L673)
  - [crates/monocode-core/src/store/app_access.rs](../../crates/monocode-core/src/store/app_access.rs#L90-L120)
  - [crates/monocode-core/src/store/shared.rs](../../crates/monocode-core/src/store/shared.rs#L988-L1000)
- **Root Cause:**
  - `read_session_work` calls `store.app_conversation(id, &page, busy, draft)` when `mode == "history"`.
  - Unlike `Store::load(id)` (which checks `self.remote_session(session)` first and fetches the snapshot from the host), `Store::app_conversation` checks `if self.shared.is_some() { self.shared_blocks(id)? }`.
  - Production desktop launches always use `Store::open_monocode` (`self.shared.is_some() == true`), and remote sessions (`id < 0`) never exist in the local SQLite `sessions` table.
- **Impact:** `agents.read { name, view: "history" }` always errors for remote agents (both open and closed) in production builds.
- **Suggested Fix:**
  - Check `if let Some(remote) = self.remote_session(id)?` at the top of `Store::app_conversation` and extract `snapshot["session"]["blocks"]` directly from the host (returning empty blocks if `remote.session_id.is_none()`).
  - Add a test exercising `Store::app_conversation` on a remote session in a `Store::open_monocode` store.

---

### <a id="f-03"></a>[F-03] Process-global `REMOTE_RELAY` breaks remote orchestration across multiple desktop windows

- **Severity:** High
- **Category:** Architecture Bug
- **Locations:**
  - [crates/monocode-core/src/mono/bridge.rs](../../crates/monocode-core/src/mono/bridge.rs#L72-L96)
  - [crates/monocode-gpui/src/shell/app_commands.rs](../../crates/monocode-gpui/src/shell/app_commands.rs#L26-L30)
- **Root Cause:**
  - `REMOTE_RELAY` is a single global `Mutex<Option<async_channel::Sender<Call>>>`.
  - Each GPUI window's `Shell::init_app_bridge` starts its own `Server` and calls `set_remote_relay(&server)`, overwriting any existing window's sender.
  - `Drop for Server` does not remove itself from `REMOTE_RELAY`.
- **Impact:**
  - Opening Window B redirects Window A's remote app calls to Window B, which does not have Window A's session in `self.sessions` (errors with `"Operator is not enabled for this thread."`).
  - Closing Window B closes its channel, causing all remote app calls in Window A to fail with `"App closed"`.
- **Suggested Fix:**
  - Pass the owning window/shell's `Sender<Call>` (or a per-server relay handle) directly into the remote turn runner / `Conversation`, or maintain a registry of active bridge senders keyed by window/bridge ID and clean up on `Drop`.

---

### <a id="f-04"></a>[F-04] `hostAppCli` on Windows produces a PowerShell parse error and expands `$` in paths

- **Severity:** High
- **Category:** Platform Bug
- **Locations:**
  - [host/server.ts](../../host/server.ts#L87-L98)
  - [crates/monocode-core/src/orchestration.rs](../../crates/monocode-core/src/orchestration.rs#L869-L878)
- **Root Cause:**
  - On `win32`, `hostAppCli` formats `node` and `script` as `"C:/.../node.exe" "C:/.../host.mjs"`.
  - In PowerShell (which Windows agents use and which `REMOTE_APP_HELP` explicitly references), invoking a quoted executable path without the call operator `&` is a syntax error (`Unexpected token`).
  - Double quotes in both PowerShell and Git Bash perform `$variable` expansion, breaking paths containing `$` (e.g., `C:/Users/Nick's $PC/...`).
- **Impact:** Remote agents running commands through PowerShell on Windows fail immediately on every `app` CLI invocation unless the model manually invents `&` and re-quotes.
- **Suggested Fix:**
  - Expose an unspaced/wrapper launcher (e.g., placing `monocode-host.cmd` on the child's `PATH` via `HostChildBackend::childEnvironment` so the command is simply `monocode-host app ...`), or explicitly document/quote shell invocation safely for PowerShell vs Bash and escape `$` / single-quote appropriately.

---

### <a id="f-05"></a>[F-05] Three transient `app.pending` errors permanently disable relaying for the rest of a turn

- **Severity:** High
- **Category:** Logic Bug
- **Locations:**
  - [crates/monocode-gpui/src/runtime/remote.rs](../../crates/monocode-gpui/src/runtime/remote.rs#L892-L906)
- **Root Cause:**
  - In the polling loop:
    ```rust
    Err(_) => {
        relay_failures += 1;
        relay = relay_failures < 3;
    }
    ```
  - Any 3 consecutive errors from `app.pending` (transient SSH tunnel hiccup, request timeout, temporary 5xx) permanently set `relay = false` for the lifetime of the turn.
  - For non-attach turns (`!attaching`), capability was already verified via `environment.describe` (`HOST_APP_ACCESS_CAPABILITY`).
- **Impact:** After a brief connectivity hiccup during a long orchestrator turn, the desktop never polls `app.pending` again, and every subsequent `monocode-host app` call times out after 20 s with `"MonoCode on the desktop is not following this session right now"`.
- **Suggested Fix:**
  - For non-attach turns where `send["appAccess"] == true`, never permanently disable `relay` on transient errors.
  - For attach turns, check `HOST_APP_ACCESS_CAPABILITY` from `environment.describe` once (or only disable `relay` on an explicit unsupported-method error from the host).

---

### <a id="f-06"></a>[F-06] Disconnect on send + `Retry` silently drops `context` and `appAccess`, even in Orchestrator mode

- **Severity:** High
- **Category:** Logic Bug
- **Locations:**
  - [crates/monocode-gpui/src/runtime/remote.rs](../../crates/monocode-gpui/src/runtime/remote.rs#L619)
  - [crates/monocode-gpui/src/runtime/remote.rs](../../crates/monocode-gpui/src/runtime/remote.rs#L665-L673)
  - [crates/monocode-gpui/src/runtime/remote.rs](../../crates/monocode-gpui/src/runtime/remote.rs#L723-L726)
  - [crates/monocode-gpui/src/runtime/remote.rs](../../crates/monocode-gpui/src/runtime/remote.rs#L765-L784)
- **Root Cause:**
  - If `environment.describe` fails at line 665 (host temporarily unreachable), `context` becomes `None`, so `send` is journaled to `binding.outbox` **without** `context` or `appAccess`.
  - Line 771 then calls `describe()?`, which makes a redundant second `environment.describe` request and fails, prompting the user to click **Retry**.
  - On `Retry` (`retrying == true`), the journaled `send` dispatches as-is without `context` or `appAccess`, while `relay` (initialized at line 619) remains `true` and polls `app.pending` uselessly.
- **Impact:** A retried Orchestrator turn runs with no orchestrator instructions and no app access (every `monocode-host app` call is refused with `"MonoCode app access is not available in this session"`).
- **Suggested Fix:**
  - When `settings.orchestrator` (or `remote_app_access`) is active and `environment.describe` fails before journaling, either fail before journaling (for explicit Orchestrator) or attach `context` and `appAccess` during `retry` once `environment.describe` succeeds, before dispatching `outbox`.
  - Also avoid the redundant second `environment.describe` call at line 771 when line 665 already returned `Err`.

---

### <a id="f-07"></a>[F-07] Remote lead `[Orchestration update]` wake-ups save as `role: "user"`, bypassing `MAX_WAKEUPS`

- **Severity:** Medium
- **Category:** Logic Bug
- **Locations:**
  - [crates/monocode-gpui/src/conversation/composer_features.rs](../../crates/monocode-gpui/src/conversation/composer_features.rs#L492-L508)
  - [crates/monocode-gpui/src/runtime/remote.rs](../../crates/monocode-gpui/src/runtime/remote.rs#L705-L761)
  - [host/engine.ts](../../host/engine.ts#L822-L837)
  - [crates/monocode-gpui/src/shell/orchestration.rs](../../crates/monocode-gpui/src/shell/orchestration.rs#L333-L362)
- **Root Cause:**
  - `send_coordinator_report` sets `settings.internal_message = true`. Local turns persist this as `role: "mono-system"`, whereas `runtime/remote.rs` ignores `internal_message` and `host/engine.ts` unconditionally records `send` blocks with `role: "user"`.
  - In `deliver_agent_events`, `user_spoke_last` checks if the latest prompt row has `r.role == "user"`. Because every remote wake-up is stored as `"user"`, `user_spoke_last` is always `true`, resetting `entry.wakeups = 0` on every wake-up.
- **Impact:**
  - `MAX_WAKEUPS` (60) runaway-loop protection never triggers on remote leads.
  - Automatic `[Orchestration update]` turns display as user message bubbles in the remote transcript (desktop and mobile).
- **Suggested Fix:**
  - Propagate an `internal: true` flag on the host `send` command (or record `role: "mono-system"` / `internal: true` on the block) and project it consistently into `Row` so `user_spoke_last` distinguishes user prompts from automatic wake-ups.

---

### <a id="f-08"></a>[F-08] Remote agent's `<name>: <title>` is overwritten by host auto-titling on first turn

- **Severity:** Medium
- **Category:** Logic Bug
- **Locations:**
  - [crates/monocode-gpui/src/shell/remote_agents.rs](../../crates/monocode-gpui/src/shell/remote_agents.rs#L187-L192)
  - [crates/monocode-gpui/src/runtime/remote.rs](../../crates/monocode-gpui/src/runtime/remote.rs#L674-L689)
  - [crates/monocode-gpui/src/runtime/remote.rs](../../crates/monocode-gpui/src/runtime/remote.rs#L873-L881)
  - [host/engine.ts](../../host/engine.ts#L780-L807)
- **Root Cause:**
  - `remote_agents::start` sets the title via `store.title(summary.id, &title)` while `binding.session_id` is still `None` (local-only).
  - `runtime/remote.rs` does not pass `title` in the `create` command, so the host creates the session with `"New remote session"`.
  - On the first `send` (`worker_prompt`), `host/engine.ts` sees `placeholderTitle == true`, overwrites `title` from `"You are agent \`name\`..."`, and runs `generateFirstTurnNames`. On the next snapshot poll, `runtime/remote.rs` overwrites `binding.summary.title` with the host's title.
- **Impact:** Remote agent tabs and sidebar entries lose their `<name>: <title>` label immediately after starting.
- **Suggested Fix:**
  - Support an optional `title` field in the host `create` command (passing `summary.title` when it is not a default placeholder) so `placeholderTitle` is `false` on the host and auto-naming is skipped.

---

### <a id="f-09"></a>[F-09] Idempotency & rollback bugs in `remote_agents::start`

- **Severity:** Medium
- **Category:** Logic Bug
- **Locations:**
  - [crates/monocode-gpui/src/shell/remote_agents.rs](../../crates/monocode-gpui/src/shell/remote_agents.rs#L132-L140)
  - [crates/monocode-gpui/src/shell/remote_agents.rs](../../crates/monocode-gpui/src/shell/remote_agents.rs#L181-L185)
  - [crates/monocode-core/src/store/app_access.rs](../../crates/monocode-core/src/store/app_access.rs#L46-L63)
- **Root Cause:**
  1. **Poisoned `requestId` on checkout failure:** `create_app_session` persists `operator-app-launch:{caller}:{hash} -> {fingerprint, sessionId}` before worktree creation. If `checkout` fails, `store.delete(summary.id)` removes the session without clearing that setting. Retrying with the same `--request-id` permanently errors with `"The session created by this request was removed"`. *(Same rollback omission exists in local [orchestration.rs](../../crates/monocode-gpui/src/shell/orchestration.rs#L990-L992).)*
  2. **Stale metadata on idempotent retry (`!fresh`):** Line 138–139 returns `Ok((summary, settings, false, None, title, None))` using freshly computed `settings` (where `settings.worktree_cwd` is still `None`) and `branch: None`, instead of reading persisted `store.agent_settings(summary.id)`.
- **Impact:**
  - Retrying a failed `agents.start` with the same `--request-id` (as instructed in help/prompts) always fails.
  - Retrying an already-created `agents.start` reports the project root as `checkout` and `branch: null` instead of the agent's real worktree and branch.
- **Suggested Fix:**
  - Add a `store.release_app_session(lead, request, id)` helper called on checkout rollback to delete both the session and its `operator-app-launch:*` entry.
  - On `!fresh`, load persisted `agent_settings(summary.id)` (and branch if available) before returning.

---

### <a id="f-10"></a>[F-10] `host/app-relay.ts`: `MAX_LINE` bypass and unreachable `MAX_PENDING_PER_SESSION`

- **Severity:** Medium
- **Category:** Security / Limit Bug
- **Locations:**
  - [host/app-relay.ts](../../host/app-relay.ts#L31-L33)
  - [host/app-relay.ts](../../host/app-relay.ts#L146-L171)
- **Root Cause:**
  1. In `serve()`, `if (buffer.length > MAX_LINE) socket.destroy()` is inside `if (end < 0)`. If an oversized payload (> 1 MiB) contains `\n`, `end >= 0` bypasses the `MAX_LINE` check completely and parses the full line.
  2. `MAX_CONNECTIONS` is `16`, while `MAX_PENDING_PER_SESSION` is `32`. Because each pending call keeps its TCP socket open until answered, total pending calls across all sessions can never exceed 16.
- **Impact:**
  - Oversized single-line requests bypass `MAX_LINE`.
  - Concurrent bursts above 16 across sessions silently drop sockets (`socket.destroy()` → `"App response unavailable"`) instead of returning `"Too many app requests..."`, and `MAX_PENDING_PER_SESSION` is dead code.
- **Suggested Fix:**
  - Check `if ((end >= 0 ? end : buffer.length) > MAX_LINE)` before parsing.
  - Raise `MAX_CONNECTIONS` above `MAX_PENDING_PER_SESSION` (or align the two limits intentionally).

---

### <a id="f-11"></a>[F-11] `withIdleProject` and `withUnswitchedProject` do not serialize against each other

- **Severity:** Medium
- **Category:** Race Condition
- **Locations:**
  - [host/engine.ts](../../host/engine.ts#L416-L460)
  - [host/server.ts](../../host/server.ts#L675-L690)
- **Root Cause:**
  - `withUnswitchedProject` serializes via `this.projectQueues` and checks `this.switchingProjects`.
  - `withIdleProject` (used by `git.switch`, `git.createBranch`, non-concurrent `git.worktreeCreate`, and workspace commands) only checks `this.switchingProjects` and running sessions — it never checks or chains onto `this.projectQueues`.
- **Impact:** If a running lead settles while a concurrent `git worktree add` is still in flight (or two `git.worktreeCreate` calls arrive with `concurrent: true` and `concurrent: false`), `git.switch` or another `withIdleProject` operation can race with the active worktree creation.
- **Suggested Fix:**
  - Reject or wait in `withIdleProject` when `this.projectQueues.has(projectId)` is active (or unify both behind one project-scoped lock/queue).

---

### <a id="f-12"></a>[F-12] `host/cli.ts`: shutdown closes `engine` before `relay`

- **Severity:** Low
- **Category:** Lifecycle Bug
- **Locations:**
  - [host/cli.ts](../../host/cli.ts#L323-L333)
- **Root Cause:** `stop()` awaits `engine.close()` before calling `relay.close()`.
- **Impact:** A provider subprocess currently blocked in `monocode-host app ...` stays blocked until `engine.close()` escalates to force-kill (up to 3 s) instead of receiving `"MonoCode Host is stopping"` immediately.
- **Suggested Fix:** Call `relay.close()` before `await engine.close()`.

---

### <a id="f-13"></a>[F-13] Minor inconsistencies in remote help text and `remote_app_access`

- **Severity:** Low
- **Category:** Inconsistency
- **Locations:**
  - [crates/monocode-gpui/src/shell/app_commands.rs](../../crates/monocode-gpui/src/shell/app_commands.rs#L306-L310)
  - [crates/monocode-core/src/orchestration.rs](../../crates/monocode-core/src/orchestration.rs#L825-L853)
  - [crates/monocode-gpui/src/runtime/remote.rs](../../crates/monocode-gpui/src/runtime/remote.rs#L475-L478)
- **Root Cause:**
  - `app help agents` returns local `orchestration::HELP` verbatim to remote callers, which says `"Any local thread..."` and `"Also available: ... sessions.* for the user's other sessions"` even though `remote_app_action` rejects `sessions.*`.
  - `remote_app_access` grants access when `settings.orchestrator_enabled && settings.mono.is_none() && !settings.master` without checking `!settings.text_only` (unlike `may_delegate`).
- **Suggested Fix:**
  - Adjust or filter the remote `agents` help text so it does not advertise `sessions.*`.
  - Guard `remote_app_access` with `!settings.text_only`.

---

### <a id="f-14"></a>[F-14] Doubled SSH RPC polling for every running remote session

- **Severity:** Medium
- **Category:** Optimization
- **Locations:**
  - [crates/monocode-gpui/src/runtime/remote.rs](../../crates/monocode-gpui/src/runtime/remote.rs#L821-L906)
  - [crates/monocode-gpui/src/runtime/remote.rs](../../crates/monocode-gpui/src/runtime/remote.rs#L996-L1004)
- **Root Cause:** Because every ordinary non-readonly/non-plan remote turn now gets `delegation_hint` and `appAccess: true`, `relay` is `true` for almost all running remote chats. Every 750 ms poll tick executes a second sequential RPC (`app.pending`) after `sessions.sync`, even when no app calls are pending.
- **Impact:** Doubles RPC traffic over SSH for every active remote chat and adds up to 750 ms + 1 RTT latency before each app call is picked up.
- **Suggested Fix:** Include a `pendingAppRequests: boolean` (or count) field in `sessions.sync` snapshots and call `app.pending` only when true.

---

### <a id="f-15"></a>[F-15] Every remote `agents.start` performs 3 sequential SSH RPCs for catalog lookup

- **Severity:** Low
- **Category:** Optimization
- **Locations:**
  - [crates/monocode-gpui/src/shell/remote_agents.rs](../../crates/monocode-gpui/src/shell/remote_agents.rs#L113)
  - [crates/monocode-core/src/catalog.rs](../../crates/monocode-core/src/catalog.rs#L146-L205)
- **Root Cause:** Unlike local `agents.start` (which uses `cached_models_for` when `model`/`modelSettings`/`effort` are omitted), `remote_agents::start` unconditionally calls `catalog::remote_catalog(project)`, firing `environment.describe`, `projects.list`, and `models.list` sequentially over SSH on every agent launch.
- **Impact:** Noticeable added latency when spawning multiple agents in parallel over high-latency SSH links.
- **Suggested Fix:** Use `catalog::cached_remote_catalog(project)` when already populated (falling back to `remote_catalog(project)` on cache miss or when a requested harness/model is absent).

---

## PR #129 — Windows Host Source Updates (`122d3172`)

### <a id="f-16"></a>[F-16] Cross-platform packaging gaps (Windows → Unix and Linux → Windows)

- **Severity:** Medium
- **Category:** Platform Gap / Bug
- **Locations:**
  - [crates/monocode-core/src/remote/host_source.rs](../../crates/monocode-core/src/remote/host_source.rs#L310-L320)
  - [crates/monocode-core/src/remote/host_tools.rs](../../crates/monocode-core/src/remote/host_tools.rs#L213-L218)
  - [host/package.mjs](../../host/package.mjs#L78-L157)
  - [crates/monocode-core/src/remote/remote_bootstrap.sh](../../crates/monocode-core/src/remote/remote_bootstrap.sh#L48-L53)
- **Root Cause:**
  1. `host_source.rs:311` spawns bare `Command::new("tar")` when repacking `without-node-*.tar.gz`, unlike `host_tools.rs:213` which resolves `SystemRoot\System32\tar.exe`. On Windows desktops with GNU `tar` on PATH (Git Bash/MSYS/Cygwin), GNU `tar` interprets `C:\...` as a remote hostname and fails.
  2. When a Windows desktop packages a Linux/macOS host (`!windows`), `host/package.mjs` extracts `bin/node` onto NTFS and runs `fs.chmod(monocode-host, 0o755)` (a no-op on Windows) before re-tarring. `remote_bootstrap.sh` never runs `chmod +x` on `monocode-host` or `bin/node` before running `"$TMP/unpacked/monocode-host" --version`.
  3. When a Linux desktop packages a `win32-*` host, `host/package.mjs` shells out to `unzip` and `zip`, which are not guaranteed installed on Linux and are not checked by `host_tools.rs`.
- **Impact:** Cross-OS host updates (Windows desktop → Unix host, or minimal Linux desktop → Windows host) can fail at archive/bootstrap time.
- **Suggested Fix:**
  - Reuse the `System32\tar.exe` resolver in `host_source.rs`.
  - Add `chmod +x "$TMP/unpacked/monocode-host" "$TMP/unpacked/bin/node"` (when present) in `remote_bootstrap.sh`.
  - Check for `zip`/`unzip` (or use a JS/Node archive helper or `bsdtar`) when building Windows packages on Linux.

---

### <a id="f-17"></a>[F-17] `run_script_from_file` leaks `.monocode-script-*.ps1` on failure and adds SSH round-trips

- **Severity:** Medium
- **Category:** Gap / UX
- **Locations:**
  - [crates/monocode-core/src/remote/ssh.rs](../../crates/monocode-core/src/remote/ssh.rs#L345-L379)
  - [crates/monocode-core/src/remote/ssh.rs](../../crates/monocode-core/src/remote/ssh.rs#L511-L556)
  - [crates/monocode-core/src/remote.rs](../../crates/monocode-core/src/remote.rs#L569-L647)
- **Root Cause:**
  1. `run_script_from_file` uploads `.monocode-script-<pid>-<n>.ps1` directly to `%USERPROFILE%`. If the follow-up `run_remote_command` fails to connect, times out, or is cancelled before PowerShell runs its `finally` block, the file is left behind permanently.
  2. Because `OPENSSH_OPTIONS` disables `ControlMaster` and `Askpass` does not cache credentials, a single Windows "Update Host" spawns **7** separate OpenSSH processes (`detect_platform`, `WINDOWS_MACHINE_PROBE`, `mkdir uploads`, `scp` zip, `scp` `.ps1`, `ssh` `.ps1`, `ssh` tunnel).
- **Impact:** Password or hardware-key users are prompted up to 7 times per Windows host update, and cancelled/failed runs leave stray `.ps1` files in the remote home root.
- **Suggested Fix:**
  - Place uploaded scripts under `.monocode-host/uploads/` (cleaned up on next install) instead of `%USERPROFILE%`.
  - Fold `New-Item ... .monocode-host\uploads` into `WINDOWS_MACHINE_PROBE` to eliminate one SSH round-trip immediately.

---

### <a id="f-18"></a>[F-18] `host_tools.rs` & `ssh.rs`: archive double-copy, PATH join fallback, eager lookup, and Windows rename

- **Severity:** Low
- **Category:** Optimization / Robustness
- **Locations:**
  - [crates/monocode-core/src/remote/host_source.rs](../../crates/monocode-core/src/remote/host_source.rs#L323)
  - [crates/monocode-core/src/remote/ssh.rs](../../crates/monocode-core/src/remote/ssh.rs#L545)
  - [crates/monocode-core/src/remote/host_tools.rs](../../crates/monocode-core/src/remote/host_tools.rs#L45-L52)
  - [crates/monocode-core/src/remote/host_tools.rs](../../crates/monocode-core/src/remote/host_tools.rs#L85-L87)
  - [crates/monocode-core/src/remote/host_tools.rs](../../crates/monocode-core/src/remote/host_tools.rs#L228-L229)
- **Details:**
  - **Double copy of ~40 MB archive:** `host_source::build` reads `monocode-host-win32-*.zip` into `Vec<u8>`, then `scp_upload` writes the entire `Vec<u8>` back to a temporary file just to hand a path to `scp`. Uploading directly from the packaged file path eliminates the redundant RAM spike and disk write.
  - **`PATH` silently wiped on `join_paths` error:** `std::env::join_paths(...).unwrap_or_default()` sets `PATH=""` if any entry (e.g. a Windows `data_dir` containing `;`) fails `join_paths`. Filter invalid entries or fall back to `rest` instead of empty string.
  - **Eager `installed("npm")`:** `.and(installed("npm"))` scans PATH for `npm` even when `node` is missing or below `MIN_NODE_MAJOR`; use `.and_then(|_| installed("npm"))`.
  - **Unretried Windows `rename`:** `portable()` ignores `remove_dir_all(&dir)` failure and runs a single `std::fs::rename(&unpacked, &dir)`, which can fail transiently on Windows while Defender scans freshly unpacked executables.

---

## PR #128 — Windows Host Providers (`3f8ee43b`)

### <a id="f-19"></a>[F-19] Windows provider discovery & scheduled-task PATH edge cases

- **Severity:** Medium
- **Category:** Logic Bug / Gap
- **Locations:**
  - [host/process.ts](../../host/process.ts#L26-L44)
  - [host/process.ts](../../host/process.ts#L202-L206)
  - [host/process.ts](../../host/process.ts#L236-L248)
  - [host/windows.ts](../../host/windows.ts#L87-L123)
  - [src-tauri/src/harness.rs](../../src-tauri/src/harness.rs#L2781-L2785)
- **Details:**
  1. **`npmEntry` short-circuits on a broken first Pi package:** If `@earendil-works/pi-coding-agent/package.json` exists with a missing `bin` target while `@mariozechner/pi-coding-agent` is validly installed, `npmEntry` returns the missing path without checking `stat` and `providerLaunch` throws `"Missing npm provider entry point"` instead of falling through to the second package.
  2. **`agy` `.cmd` shim gap & Tauri mismatch:** Removing the Windows block enables `agy.exe`, but if Antigravity is installed via an IDE `.cmd` launcher (`agy.cmd`), `providerLaunch` rejects it because `agy` is not in `npmEntries`/`npmPackages`. Separately, `src-tauri/src/harness.rs:2781` still unconditionally returns `None` on `cfg!(windows)`.
  3. **`windowsTaskScript` PATH precedence & existing-task updates:** `service.ps1` puts the frozen install-time SSH `path` *ahead* of live registry `User` and `Machine` PATHs, so stale install-time directories override later registry updates until reinstall. Also, the `else` branch (existing task) never refreshes `service.ps1` on a plain `service install`.
- **Suggested Fix:**
  - Verify the candidate entry file exists inside `npmEntry` before returning it so fallback packages are tried.
  - Put live registry `Machine`/`User` PATH ahead of (or merged cleanly with) any required runtime directory rather than freezing the SSH session's entire `PATH` at the front.

---

## PR #127 — Antigravity Model Reporting & Per-Model Effort (`aced3ac3`)

### <a id="f-20"></a>[F-20] Stale effort aliases in `model_settings` missed in `launch_prompt` and `normalize_mobile_effort`

- **Severity:** Medium
- **Category:** Logic Bug
- **Locations:**
  - [crates/monocode-gpui/src/conversation.rs](../../crates/monocode-gpui/src/conversation.rs#L1213-L1225)
  - [crates/monocode-gpui/src/shell/mobile_host.rs](../../crates/monocode-gpui/src/shell/mobile_host.rs#L2400-L2427)
- **Root Cause:**
  1. In `conversation.rs:1217`, `if (has_levels && settings.effort.is_some()) || (!has_levels && !catalog::has_effort_control(model))` skips cleanup when `has_levels == true` and `settings.effort` is `None`, even if `settings.model_settings` still contains a stale effort alias (e.g., `thought_level: "xhigh"`). Meanwhile `selected_effort()` reads `saved_effort(&model_settings)` and clamps/falls back in the UI, causing UI/runtime divergence (and failures on Hermes or raw stale aliases sent via `wire_model_settings`).
  2. In `mobile_host.rs:2416-2421`, `normalize_mobile_effort` returns early when `settings.get("effort")` is `None` (ignoring stale aliases like `thought_level`/`reasoningEffort`), and also returns early when `model.efforts.contains(effort)` **without** stripping coexisting stale aliases (e.g., `{"effort": "high", "thought_level": "low"}` keeps `"thought_level"`).
- **Suggested Fix:**
  - In `conversation.rs:1217`, check `settings.effort.is_some() || catalog::saved_effort(&settings.model_settings).is_some()` (resolving via `selected_effort` / `model_effort`).
  - In `normalize_mobile_effort`, read via `catalog::saved_effort(settings)` and always strip non-canonical effort keys before inserting the resolved `"effort"`.

---

### <a id="f-21"></a>[F-21] Remote saved-catalog migration checks `models` keys but not `providers`

- **Severity:** Low
- **Category:** Migration Gap
- **Locations:**
  - [crates/monocode-core/src/catalog.rs](../../crates/monocode-core/src/catalog.rs#L361-L377)
- **Root Cause:** `migrate_saved_catalogs` checks only `entry.models.keys()` for `Kind::Antigravity`. If a saved remote catalog listed `"antigravity"` in `entry.providers` without a corresponding key in `entry.models` (e.g., an earlier empty/failed discovery), the stale remote catalog is retained.
- **Suggested Fix:** Check both `entry.providers.iter()` and `entry.models.keys()` for `Kind::Antigravity`.

---

### <a id="f-22"></a>[F-22] `QuickComposer::resolved_effort` drops effort for models using an effort control

- **Severity:** Low
- **Category:** Inconsistency
- **Locations:**
  - [crates/monocode-gpui/src/quick_composer.rs](../../crates/monocode-gpui/src/quick_composer.rs#L461-L467)
  - [crates/monocode-gpui/src/conversation.rs](../../crates/monocode-gpui/src/conversation.rs#L1240-L1249)
- **Root Cause:** Unlike `Conversation::effective_saved_effort` and `normalize_mobile_effort`, `QuickComposer::resolved_effort` calls `catalog::model_effort` directly without checking `catalog::has_effort_control(&model)` when `model.efforts.is_empty()`.
- **Suggested Fix:** Return `Some(effort.to_owned())` when `model.efforts.is_empty() && catalog::has_effort_control(&model)`.

---

### <a id="f-23"></a>[F-23] Minor TS/Rust divergence in Antigravity protocol parsing

- **Severity:** Low
- **Category:** Inconsistency
- **Locations:**
  - [src/integrations/harness/providers/antigravity/antigravityProtocol.ts](../../src/integrations/harness/providers/antigravity/antigravityProtocol.ts#L329-L348)
  - [src/integrations/harness/providers/antigravity/antigravity.ts](../../src/integrations/harness/providers/antigravity/antigravity.ts#L631-L635)
- **Root Cause:**
  - In `modelsFromSessionNew`, `sessionThoughtCurrent = String(option.currentValue ?? "")` executes *before* `if (values.length < 2) continue;`. A boolean `thought_level` option (such as `thinking`) appearing after the select option overwrites `sessionThoughtCurrent`.
  - Unlike Rust `catalog.rs`, TS only matches `option?.category === "thought_level"` without excluding `option.type === "boolean"` / `id === "thinking"` or checking `isAntigravityEffortKey(option.id)`.
  - In `antigravity.ts`, sorting entries leaves non-`effort` aliases in insertion order instead of deterministic alphabetical order as in Rust `acp.rs`.
- **Suggested Fix:** Skip `option.type === "boolean"` and `values.length < 2` before updating `sessionThoughtCurrent`, match `isAntigravityEffortKey(option.id)` consistently with Rust, and add a lexical tie-breaker to the entry sort.

---

## PR #131 — Build Warnings (`d52d0620`)

No issues found. `ssh::upgrade_script` had no remaining callers and `UsageFooter::kind` is test-only.

---

## Recommended Fix Order

1. **P0 — Broken Remote Orchestration Core (PR #130):** [F-01](#f-01) (`launch_settings_for` remote model lookup), [F-02](#f-02) (`app_conversation` remote history), [F-03](#f-03) (`REMOTE_RELAY` multi-window routing), [F-04](#f-04) (`hostAppCli` PowerShell quoting).
2. **P1 — Reliability & Correctness (PR #130, #129, #127):** [F-05](#f-05) (permanent relay disable), [F-06](#f-06) (retry drops `context`/`appAccess`), [F-07](#f-07) (`internal_message` / `MAX_WAKEUPS`), [F-08](#f-08) (agent title overwritten), [F-09](#f-09) (`agents.start` rollback/retry), [F-10](#f-10) (`app-relay` limits), [F-11](#f-11) (project queue race), [F-16](#f-16) (cross-platform tar/`+x`), [F-20](#f-20) (stale effort alias cleanup).
3. **P2 — Optimization & Polish:** [F-14](#f-14) (piggyback `app.pending` on `sessions.sync`), [F-15](#f-15) (cached remote catalog in `agents.start`), [F-17](#f-17), [F-18](#f-18), [F-19](#f-19), [F-12](#f-12), [F-13](#f-13), [F-21](#f-21), [F-22](#f-22), [F-23](#f-23).
