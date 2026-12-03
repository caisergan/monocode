# MonoCode Mobile: "Obsidian Instrument" Design & Architecture Specification

**Status:** Phase 1 Design Spec (Prototype Validation Before Production Implementation)  
**Target Platform:** Expo SDK 57 / React Native 0.86.3 (iOS 26+ Liquid Glass primary, Android BlurView fallback, iPad split-view)  
**Scope:** Mobile UI/UX architecture, design token system, spatial shell, screen blueprints, and Phase 2 React Native mapping.

---

## 1. Design Philosophy: "Obsidian Instrument"

MonoCode Mobile is a remote command instrument for autonomous coding agents, not a generic chat wrapper. It operates in two distinct modes: quick glances under thumb (checking quota, triaging blocked approvals, scanning running agents) and focused technical inspection (reading transcripts, steering sessions, reviewing unified diffs).

### 1.1 Synthesis of Reference 1 (Bento Modularity) and Reference 2 (Frameless Obsidian Restraint)

The visual direction synthesizes two obsidian instrument references into one coherent system:

- **Reference 2 (Frameless Obsidian Restraint) is the primary default surface language.** Primary telemetry, headlines, session rows, and data visualizations sit directly on a deep black-obsidian canvas (`#050507` to `#090A0D`). Hierarchy is established through typographic scale, negative space, vertical rhythm, and 1px hairline rules (`rgba(255, 255, 255, 0.06)`), rather than wrapping every group in grey boxes.
- **Reference 1 (Bento Modularity) supplies structural discipline where separation carries semantic weight.** Secondary or bounded modules earn an inset container (`#121318` with a subtle top-lit specular rim) only when they represent:
  1. **An identity or hardware badge** (for example, the Account tier module with its brushed-silver `Pro 5x` plate inside the Usage Deck).
  2. **An interactive control deck** (for example, the pinned Active Model Configuration Deck in `ModelPicker`, or a staged/unstaged file group in `ChangesView`).
  3. **An urgent interruption or modal overlay** (for example, `ApprovalCard`, `QuestionCard`, `UsageLimitCard`, or the expanded `AgentsDock` half-screen sheet).
  4. **Floating glass chrome** (top capsule bar, morphing composer, detached bottom telemetry pill).

**Rule of Enclosure:** Never nest a framed card inside another framed card. When telemetry or lists live on the root obsidian canvas, reserve surface elevation exclusively for interactive pills, active selection states, and secondary inset modules.

### 1.2 Chromatic Discipline

The interface uses a **95% achromatic obsidian, cool graphite, and platinum palette** paired with three strictly bounded semantic signals:

| Role | Token | Dark Hex | Strict Usage Boundary |
| --- | --- | --- | --- |
| **Live Health & Capacity** | `--signal-green` | `#18E642` | Weekly quota remaining bar, live telemetry pill indicator ring, healthy host connection dot, git diff additions. Never used for decorative icons or generic buttons. |
| **Needs You & Caution** | `--signal-amber` | `#F5A524` | Blocked agent approvals/questions (`Needs you`), low quota (`>=80%` used), Full Access permission state, `Max` reasoning effort tier, Plan mode pill. |
| **Exhausted & Destructive** | `--signal-crimson` | `#FF5454` | Exhausted quota (`100%` used / `>=90%` bar threshold), destructive actions (Delete, Close Agent, Stop All), git diff deletions, session errors. |
| **Neutral Interactive Focus** | `--ink-primary` | `#F4F5F7` | Active segmented tabs, selected provider pills, primary send/commit CTAs, sparkline peaks, platinum heatmap highs. Replaces the legacy blue `#4c9ef5` default accent so green remains the unmistakable live signal. |

*Note on Theme Compatibility:* MonoCode's existing `THEMES` (`mono`, `ocean`, `grove`, `ember`, `iris`, `rose`) and per-Mono `AccentOverride` remain supported as user-selectable washes, with **Obsidian (`mono`)** as the default instrument theme and an optional **Cobalt** telemetry accent (matching Ref 1's cobalt heatmap).

---

## 2. Design Tokens (Exact Spec)

### 2.1 Color System (Obsidian Dark Primary + Alabaster Light Counterpart)

#### Core Surfaces & Ink

| Token | Semantic Role | Obsidian Dark (Hex / OKLCH) | Alabaster Light (Hex / OKLCH) |
| --- | --- | --- | --- |
| `--bg-canvas` | Root app & frameless canvas | `#050507` / `oklch(0.115 0.006 264)` | `#F6F7F9` / `oklch(0.974 0.003 264)` |
| `--bg-obsidian` | Drawer, sidebar, secondary backdrop | `#090A0D` / `oklch(0.145 0.007 264)` | `#EFF1F5` / `oklch(0.955 0.005 264)` |
| `--bg-inset` | Selective inset module (Account card, modal sheet base) | `#121318` / `oklch(0.188 0.009 264)` | `#FFFFFF` / `oklch(1.000 0 0)` |
| `--bg-surface` | Controls, pill tracks, user bubble, code block | `#181A20` / `oklch(0.218 0.011 264)` | `#E8EBF0` / `oklch(0.938 0.006 264)` |
| `--bg-raised` | Active thumb, pressed fill, hovered row | `#22252E` / `oklch(0.265 0.013 264)` | `#DCE0E8` / `oklch(0.904 0.008 264)` |
| `--ink-primary` | Primary copy, hero KPIs, active icons | `#F4F5F7` / `oklch(0.968 0.003 264)` | `#0E1015` / `oklch(0.172 0.010 264)` |
| `--ink-secondary` | Subtitles, metadata, inactive tab labels | `#A1A6B2` / `oklch(0.725 0.014 264)` | `#4B515E` / `oklch(0.435 0.017 264)` |
| `--ink-muted` | Timestamps, section labels, placeholders | `#646975` / `oklch(0.520 0.015 264)` | `#767D8C` / `oklch(0.588 0.016 264)` |
| `--ink-faint` | Disabled icons, fold rails, empty tracks | `#3C404A` / `oklch(0.372 0.014 264)` | `#AEB4C0` / `oklch(0.768 0.012 264)` |
| `--ink-inverse` | Ink on platinum/high-contrast pills | `#07080A` / `oklch(0.132 0.006 264)` | `#FAFAFC` / `oklch(0.985 0.002 264)` |

