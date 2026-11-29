# Monocode mobile

The Expo app lives in this directory and has its own npm dependencies and lockfile. The app pairs with the desktop over QUIC and shows its real workspace. Use a Node.js LTS release for development.

## Run locally

From the repository root:

```bash
cd mobile
npm ci
npm run ios
```

`npm run ios` first builds the Rust connection library, then creates and installs the development build in an iOS simulator, then starts Metro. It requires Xcode 27.1 or newer (including the iOS 27.1 SDK for hinge observation) and an installed iOS Simulator runtime (Xcode > Settings > Components). For Android, install Android Studio and start an emulator, install an Android NDK, set `ANDROID_NDK_HOME`, then use `npm run android`. Rust and rustup must be installed for both platforms. Use `npm run ios -- --device` or `npm run android -- --device` to build for a connected physical device. A physical iPhone needs Developer Mode enabled and a unique `ios.bundleIdentifier` in `app.json`.

After the first build, use `npm start` for everyday TypeScript and JavaScript changes. Press `i` or `a` in the Expo terminal to open the installed development build in a simulator or emulator. Rebuild after adding native modules, changing `app.json`, or upgrading Expo. Regenerate native folders with `npx expo prebuild --clean` before rebuilding in those cases. The generated `ios/` and `android/` folders are ignored by Git.

The routes are in `src/app/`:

- `_layout.tsx` gates the workspace behind pairing and keeps one navigation stack inside `WorkspaceLayout`. A projects/recent-sessions sidebar appears when the container has at least 740 points of usable width; narrower containers keep compact navigation. This width-based behavior also applies to tablets and wide Android windows.
- `project/[projectId]/index.tsx` is the new session screen for a project.
- `project/[projectId]/session/[sessionId].tsx` is a session transcript (accepting an optional `leadId` param for child agent deep-links).
- `agents.tsx` is a modal sheet showing an orchestrator lead's Agent Roster.
- `mono/[monoId].tsx` is a mono's conversation.

On iPhone Duo running iOS 27.1 or newer, folding in portrait to an opening of about 120° or less focuses the visible chat composer. A slight bend does not trigger it; opening past 150° rearms it. Dismissing the keyboard keeps it dismissed until you leave and re-enter that posture. Folding while the composer is unavailable or a sheet/menu is presented does not defer focus until later. Other devices keep manual keyboard focus. In Device Hub, disable **Device → Keyboard → Simulate Hardware Keyboard** to test the onscreen keyboard.

The sidebar and pane resizing preserve the mounted conversation and draft. Native transcript scroll anchoring still needs simulator/device validation; mocked React tests establish component identity rather than native scroll offsets.

## Pair with desktop

Run the desktop app from the repository root, open **Settings → Mobile**, enable mobile access and choose **Pair device**. Scan the code in the mobile app, then choose the projects and monos to include. You can select nothing and choose later. **Mobile Settings → Projects and monos** changes the selection at any time; choices are remembered per desktop, including after reconnecting.

Pairing codes expire after 15 minutes and work once. The shared Rust module uses QUIC and mutually authenticated TLS 1.3, with the desktop identity pinned by the code. Long-lived private keys are stored in the desktop OS keyring and the phone’s SecureStore. Desktop settings list paired devices and let you revoke them. Selection controls what appears on the phone; a paired device has workspace access.

Remote connections go directly to the desktop. Automatic NAT-PMP/UPnP router mapping is enabled when mobile access is first enabled. A restrictive router or carrier NAT can require a reachable VPN address or manual UDP forwarding to port **38416**. Configure the remote address before generating a code. The desktop must remain awake and running.

Workspace lists refresh while the phone is active. Opening a conversation reads its latest 200 user/assistant blocks from the desktop, with active conversation updates, text sending, starting sessions, stopping turns, and answering agent questions and approvals directly on the phone (including **Allow for session** when supported). The changes view reads real Git changes on demand. The app retains the workspace list for offline navigation and keeps failed-send drafts; it does not queue commands offline.

## Orchestration & approvals on mobile