#### Semantic Signals & Thermal Accents

| Token | Semantic Role | Obsidian Dark (Hex / OKLCH) | Alabaster Light (Hex / OKLCH) |
| --- | --- | --- | --- |
| `--signal-green` | Healthy quota fill, live ring, additions | `#18E642` / `oklch(0.818 0.258 144.5)` | `#08A82F` / `oklch(0.642 0.205 145)` |
| `--signal-green-glow` | Outer halo on active quota bar / live dot | `rgba(24, 230, 66, 0.28)` | `rgba(8, 168, 47, 0.18)` |
| `--signal-amber` | Needs You, approval, low quota, Max effort | `#F5A524` / `oklch(0.790 0.165 72.5)` | `#C27600` / `oklch(0.620 0.145 68)` |
| `--signal-crimson` | Exhausted quota, destructive, deletions | `#FF5454` / `oklch(0.675 0.215 24.0)` | `#D92638` / `oklch(0.555 0.210 20)` |
| `--thermal-ultra` | Ultra reasoning effort, file references | `#B78BFA` / `oklch(0.715 0.165 294.0)` | `#7C3AED` / `oklch(0.541 0.246 293)` |
| `--signal-cobalt` | Optional cobalt accent & orchestrator link | `#3B9EFF` / `oklch(0.695 0.175 248)` | `#1A6FD4` / `oklch(0.545 0.165 252)` |

#### Specular Rims, Hairlines & Hardware Metallic Plate

| Token | Value (Dark) | Value (Light) | Application |
| --- | --- | --- | --- |
| `--hairline` | `rgba(255, 255, 255, 0.06)` | `rgba(14, 16, 21, 0.08)` | Row dividers, 3-column KPI separators |
| `--rim-stroke` | `rgba(255, 255, 255, 0.085)` | `rgba(14, 16, 21, 0.10)` | Inset modules, pills, capsule shells |
| `--rim-specular` | `linear-gradient(135deg, rgba(255,255,255,0.16) 0%, rgba(255,255,255,0.03) 45%, rgba(255,255,255,0.02) 70%, rgba(255,255,255,0.10) 100%)` | `linear-gradient(135deg, rgba(255,255,255,0.9) 0%, rgba(14,16,21,0.06) 50%, rgba(14,16,21,0.12) 100%)` | Top-left / bottom-right specular rim on glass capsules & Android `LiquidView` fallback |
| `--silver-plate` | `linear-gradient(135deg, #F7F8FA 0%, #D9DDE3 32%, #B8BFC9 58%, #E5E8EE 84%, #C4CBD5 100%)` | Same metallic plate with `1px solid rgba(14,16,21,0.12)` | Brushed-silver metallic hardware card inside Account tier module (engraved provider glyph at `#181A20` 34% opacity, inner top highlight `rgba(255,255,255,0.85)`) |

#### Data Visualization Ramps (7-Row Token Heatmap & Cost Sparkline)

| Step | Monochrome Platinum (Default, Ref 2) | Cobalt Accent (Optional, Ref 1) | Light Mode Platinum |
| --- | --- | --- | --- |
| **L0 (Empty)** | `#111317` / `oklch(0.184 0.008 264)` | `#111317` / `oklch(0.184 0.008 264)` | `#E7EAF0` |
| **L1 (Low)** | `#272A33` / `oklch(0.285 0.013 264)` | `#0C2747` / `oklch(0.275 0.072 252)` | `#C7CDD9` |
| **L2 (Mid)** | `#565B69` / `oklch(0.472 0.017 264)` | `#134E8E` / `oklch(0.425 0.125 252)` | `#8F98AA` |
| **L3 (High)** | `#9CA2B0` / `oklch(0.712 0.015 264)` | `#1D82E6` / `oklch(0.600 0.182 250)` | `#4D5566` |
| **L4 (Peak)** | `#F2F4F8` / `oklch(0.964 0.004 264)` | `#6CC4FF` / `oklch(0.815 0.128 232)` | `#0E1015` |

Sparkline bars map normalized height `h in [0, 1]` directly to luminance (`#2A2D36` at low volume to `#F2F4F8` at peak volume), with `borderRadius: 3` rounded caps and a subtle 2pt horizontal scrub track underneath.

### 2.2 Typography Scale & Tabular Numerals

- **Primary UI Font:** System SF Pro (`-apple-system` / `System` on iOS, `Inter` / `Roboto` fallback on Android & web prototype).
- **Technical / Code Font:** SF Mono (`Menlo` on iOS, `monospace` on Android, `'SF Mono', 'JetBrains Mono', monospace` in web prototype).
- **Strict Tabular Numeral Rule:** Every percentage, token count, USD estimate, countdown, diff line counter (`+142 -28`), timestamp, and odometer digit MUST apply `fontVariant: ["tabular-nums"]` (CSS `font-variant-numeric: tabular-nums`) so live updates never cause horizontal layout jitter.

| Token | Size / Line | Weight | Tracking | Font | Usage |
| --- | --- | --- | --- | --- | --- |
| `display.kpi` | `32pt / 36pt` | `700` | `-0.8px` | UI Sans (tabular) | Hero weekly quota (`97%`) |
| `title.metric` | `22pt / 26pt` | `700` | `-0.5px` | UI Sans (tabular) | 30d cost (`$1,301`), Account tier (`Pro 5x`), Token totals (`16.9M`) |
| `title.screen` | `17pt / 22pt` | `700` | `-0.35px` | UI Sans | Session title, drawer active row, modal header |
| `body.primary` | `15pt / 21pt` | `500` | `-0.15px` | UI Sans | Session card title, transcript prose, file name |
| `body.secondary` | `13pt / 18pt` | `500` | `0px` | UI Sans | Branch name, model name, status detail, pill copy |
| `label.micro` | `11.5pt / 15pt` | `600` | `+0.3px` | UI Sans | Section micro-headers (`WEEKLY QUOTA`, `MONOS`, `STAGED`), effort stops |
| `code.diff` | `12.5pt / 18pt` | `500` | `0px` | Mono (tabular) | Unified diff lines, file paths, git status letter (`M`/`A`/`D`), session ID |

### 2.3 Radii, Elevation & Glass Material Hierarchy

All curved corners use continuous squircles (`borderCurve: "continuous"` on iOS).

| Surface Level | Radius | Fill / Material | Border | Where Used |
| --- | --- | --- | --- | --- |
| **L0 Canvas** | `0` | Solid `--bg-canvas` (`#050507`) | None | Root screens, frameless telemetry blocks |
| **L1 Inset Module** | `20pt` | `--bg-inset` (`#121318`) | `hairlineWidth` `--rim-stroke` | Account card, Active Model Command Deck, Staged/Changes groups, Approval/Question cards |
| **L2 Interactive Control** | `12pt` (rows/tracks) / `9pt` (thumbs) | `--bg-surface` / `--bg-raised` | `hairlineWidth` `--rim-stroke` | Effort scrubber track, access buttons, provider tabs, search input |
| **L3 Floating Glass Chrome** | `999pt` (pills, circles) / `25pt` (expanded composer) / `30pt` (Agents Panel) | **iOS 26+:** `GlassView` (`expo-glass-effect`, `glassEffectStyle="regular"`, `tintColor` obsidian wash `rgba(12,13,18,0.52)`)<br>**Android / older iOS:** `LinearGradient` (`--rim-specular`, `1px` padding) wrapping `BlurView` (`expo-blur`, `intensity={34}`, `blurMethod="dimezisBlurViewSdk31Plus"` via `GlassBlurTarget`, tint `rgba(18,19,24,0.72)`) | Native glass specular rim (iOS) / gradient hairline (Android) | Top capsule bar, segmented switch, morphing composer, detached bottom quota pill, folded `AgentsDock` deck |

### 2.4 Motion & Fluid Physics Laws

Motion follows physical continuity and immediate interruptibility:

1. **Critically Damped Springs for Spatial Transitions:** Sheet opens, composer morphs, segmented thumb slides, and page snaps use critically damped or near-critically damped springs (`dampingRatio: 1.0`, `duration: 280ms` for state swaps; `dampingRatio: 0.92`, `duration: 300ms` for interactive pager settles). Eliminate loose bounce on utility controls: replace `LiquidView.tsx`'s current `SPRING = { damping: 15, stiffness: 100, mass: 0.8 }` and `pressedScale = 1.05` (which inflates buttons) with a tactile press-in depression (`pressedScale = 0.97`, `dampingRatio: 1.0`, `duration: 140ms`).
2. **Velocity Handoff & Momentum Projection:** Horizontal swipes (Usage Deck providers, Project Pages, Drawer) and vertical drags (Agents Panel, Modal Sheets) project release velocity using WWDC exponential deceleration (`projectVelocity(v, 0.994..0.998)`) and inject release velocity directly into the settling `withSpring`. Rubber-banding (`rubberbandOffset`) resists edge overscroll smoothly.
3. **Interruptible Gestures:** Grabbing any moving drawer, pager, scrubber thumb, or sheet mid-flight cancels the active animation on the UI thread (`react-native-reanimated` worklets) with zero snap-back.
4. **Causal Haptics (`expo-haptics`):**
   - `selectionAsync()` on discrete detents (segmented switch, effort stop crossing, provider swipe crossing).
   - `impactAsync(Light)` on pill press, filter toggle, and account focus.
   - `impactAsync(Medium)` on Stop turn, account switch commit, and staging actions.
   - `notificationAsync(Warning)` on selecting `Full` access or triggering a blocked-agent triage.
   - `notificationAsync(Success)` on settled agents handoff, commit success, and copy ID.
5. **Accessibility Degradation:**
   - **Reduced Motion (`useReducedMotion()` + `ReduceMotion.System`):** Replace spring translations, coin flips (`FlipInEasyY`), thermal dot shimmers, and pulsing rings with crisp `120ms` cross-fades or static indicators.
   - **Reduced Transparency / Android Low-End:** Bypass blur sampling and fall back to opaque `--bg-inset` (`#121318`) with `1px` `--rim-stroke` border so text contrast stays `>= 10:1`.

---

## 3. High-Level Mobile UI/UX Architecture

### 3.1 Diagnosis of Current Mobile Friction Points

Auditing `mobile/src/` reveals six concrete UX friction points that the Obsidian Instrument redesign resolves:

1. **Quota & Account Telemetry Is Buried Two Taps Deep (`ModelPicker.tsx`, `UsageDeck.tsx`):** Users have zero ambient visibility into remaining weekly quota or reset timing. Checking usage requires focusing the composer, tapping the model chip, then tapping `UsageHeaderPill` to unfold a collapsible sub-card inside the model sheet. The current `UsageDeck` also lacks token totals, estimated spend sparklines, and activity heatmaps, and renders healthy meters in blue (`#4c9ef5`) with cramped `4.5pt` bars.
2. **Changes Is Hidden From Primary Navigation (`projectHeader.tsx`):** `PROJECT_VIEWS` only exposes `["chat", "sessions"]`, leaving `ChangesView` hidden behind the subtle `WorkspaceMenu` subtitle or inside an open session's toolbar. On mobile, checking what an agent modified is a first-class workflow that deserves a top-level segment.
3. **Flat Neutral Charcoal Lacks Depth Hierarchy (`theme.ts`):** The current dark palette (`#131313` background, `#202020` surface, `#4c9ef5` blue accent) feels washed out on OLED screens and scatters blue accents across spinners, links, badges, chat avatars, and quota rings, diluting urgency when something actually needs attention.
4. **Collapsed Composer Hides Active Context (`Composer.tsx`):** At rest, the 50pt composer pill hides the selected model, effort tier, permission level, and git branch until the user focuses the text field. Users cannot verify whether they are about to send on `Full` access or `Ultra` effort before typing.
5. **Bottom Stack Competition (`ProjectScreen.tsx`, `LiveSessions.tsx`, `AgentsDock.tsx`):** On the New Session screen, `FinishedSessions`, `NowWorking`, and `Composer` stack vertically with inconsistent visual density, while quota status has no persistent home.
6. **Phone Drawer vs. iPad Sidebar Drift (`WorkspaceDrawer.tsx` vs. `WorkspaceSidebar.tsx`):** The phone drawer shows `Chats`, `Monos`, `Projects`, search, and filter menus, whereas the wide-window `WorkspaceSidebar` reorders sections (`Chats`, `Projects`, `Monos`, `Recent sessions`) and omits search and filtering entirely.

### 3.2 Redesigned 4-Layer Spatial Shell

```
┌──────────────────────────────────────────────────────────┐
│ LAYER 1: Persistent Obsidian Capsule Top Chrome          │
│ [ ☰ mono-app ▾ ]   [ New | Sessions | Changes•3 ]   [⚙] │
├──────────────────────────────────────────────────────────┤
│ LAYER 2: Frameless Obsidian Canvas (Swipeable Pages)     │
│                                                          │
│  • Page 0: Workspace Command Home (New Session)          │
│  • Page 1: Sessions & Orchestration Feed                 │
│  • Page 2: Git Changes & Unified Diff                    │
│  • Pushed Stack: Active Session Transcript + AgentsDock  │
│  • Dedicated Sheet/Route: Usage & Accounts Telemetry     │
│                                                          │
│  (Zero heavy card chrome on primary content; negative    │
│   space + 1px hairlines + selective #121318 inset cards) │
├──────────────────────────────────────────────────────────┤
│ LAYER 4: Detached Floating Bottom Telemetry / Triage     │
│         ╭──────────────────────────────────────╮         │
│         │ ((●))  Weekly 97%  ·  6d left     ↗ │         │
│         ╰──────────────────────────────────────╯         │
└──────────────────────────────────────────────────────────┘
  LAYER 3: Native Sheets & Drawers (Overlay)
  • Left Swipe / Scope Pill -> Workspace & Host Drawer
  • Composer Model Pill     -> Model & Command Sheet
  • Utility Cog             -> Settings & Host Telemetry
```

#### Layer 1: Persistent Obsidian Capsule Top Chrome
- **Left Slot (Scope Capsule):** Combines the drawer trigger, active project/Chats mascot, and compact scope name (or back button + title/lineage pill on pushed sessions). Shows an amber dot if any Mono is unread or any other project needs attention.
- **Center Slot (Obsidian Glass Segmented Switch):** Restores the 3-segment pill (`New | Sessions | Changes`) for project workspaces (`New | Chats` when in `Chats (~)` since home directory chats have no git repo). Unselected segments collapse to crisp icons (with a tabular count badge on `Changes` when `changes.length > 0`); the active segment smoothly expands its label and slides a `--bg-raised` specular thumb synchronized 1:1 with horizontal swipe `progress`.
- **Right Slot (Circular Utility Actions):** Single `44pt` obsidian glass circle for Settings (on project home) or contextual `Agents` / `Changes` + `•••` action capsule (inside an active session).