When paired with a desktop or remote MonoCode host that advertises orchestration and approval capabilities:

- **Orchestrator & Plan composer modes**: Tap the mode chip beside the model picker in the expanded composer to switch between **Default**, **Orchestrator**, and **Plan** modes (when `orchestratorModes` is supported). Draft mode is kept per draft/session and preserved if a send is retried. Active orchestrator leads display an **Orchestrator** indicator pill in the composer.
- **Agent Roster (`agents.tsx`)**: Open a lead's roster from the toolbar chip, composer Orchestrator pill, or the orchestration badge on lead session cards. The roster shows who is driving the lead (**Autonomous on host**, **Driven by desktop**, or **Desktop offline**), live counts, active agents with **Stop** and **Close** controls, a collapsible **past agents** section with outcome badges, and a confirmed **Stop lead & all agents** action.
- **Lead ↔ Agent navigation & blocked-agent attention**: Child agents stay out of top-level session lists, live/finished decks, and Recents while remaining searchable with parent lead context. Leads stay in the **Live** deck while any child agent is working or blocked. When viewing a lead with blocked child agents, an attention card appears above the composer to **Allow**, **Allow for session** (when `canRemember` is set), or **Deny** approvals inline, or **Open agent** for full context and questions. Child agent chats show a compact parent-lead breadcrumb (`← Lead · <agent>`) with quick Stop and Close actions, and push notifications deep-link directly to blocked child agents while preserving lead context.
- **Collapsible agent updates**: Orchestration updates in a lead's transcript render as collapsible **Update from agents** rows that tap to expand full details.
- **Filtering & waiting indicators**: Session cards show distinct **Needs approval** and **Needs answer** caution badges, and the session filter menu includes a **Needs you** filter covering waiting sessions and leads with blocked child agents.

The transport is an Expo local native module in `modules/monocode-link`, built by `scripts/build-native-link.mjs`. **Expo Go cannot load it**; rebuild the development app after changing native code. `npm run native:ios` and `npm run native:android` build the library separately. Generated native libraries and platform folders are ignored by Git.

## Pair with a machine

The app can also work with a MonoCode host on another machine without the desktop running. In desktop **Settings → Connections**, choose **Pair phone** on the machine and scan its code; the phone reaches the host through Tailscale Serve (see `docs/remote-access.md`). Requests go to the host's `/mobile` route over HTTPS, or HTTP inside the tailnet, through the same native module: `crates/mobile-link/src/machine.rs` carries them, and the host answers in `host/mobile.ts` with the same shapes a desktop sends. **Settings → Connections** on the phone switches between paired desktops and machines. Both desktops and remote hosts use the same unified wire contract for approvals and orchestration.

## Switch provider accounts

Tap the model in the composer, then **Account**, to choose a Claude Code or Codex profile saved on your desktop. Each provider keeps its own selection. Choosing another account from an existing chat opens a new conversation with the same model and permissions; the original stays in history. Add accounts and complete sign-in in desktop **Settings → Accounts**.

The account card also shows the desktop footer's usage windows, percentages and reset times. Tap **Refresh** or pull down in the model picker to reload usage for the provider's accounts.

## EAS development builds

Run EAS commands from `mobile/`. The iOS development and production profiles pin the Xcode 27.1 build image in `eas.json`; the simulator profile inherits it. Changes to the native transcript or hinge observer require a new native build, rather than only an EAS Update. The build input must include the root Cargo workspace and its path dependencies. The `eas-build-pre-install` hook installs the pinned Rust toolchain and builds the native transport before CocoaPods/Gradle runs.

The `development` profile builds for Android or physical iOS devices; `development-simulator` builds for the iOS simulator. EAS requires an Expo account, and physical iOS distribution requires Apple signing credentials.

```bash
npx eas-cli@latest login
npx eas-cli@latest build --platform ios --profile development-simulator
# or: npx eas-cli@latest build --platform android --profile development
```

Install the completed development build, then run `npm start` to connect it to Metro.

## Check the project

```bash
npx tsc --noEmit
npm run lint
```

The desktop app at the repository root remains a separate npm project.