#### Layer 2: Primary Destinations
1. **Workspace Command Home (`New`):** Clean obsidian command surface with quiet workspace/worktree selector (`main` / `new worktree` / existing worktree) tucked below Layer 1, subtle ambient empty state (or compact `LiveSessions` now-working pill when background runs exist), and the morphing obsidian glass `Composer` anchored above the bottom telemetry safe zone. A compact **pre-focus telemetry strip** right above or inside the resting composer subtly displays `Provider · Model · Effort` and an amber lock indicator if `Full` access is armed.
2. **Sessions & Orchestration Feed (`Sessions`):** Frameless hairline-divided session feed directly on `#050507`. Active/blocked sessions pin clearly at top with crisp status cues: pulsing `#18E642` ring or monochrome terminal spinner for working, `#F5A524` amber pill for `Needs approval` / `Needs answer` / `N blocked`, and inline tappable orchestration chip (`3 agents`) that jumps straight into the lead's `AgentsDock`. Bottom pinned glass search + filter capsule.
3. **Active Session Transcript + Floating Agents Dock (Pushed Route):** Full-bleed native scroll transcript with obsidian user bubbles (`#181A20` with hairline rim), frameless assistant markdown with monospace fenced code blocks, and collapsible tool rails. Orchestrated leads anchor `AgentsDock` directly above `Composer` (folded peeking deck -> half-screen floating glass panel with inline approve/answer triage). Child agent sessions surface a tappable **Lead Lineage Pill** in the top bar that opens `SiblingSwitcherMenu`.
4. **Signature Usage & Accounts Telemetry Deck (1-Tap Portal from Layer 4 Pill or Model Sheet):** Directly realizes Ref 2's frameless obsidian architecture with Ref 1's modular telemetry completeness:
   - Top capsule back/dismiss pill (`< Return`) + muted `Usage` title + right circular refresh/settings buttons.
   - Provider filter rail (`Overview` + `Codex`, `Claude`, `Antigravity`, `DeepSeek`, etc.) with monochrome provider emblems and active specular capsule.
   - **Frameless Hero Weekly Quota Block:** Large `32pt` tabular remaining percentage (`97% remaining`, `3% used`, `Resets in 6d 23h`), full-width `8pt` glowing `#18E642` progress bar (shifts to `#F5A524` at `<=20%` left, `#FF5454` at `<=10%` left), and 3-column hairline-divided token counters (`24h Tokens`, `30d Tokens`, `All-time Tokens`).
   - **Selective Inset Account Module (`#121318`, `20pt` radius):** Plan tier (`Pro 5x`), credit balance (`0`), the signature **brushed-silver metallic hardware plate** (`--silver-plate`) with engraved provider emblem, reset count, and 1-tap multi-account switcher when `accounts.length > 1`.
   - **Frameless Cost Estimation Block:** 30-day total (`$1,301`), rounded monochrome platinum bar sparkline with scrub track, and 24-hour estimate (`$8.45 · Est.`).
   - **Frameless Token Activity Heatmap:** `Daily | Weekly | Cumulative` segmented pills + 7-row scrollable activity grid rendered in monochrome platinum by default (with Cobalt ramp option in Settings).
5. **Git Changes & Unified Diff (`Changes`):** Top-level swipeable page (and modal route from an active session). Collapsible `Staged Changes` and `Changes` inset modules with tabular `+add / -del` counts in `#18E642` and `#FF5454`, circular check toggles, file-type icons, and a single contextual glass CTA pill at the bottom (`Stage All` -> `Commit N files` -> `Publish Branch` / `Sync` / `Create PR`). Tapping any file opens the full-bleed monospace Unified Diff sheet.

#### Layer 3: Supporting Native Sheets
- **Workspace & Host Drawer:** Unifies phone drawer and iPad sidebar ordering: Host Selector pill (showing green live dot / amber reconnecting / crimson offline) -> Filter & New Mono actions -> Pinned `Chats (~)` -> `Monos` (with pixel mascots, unread dot, working shimmer) -> `Projects` (with mascots and amber Needs You dots) -> Bottom glass search + Settings cog.
- **Model & Command Sheet (`ModelPicker`):** Single-surface obsidian sheet with inline morphing search, top-right radial quota pill (deep-linking to full Usage Deck), pinned inset **Active Configuration Deck** (Model identity + Fast pill + tactile `EffortScrubber` with amber Max / violet Ultra thermal ticks + 4-mode `InlineAccessBar`), horizontal Provider Rail (`Saved` + providers), and hairline-separated model list.
- **Settings & Host Telemetry Sheet:** Paired host diagnostics (desktop vs. direct machine host, latency, daemon version), appearance & heatmap ramp selector (Obsidian Platinum default vs. Cobalt, Dark/Light/System), default model/effort, and usage display mode (`Remaining %` vs `Used %`).

#### Layer 4: Detached Floating Live Quota / Telemetry Pill
Inspired directly by the detached pill beneath the window in both Ref 1 and Ref 2:
- **Default Resting State:** Centered obsidian glass capsule (`36pt` height, `--rim-specular` border) floating cleanly above the home indicator on non-keyboard screens (and auto-tucking smoothly when the keyboard rises or inside an active composer typing flow so it never steals vertical chat space). Displays a glowing `#18E642` live ring + tabular copy: `Weekly 97% · 6d left`. Tapping opens the **Usage & Accounts Telemetry Deck** in 1 tap.
- **Ambient Priority Escalation (Single-Slot Rule):** To avoid bottom-edge pill pileups, Layer 4 uses a strict priority state machine:
  1. **Priority 1 (Amber Triage):** If any session or child agent in the active scope is blocked (`approval` / `question`), the pill morphs smoothly into an amber-rimmed triage capsule: `● 1 Needs You · builder-agent · Review ↗`. Tapping jumps directly to the blocked request.
  2. **Priority 2 (Active Run Summary):** On `Sessions` or `Changes` when agents are working and nothing is blocked, tapping or swiping horizontally on the pill cycles between `Weekly 97% · 6d left` and `2 running · Codex · Tap to inspect`.
  3. **Priority 3 (Default Quota Awareness):** `((●)) Weekly 97% · 6d left` (amber ring at `<=20%` remaining, crimson ring at `0%` / exhausted).

### 3.3 Responsive iPad / Wide Window (`>=740pt`) Adaptation

Preserving `WorkspaceLayout.tsx`'s exact breakpoint (`SIDEBAR_WIDTH (260) + MIN_CONTENT_WIDTH (480) = 740pt`):
- **Persistent Left Obsidian Rail (`260pt`, `#090A0D`):** Uses the exact unified hierarchy as the phone drawer (`Host Selector` -> `Search` -> `Chats (~)` -> `Monos` -> `Projects` -> `Recent Sessions`), separated from the main canvas by a `1px` `--hairline` rule. The left drawer trigger button hides automatically when the rail is pinned.
- **Adaptive Content Canvas (`>=480pt`):**
  - Usage Telemetry Deck shifts from single-column stacked layout (phone `<740pt`) into Ref 2's **2-column upper telemetry grid** (`65%` frameless Weekly Quota left, `35%` inset Account + brushed-silver plate right), with full-width Cost Sparkline and 7-row Heatmap spanning cleanly underneath.
  - Active Transcript & Diff views cap prose measure at `720pt` centered for comfortable scanning while keeping full-width horizontal scroll for code diffs.
  - Layer 4 Detached Telemetry Pill docks at the bottom center of the content pane (never overlapping the sidebar).

---

## 4. Screen-by-Screen Blueprint & State Matrix

### 4.1 Screen Architecture Summary

| Screen | Primary Layout & Visual Hierarchy | Key Interactions |
| --- | --- | --- |
| **1. Workspace Command Home (`New`)** | Layer 1 top chrome (`New` active) -> slim worktree/branch selector -> negative-space obsidian canvas with optional `LiveSessions` pill -> morphing `Composer` with visible model/effort/access metadata -> Layer 4 Telemetry Pill (tucks when keyboard opens). | Tap/focus composer to morph seamlessly into full card without losing focus; long-press model pill for `QuickModelTray`; swipe left to `Sessions`, swipe right from edge for Drawer. |
| **2. Sessions & Orchestration Feed (`Sessions`)** | Layer 1 (`Sessions` active) -> hairline-divided list directly on `#050507`. Each row: bold title + right-aligned tabular status/time, second line branch + tappable orchestration chip (`3 agents`) + model/provider emblem. Bottom glass search + filter capsule. | Tap row to push session; tap orchestration chip to push lead with `AgentsDock` open; swipe left for Rename / Delete; filter by status (`Needs you`, `Working`, `All`) or harness. |
| **3. Active Session Transcript + Agents Dock** | Layer 1 (`< Back`, title + branch or tappable child-agent `Lead Lineage Pill`, right `Agents` / `Changes` + `•••`) -> full-bleed native transcript -> composer stack (`AgentsDock` peeking deck, `ApprovalCard` / `QuestionCard` / `UsageLimitCard`, `Composer`). | Tap/swipe up `AgentsDock` to expand half-screen floating glass panel with inline Approve/Deny/Answer; tap `Lead Lineage Pill` on child chats to open `SiblingSwitcherMenu` and jump between siblings or back to lead. |
| **4. Usage & Accounts Telemetry Deck** | Modal/sheet obsidian canvas (`#07080A`): top `< Return` + `Usage` + refresh/settings -> provider pills (`Overview` + providers) -> frameless Weekly Quota hero + glowing `#18E642` bar + 3-col token stats -> inset `#121318` Account card with `--silver-plate` badge -> frameless Cost sparkline -> frameless 7-row Heatmap (`Daily | Weekly | Cumulative`). | Swipe horizontally across providers with 1:1 finger tracking; tap Account card to switch active provider account (with new-session guard when inside an existing chat); scrub sparkline/heatmap cells for exact day tooltip; toggle Platinum vs. Cobalt ramp in Settings. |
| **5. Git Changes & Unified Diff (`Changes`)** | Layer 1 (`Changes` active with tabular file badge) -> collapsible inset `Staged Changes` and `Changes` groups -> file rows with circular check, file icon, name/path, tabular `+N -M`, mono status letter -> bottom contextual glass CTA pill. | Tap checkbox to optimistically stage/unstage; tap header `+`/`-` for Stage/Unstage All; tap file row to open full-bleed monospace Unified Diff; tap bottom CTA to open `CommitSheet` (AI commit message + push/PR). |
| **6. Workspace Drawer & Model / Settings Sheets** | Native sheets (`#090A0D` drawer, `#121318` modal sheets) with specular rims, crisp `1px` hairlines, zero nested cards. `ModelPicker` keeps pinned Active Command Deck (`EffortScrubber` + 4-mode `InlineAccessBar`) above scrollable provider model list. | Scrub `EffortScrubber` continuously across stops with haptic detents; tap `Full` access with warning haptic; switch paired desktop/machine hosts live from Drawer top pill. |

### 4.2 Edge & Operational State Matrix

| State | Visual & Spatial Treatment | Interactive Recovery |
| --- | --- | --- |
| **Offline / Reconnecting Host** | Top bar below-line shows `ReconnectingStatus` with pulsing amber dot; Layer 4 pill shifts to `Reconnecting to <host>...` (amber outline); composer keeps draft editable while disabling Send/Stop with pulsing dot; `WorkspaceMenu` hides worktree controls. | Automatic reconnect via `ConnectionProvider`; tapping offline pill opens Host Selector / Settings diagnostics. |
| **Empty State (No Sessions / Clean Git / No Monos)** | Zero decorative illustrations. Centered quiet obsidian typography (`No sessions yet`, `Working tree clean`, `No matching chats`) with single contextual prompt suggestion or action link. | On `New`: composer is immediately ready. On `Changes`: collapsed `Changes 0` header + `Publish Branch` / `Create PR` pill if ahead of remote. |
| **Blocked Approval / Question (`Needs You`)** | Amber `#F5A524` is exclusively promoted: Layer 4 pill escalates to amber triage; `SessionCard` shows amber dot + `Needs approval` / `Needs answer`; inside lead session, `ApprovalCard` / `QuestionCard` mounts above composer while `AgentsDock` collapses into a `36pt` `CoexistenceStrip`. | 1-tap `Approve` / `Always Allow` / `Deny` or inline option tap directly inside `AgentsDock` or blocking card without navigating away. |
| **Multi-Agent Orchestration (Lead Session)** | Header replaces `Changes` button with sticky Orchestrator mark + live badge (amber if any child blocked, platinum/cobalt if working); `Changes` moves to top of `•••` menu with diff summary subtitle; folded `AgentsDock` shows top-priority agent with up to 2 peeking glass cards. | Swipe up or tap deck to open half-screen `AgentsPanelModal` grouped by `Needs You`, `Working`, `Done`, `Past`; stop individual agent or `Stop Lead & All Agents`. |
| **Child-Agent Lineage** | Header replaces muted branch subtitle with tappable `Lead Lineage Pill` (`<share> Lead title ▾`) showing an amber dot whenever any *other* sibling is blocked. First transcript item shows compact `DelegatedBriefCard` linking back to lead. | Tap lineage pill to open `SiblingSwitcherMenu` (`router.replace` between siblings, `router.navigate` back to lead); `•••` menu surfaces `Back to Lead`, `Stop Agent`, and destructive `Close Agent`. |
| **Quota Stale / Exhausted / Unsupported Host** | Stale usage displays muted `Last known · 18:05` timestamp without hiding bars. Exhausted (`100%` used) flips quota bar and Layer 4 ring to `#FF5454` crimson and displays `UsageLimitCard` above composer with account-switch shortcut. Older hosts gracefully hide sparkline/heatmap sections while preserving existing 5h/weekly meters. | Pull-to-refresh or tap circular refresh button; tap alternative account in Inset Account Module to switch immediately. |

---

## 5. Phase 2 React Native Implementation Map

Every redesigned capability maps directly to existing files in `mobile/src/` and existing **Expo SDK 57** dependencies in `mobile/package.json`. **Zero new native dependencies are required.**

### 5.1 File-by-File Mapping Table

| Redesigned Element | Target File(s) in `mobile/src/` | Concrete Changes in Phase 2 | Expo SDK 57 / Existing Packages Used |
| --- | --- | --- | --- |
| **Obsidian Color & Surface Tokens** | `src/ui/theme.ts` | Upgrade `dark` palette to `#050507` canvas, `#090A0D` drawer, `#121318` inset/sheet, `#181A20` surface, `#22252E` raised, `#F4F5F7` primary ink; add semantic tokens `signalGreen` (`#18E642`), `signalGreenGlow`, `rimTop`, `rimStroke`, `silverPlate` gradient stops, and `heatmap: { platinum, cobalt }`. Keep `THEMES` + `AccentOverride` intact; default `mono` accent shifts to neutral platinum (`#F4F5F7`) with `#18E642` reserved for health/quota. | `expo-sqlite/kv-store`, React Native `StyleSheet` |
| **Liquid Glass Chrome & Specular Rims** | `src/ui/LiquidView.tsx` | Update `SPRING` to critically damped press feedback (`dampingRatio: 1.0`, `duration: 140`, `pressedScale = 0.97` default); deepen obsidian glass `tintColor` (`rgba(12,13,18,0.52)`); upgrade `BORDER_GRADIENT` to `--rim-specular` stops; respect `useReducedMotion()` and reduced transparency. | `expo-glass-effect` (`GlassView`), `expo-blur` (`BlurView`), `expo-linear-gradient`, `react-native-reanimated`, `expo-haptics` |
| **3-Segment Top Navigation (`New \| Sessions \| Changes`)** | `src/features/workspace/projectHeader.tsx`, `src/features/workspace/ProjectPages.tsx`, `src/ui/SegmentedSwitch.tsx`, `src/features/workspace/ProjectScreen.tsx` | Restore `"changes"` to `PROJECT_VIEWS` for non-Chats projects (`["chat", "sessions", "changes"]`), keep `["chat", "sessions"]` for `Chats (~)`. Add optional tabular `badgeCount` prop to `SegmentedSwitch` segments for modified file counts. Mount `ChangesView` as Page 2 inside `ProjectPages`. | `react-native-reanimated`, `react-native-gesture-handler`, `expo-haptics` |
| **Detached Floating Quota / Telemetry Pill (Layer 4)** | **New:** `src/features/models/FloatingTelemetryPill.tsx` (mounted in `src/features/sessions/SessionScreen.tsx` / `ProjectScreen.tsx`) | Build priority-aware detached pill (`Needs You` amber > `Active Run` > `Weekly XX% · Xd left` `#18E642` ring). Hide automatically when `useKeyboardState().isVisible` is true. Deep-link tap to dedicated Usage Deck modal/route (`/usage` or `models?tab=usage`). | `expo-glass-effect` (via `LiquidView`), `react-native-svg` (live progress ring), `react-native-keyboard-controller`, `react-native-reanimated`, `expo-router` |
| **Signature Usage & Accounts Telemetry Deck** | `src/features/models/UsageDeck.tsx`, `src/features/models/useAccountUsage.ts`, **New route:** `src/app/usage.tsx` (registered in `src/app/_layout.tsx`) | Refactor `UsageDeck` from framed sub-card into frameless obsidian telemetry canvas: hero `#18E642` weekly quota bar + 3-col tabular token stats, inset `#121318` Account module with `LinearGradient` `--silver-plate` badge, SVG monochrome bar sparkline, and 7-row SVG activity heatmap (Platinum default, Cobalt toggle). Keep existing `accounts.usage` meters as immediate live data and progressively render token/cost/heatmap sections when desktop/host telemetry fields are present. | `expo-linear-gradient`, `react-native-svg`, `react-native-gesture-handler`, `react-native-reanimated`, `expo-router`, `expo-haptics` |
| **Model & Command Sheet** | `src/features/models/ModelPicker.tsx`, `src/features/models/EffortScrubber.tsx` | Apply obsidian inset deck tokens (`#121318` + hairline rim) to `activeDeck`; tune `EffortScrubber` spring to `dampingRatio: 0.96`; wire `UsageHeaderPill` to either expand inline or jump to full `/usage` telemetry deck; preserve 4-mode `InlineAccessBar` and thermal Max/Ultra cues. | `react-native-gesture-handler`, `react-native-reanimated`, `expo-haptics`, `react-native-svg` |
| **Pre-Focus Composer Context & Obsidian Polish** | `src/features/sessions/Composer.tsx`, `src/features/sessions/LiveSessions.tsx` | Surface compact resting metadata cue (model + effort + amber `Full` lock badge) without adding height bloat; unify `LiveSessions` now-playing pill styling with obsidian glass + `#18E642` healthy / `#F5A524` blocked ring; switch morph easing to critically damped feel. | `expo-glass-effect` (via `LiquidView`), `react-native-keyboard-controller`, `react-native-reanimated`, `@expo/ui/swift-ui` |
| **Frameless Session Feed & Orchestration Cards** | `src/features/sessions/SessionsPage.tsx`, `src/features/sessions/SessionCard.tsx`, `src/features/sessions/AgentsDock.tsx` | Remove muddy fills on resting rows; tighten obsidian typography and `tabular-nums` alignment; enforce strict `#F5A524` amber for blocked/Needs You and `#18E642` / platinum for healthy working states across `SessionCard` and `AgentsDock`. | `react-native-gesture-handler` (`ReanimatedSwipeable`), `react-native-reanimated`, `expo-haptics` |
| **Git Changes & Unified Diff** | `src/features/changes/ChangesView.tsx`, `src/features/changes/diffTheme.ts` | Restyle `Staged Changes` / `Changes` groups to `20pt` `#121318` inset modules with hairline rim, neutral platinum count pills (replacing blue badges), `#18E642` additions, and `#FF5454` deletions. | `react-native-reanimated`, `expo-router`, `expo-glass-effect` (via `LiquidView`) |
| **Unified Drawer & Wide-Window Split Rail** | `src/features/workspace/WorkspaceDrawer.tsx`, `src/features/workspace/WorkspaceSidebar.tsx`, `src/features/workspace/WorkspaceLayout.tsx` | Align section order (`Chats (~)` -> `Monos` -> `Projects` -> `Recent` on wide) and add compact search input to `WorkspaceSidebar`; apply `#090A0D` obsidian rail background with `1px` `--hairline` separator. | `react-native-safe-area-context`, `@expo/ui/swift-ui`, `expo-router` |

### 5.2 Protocol / Backend Dependencies to Note for Phase 2

`useAccountUsage.ts` currently fetches `accounts.usage` returning `AccountUsageSnapshot` (`status`, `updatedAt`, `stale`, `meters[]`, `groups[]`). To power the full Usage Telemetry Deck without mock data in Phase 2:
- **Works immediately today:** Provider switcher, multi-account selection, weekly & 5h percentage bars, reset countdowns, stale indicators, and status tones (`ready`, `low`, `exhausted`).
- **Requires additive host/desktop payload fields (optional, graceful fallback):** `planTier` (for example `"Pro 5x"`), `creditsRemaining`, `resetCount`, `tokenStats: { day, month, total }`, `costEstimate: { dayUsd, monthUsd, dailySeries[] }`, and `activityHeatmap: number[]` (7 x N daily buckets). Older desktop/host versions simply omit these blocks cleanly.

### 5.3 Open Design Decisions to Validate in the HTML Prototype

Before Phase 2 React Native production edits begin, validate these five decisions directly inside `docs/mobile-redesign/index.html`:

1. **Heatmap Default Palette (Platinum vs. Cobalt):** Confirm whether monochrome platinum (Ref 2, maximum restraint with single `#18E642` accent) feels stronger as default than Ref 1's cobalt-blue heatmap, or whether Cobalt should be promoted to default.
2. **Detached Bottom Telemetry Pill Placement on `New` Screen:** Confirm whether Layer 4 sits *below* the resting Composer pill (pure Ref 2 silhouette) or merges into a compact top-of-composer telemetry bar when `LiveSessions` is also active, to keep thumb reach uncluttered on smaller phones (`375pt` width).
3. **`Changes` in Top Segmented Switch:** Confirm whether 3 segments (`New | Sessions | Changes`) feel crisp and readable on narrow `375pt` headers alongside the Scope Capsule and Settings button, or if `Changes` should stay a circular header badge button.
4. **Brushed-Silver Plate Tactility in Light Mode:** Validate how `--silver-plate` reads against `#FFFFFF` inset cards in Alabaster Light mode (subtle anodized aluminum vs. dark titanium inverted plate).
5. **Overview Tab in Usage Deck:** Validate whether the `Overview` pill (Ref 2 top-left) should aggregate total 30d spend and token heatmap across all providers, or act as a compact multi-provider quota summary grid.
