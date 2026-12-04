# MonoCode Mobile: "MonoCode Native x Obsidian Instrument" Design & Architecture Specification

**Status:** Phase 1 Design Spec (Refined v2, Prototype Validation Before Production Implementation)  
**Target Platform:** Expo SDK 57 / React Native 0.86.3 (iOS 26+ Liquid Glass primary, Android BlurView fallback, iPad split-view)  
**Scope:** Unified MonoCode Native + Obsidian Instrument visual language, mobile-adapted Native components, 4-layer spatial shell, screen blueprints, and Phase 2 React Native + wire protocol mapping.

---

## 1. Design Philosophy: "MonoCode Native x Obsidian Instrument"

MonoCode Mobile is the handheld extension of MonoCode Native (`crates/monocode-gpui/`), built as a remote command instrument for autonomous coding agents rather than a generic chat client. Moving from desktop to phone should feel like picking up the same instrument in a smaller chassis: neutral obsidian surfaces built from translucent content-ink layers, disciplined monochrome typography, authentic code diff and syntax colors, and zero wasted chrome.

### 1.1 Unifying MonoCode Native, Reference 2 (Frameless Restraint), and Reference 1 (Bento Modularity)

The visual system anchors mobile directly in MonoCode Native's surface grammar (`crates/monocode-gpui/src/theme.rs`, `docs/screenshot.jpg`) while preserving the Obsidian Instrument telemetry aesthetic:

- **MonoCode Native Translucent Content-Ink Model (`content(alpha)`):** Rather than stacking muddy opaque greys, interactive fills, hover/pressed plates, composer ledges, user bubbles, and hairline dividers are derived from translucent content ink (`#EBEBEB` / `#F4F5F7` at `3%`, `6%`, `10%`, `14%`, `20%` alpha) painted over deep obsidian canvases (`#07080A` to `#0C0D10`, deepening MonoCode Native's `#141414` chat plane for OLED phones).
- **Reference 2 (Frameless Obsidian Restraint) as Default Canvas:** Headlines, session feeds, transcript prose, and file lists sit directly on the obsidian canvas (`#07080A` root, `#0C0D10` drawer/rail). Hierarchy comes from typographic scale, negative space, vertical rhythm, and `content(0.06)` hairlines.
- **Reference 1 (Bento Modularity) for Selective Semantic Insets:** Bounded containers (`#121318` / `content(0.04)` over obsidian with a `content(0.08)` rim) are reserved strictly for:
  1. **Identity or hardware badges** (Compact brushed-silver `Pro 5x` / `Max 20x` tier badge inside the `UsageDeck` embedded in `ModelPicker.tsx`).
  2. **Interactive control decks & file groups** (Active Model Deck in `ModelPicker`, `Staged Changes` / `Changes` groups in `ChangesView`, inline File Diff Cards in Transcript).
  3. **Urgent interruptions or docked ledges** (`ApprovalCard`, `QuestionCard`, `UsageLimitCard`, `ChangesShelf`, `AgentsPanel`).
  4. **Floating glass chrome** (Layer 1 top capsule bar, morphing composer, Layer 4 floating multi-provider telemetry pill).

**Rule of Enclosure:** Never nest a framed card inside another framed card. Keep primary feeds and telemetry frameless; reserve elevated surfaces for interactive pills, active selections, and selective inset modules.

### 1.2 Chromatic Discipline & Authentic Code Signals

The interface stays **95% achromatic obsidian, neutral graphite, and `#EBEBEB`/`#F4F5F7` platinum ink**, paired with strictly scoped semantic signals:

| Role | Token | Dark Hex | Strict Usage Boundary |
| --- | --- | --- | --- |
| **Live Quota & Health** | `--signal-green` | `#18E642` | Healthy 5h & Weekly quota bars inside `UsageDeck`, Layer 4 live ring, orbital working arc sweep, healthy host connection dot. Never used for decorative icons or generic buttons. |
| **Needs You & Caution** | `--signal-amber` | `#F5A524` | Blocked approvals/questions (`Needs you`), low quota (`<=20%` remaining), context ring `>=75%`, Full Access lock state, `Max` reasoning effort, Plan mode pill. |
| **Exhausted & Destructive** | `--signal-crimson` | `#FF5454` | Exhausted quota (`0%` / `<=10%`), context ring `>=90%`, destructive actions (Delete, Close Agent, Undo All, Stop All), session errors. |
| **Authentic Diff Additions** | `--diff-add-fg` / `--diff-add-bg` | `#00D492` / `#10B981` | MonoCode Native `DIFF_ADD` (`right_panel.rs` / `theme.rs`): tabular `+N` counts, 5-square diffstat add cells, `15%` diff row wash, `25%` gutter wash. Keeps code diffs distinct from `#18E642` live quota glow. |
| **Authentic Diff Deletions** | `--diff-del-fg` / `--diff-del-bg` | `#FF6467` / `#F43F5E` | MonoCode Native `DIFF_DEL`: tabular `-N` counts, 5-square diffstat del cells, `15%` diff row wash, `25%` gutter wash. |
| **Neutral Interactive Focus** | `--ink-primary` | `#F4F5F7` | Active segmented tabs, selected provider pills, primary send/commit CTAs. Replaces legacy blue `#4c9ef5` so live signals stay unmistakable. |

*Theme Compatibility:* Existing `THEMES` (`mono`, `ocean`, `grove`, `ember`, `iris`, `rose`) and per-Mono `AccentOverride` stay intact, with **Obsidian (`mono`)** as the default.

---

## 2. Design Tokens (Exact Spec)

### 2.1 Surface Hierarchy & Translucent Content-Ink Ramp

#### Obsidian Surfaces & Ink (`Dark` Primary + `Alabaster Light` Counterpart)

| Token | Semantic Role | Obsidian Dark (Hex / OKLCH) | Alabaster Light (Hex / OKLCH) |
| --- | --- | --- | --- |
| `--bg-canvas` | Root OLED canvas & frameless pages | `#07080A` / `oklch(0.132 0.005 264)` | `#F6F7F9` / `oklch(0.974 0.003 264)` |
| `--bg-obsidian` | Drawer, iPad rail, secondary backdrop | `#0C0D10` / `oklch(0.160 0.006 264)` | `#EFF1F5` / `oklch(0.955 0.005 264)` |
| `--bg-inset` | Selective inset module (Account card, modal sheet base) | `#121318` / `oklch(0.188 0.008 264)` | `#FFFFFF` / `oklch(1.000 0 0)` |
| `--bg-native-plane` | MonoCode Native parity backdrop (code/diff panes) | `#141414` / `oklch(0.191 0.000 0)` | `#FAFAFB` / `oklch(0.985 0.002 264)` |
| `--ink-primary` | Primary copy, hero KPIs, active icons (`TEXT` heritage) | `#EBEBEB` (body) / `#F4F5F7` (KPIs) | `#0E1015` / `oklch(0.172 0.010 264)` |
| `--ink-secondary` | Subtitles, metadata, inactive tab labels | `#A1A6B2` / `oklch(0.725 0.012 264)` | `#4B515E` / `oklch(0.435 0.017 264)` |
| `--ink-muted` | Timestamps, section labels, placeholders (`MUTED`) | `#737782` / `oklch(0.568 0.014 264)` | `#767D8C` / `oklch(0.588 0.016 264)` |
| `--ink-inverse` | Ink on high-contrast platinum pills | `#07080A` / `oklch(0.132 0.005 264)` | `#FAFAFC` / `oklch(0.985 0.002 264)` |

#### MonoCode Native Translucent Content-Ink Ramp (`theme.rs` `content(alpha)`)

Every resting chrome fill, ledge card, chip, and border derives from `content` ink alpha over `--bg-canvas` / `--bg-obsidian` (`rgba(235, 235, 235, a)` dark, `rgba(14, 16, 21, a)` light):

| Token | Alpha | Dark Value | Light Value | Exact Mobile Application |
| --- | --- | --- | --- | --- |
| `--ink-fill-03` | `0.03` | `rgba(235,235,235,0.03)` | `#FFFFFF` solid | Composer resting box (`composer_fill`), docked `ComposerLedge` card (`composer_shelf::frame`), inline File Diff Card body |
| `--ink-fill-04` | `0.04` | `rgba(235,235,235,0.04)` | `rgba(14,16,21,0.04)` | Inactive segmented tabs, draft user message bubble (`draft_bubble_fill`), resting filter chips |
| `--ink-fill-06` | `0.06` | `rgba(235,235,235,0.06)` | `rgba(14,16,21,0.06)` | Row hairlines (`--hairline`), hovered/toggled `ChangesPill`, `SubagentDock` chips, inline resting Composer model pill |
| `--ink-fill-10` | `0.10` | `rgba(235,235,235,0.10)` | `rgba(14,16,21,0.10)` | User message bubble (`user_bubble_fill`), active tab plate, resting composer & pill border (`composer_border(false)`), pressed row feedback |
| `--ink-fill-14` | `0.14` | Mixed opaque over base | Mixed opaque over base | Tool phase vertical tree rails (`rail_color`), avoiding double-bright alpha overlap at spine joints |
| `--ink-fill-20` | `0.20` | `rgba(235,235,235,0.20)` | `rgba(14,16,21,0.20)` | Focused composer border (`composer_border(true)`), active input focus rings |

#### Semantic Signals, Diff Tokens & Dark+ Syntax Palette (`theme.rs` + `editor-palettes.json`)

| Category | Token | Obsidian Dark | Alabaster Light | Application |
| --- | --- | --- | --- | --- |
| **Live Telemetry** | `--signal-green` / glow | `#18E642` / `rgba(24,230,66,0.28)` | `#08A82F` / `rgba(8,168,47,0.18)` | Healthy 5h & Weekly quota bars in `UsageDeck`, Layer 4 live ring, orbital working arc sweep, connected host dot |
| **Caution / Blocked** | `--signal-amber` | `#F5A524` (`#FBBF24` git `M`) | `#C27600` (`#B45309` git `M`) | Needs You, approval/question, low quota (`<=20%`), orbital caution arc sweep, `>=75%` context ring, Max effort, modified `M` |
| **Danger / Exhausted** | `--signal-crimson` | `#FF5454` | `#D92638` | Exhausted quota (`<=10%`), `>=90%` context ring, destructive buttons, failed agents |
| **Ultra / Orchestrator** | `--thermal-ultra` / `--orch-tint` | `#B78BFA` / `#F6CFFF` (`#3B9EFF` cobalt) | `#7C3AED` / `#9333EA` (`#1A6FD4` cobalt) | Ultra effort tick (`#B78BFA`), active Orchestrator mode badge & `AgentsPanelModal` mark (`rgba(246,207,255,0.92)` fg / `0.11` fill / `0.28` border matching `input/command.rs:63`), untracked `U` (`#38BDF8`) |
| **Diff Additions** | `--diff-add-fg` / row / gutter | `#00D492` / `rgba(16,185,129,0.15)` / `0.25` | `#047857` / `rgba(16,185,129,0.15)` / `0.25` | `+N` counters, 5-square diffstat add cells, unified diff `+` rows |
| **Diff Deletions** | `--diff-del-fg` / row / gutter | `#FF6467` / `rgba(244,63,94,0.15)` / `0.25` | `#BE123C` / `rgba(244,63,94,0.15)` / `0.25` | `-N` counters, 5-square diffstat del cells, unified diff `-` rows |
| **Dark+ Syntax** | `keyword` / `callable` / `string` / `type` / `number` / `comment` / `property` | `#569CD6` / `#DCDCAA` / `#CE9178` / `#4EC9B0` / `#B5CEA8` / `#6A9955` / `#9CDCFE` | `#0000FF` / `#795E26` / `#A31515` / `#267F99` / `#098658` / `#008000` / `#001080` | Inline File Diff Cards, Unified Diff Viewer, fenced Markdown code blocks |

#### Specular Rims & Metallic Tier Plate

| Token | Value (Dark) | Value (Light) | Application |
| --- | --- | --- | --- |
| `--rim-specular` | `linear-gradient(135deg, rgba(255,255,255,0.16) 0%, rgba(255,255,255,0.03) 45%, rgba(255,255,255,0.02) 70%, rgba(255,255,255,0.10) 100%)` | `linear-gradient(135deg, rgba(255,255,255,0.9) 0%, rgba(14,16,21,0.06) 50%, rgba(14,16,21,0.12) 100%)` | Glass capsules & Android `LiquidView` specular border |
| `--silver-plate` | `linear-gradient(135deg, #F7F8FA 0%, #D9DDE3 32%, #B8BFC9 58%, #E5E8EE 84%, #C4CBD5 100%)` | Same plate with `1px solid rgba(14,16,21,0.12)` | Compact brushed-silver metallic tier badge (`Pro 5x` / `Max 20x`) inside `UsageDeck` in `ModelPicker.tsx` (engraved emblem at `#181A20` 34% opacity) |

### 2.2 Typography Scale & Tabular Numerals

- **Primary UI Font:** System SF Pro (`-apple-system` / `System` on iOS, `Inter` / `Roboto` fallback on Android).
- **Technical / Code Font:** SF Mono (`Menlo` on iOS, `monospace` on Android).
- **Strict Tabular Numeral Rule:** Every percentage, token figure, `tok/s` speed readout, elapsed agent clock, cache TTL countdown, per-turn cost, and `+add -del` counter MUST apply `fontVariant: ["tabular-nums"]` (`font-variant-numeric: tabular-nums`) so live ticks never jitter horizontally.

| Token | Size / Line | Weight | Tracking | Font | Usage |
| --- | --- | --- | --- | --- | --- |
| `display.kpi` | `32pt / 36pt` | `700` | `-0.8px` | UI Sans (tabular) | Primary quota readout (`97%`) inside `UsageDeck` |
| `title.metric` | `22pt / 26pt` | `700` | `-0.5px` | UI Sans (tabular) | Provider tier (`Pro 5x` / `Max 20x`), quota percentages, turn metrics |
| `title.screen` | `17pt / 22pt` | `700` | `-0.35px` | UI Sans | Session title, drawer active row, modal header |
| `body.primary` | `15pt / 21pt` | `500` | `-0.15px` | UI Sans | Session card title, transcript prose, file name |
| `body.secondary` | `13pt / 18pt` | `500` | `0px` | UI Sans | Branch name, model name, `Worked for 2m 39s`, ledge pill copy |
| `label.micro` | `11.5pt / 15pt` | `600` | `+0.3px` | UI Sans | Section age groups (`ACTIVE`, `TODAY`, `YESTERDAY`), `5H` / `WEEKLY` quota labels, effort stops |
| `code.diff` | `12.5pt / 18pt` | `500` | `0px` | Mono (tabular) | Inline file diff lines, unified diffs, git status (`M`/`A`/`D`/`U`), `tok/s` & diffstat numbers |

### 2.3 Radii, Elevation & Glass Material Hierarchy

All curved corners use continuous squircles (`borderCurve: "continuous"` on iOS).

| Surface Level | Radius | Fill / Material | Border | Where Used |
| --- | --- | --- | --- | --- |
| **L0 Canvas** | `0` | Solid `--bg-canvas` (`#07080A`) | None | Root screens, frameless session feeds, `AsciiField` home backdrop |
| **L1 Native Ledge / Inset** | `14pt` (top ledge) / `20pt` (inset modules) | `--ink-fill-03` (`content(0.03)`) or `--bg-inset` (`#121318`) | `hairlineWidth` `--ink-fill-10` | Composer ledge cards (`ChangesShelf`, `SubagentDock`), inline File Diff Cards, embedded `UsageDeck`, Active Model Deck, Staged/Changes groups |
| **L2 Interactive Control** | `12pt` (tracks/rows) / `8pt` (chips) | `--ink-fill-06` / `--ink-fill-10` | `hairlineWidth` `--ink-fill-10` | Subagent chips, inline Composer model pill, `EffortScrubber` track, access bar, search input |
| **L3 Floating Glass Chrome** | `999pt` (pills, circles) / `24pt` (expanded composer) / `28pt` (floating sheets) / `30pt` (all-4-corners `AgentsPanelModal`) | **iOS 26+:** `GlassView` (`expo-glass-effect`, `glassEffectStyle="regular"`, `tintColor` `rgba(12,13,18,0.52)`)<br>**Android / older iOS:** `LinearGradient` (`--rim-specular`, `1px` padding) wrapping `BlurView` (`intensity={34}`, `blurMethod="dimezisBlurViewSdk31Plus"`, tint `rgba(18,19,24,0.74)`) | Native glass specular rim (iOS) / gradient hairline (Android) | Layer 1 icon-only circular buttons & segmented switch, morphing composer, floating `AgentsPanelModal`, Layer 4 floating multi-provider telemetry pill |

### 2.4 Motion & Fluid Physics Laws

1. **Critically Damped Springs:** Sheet opens, ledge reveals (`composer_shelf::reveal` style upward clip without content scaling), composer morphs, and segmented thumbs use critically damped springs (`dampingRatio: 1.0`, `240-280ms`). Replace `LiquidView.tsx`'s inflating press (`pressedScale = 1.05`) with a tactile press-in depression (`pressedScale = 0.97`, `dampingRatio: 1.0`, `140ms`).
2. **Velocity Handoff & Interruptibility:** Swipes (Usage providers, Layer 4 `UsageStrip` cycling, Project Pages, Drawer) and vertical sheet drags project release velocity (`projectVelocity(v, 0.994..0.998)`) into `withSpring`. Grabbing any mid-flight sheet or ledge cancels the spring on the UI thread with zero snap-back.
3. **Causal Haptics (`expo-haptics`):** `selectionAsync()` on segmented switches, effort detents, and `UsageStrip` provider swipes; `impactAsync(Light)` on ledge pill toggles (`ChangesShelf`, `ContextMeter`); `impactAsync(Medium)` on Stop turn, Keep All, and staging; `notificationAsync(Warning)` on `Full` access, `Undo All`, and blocked-agent triage; `notificationAsync(Success)` on commit and settled handoff.
4. **Authentic MonoCode Working Animations:** All live working indicators run on synchronized clocks and respect `useReducedMotion()` / `prefers-reduced-motion`:
   - `Shimmer.tsx` / `.shimmer-text`: `2.8s` dual-layer monochrome light-band sweep over solid `54%` base ink so `Working...` and active status labels remain continuously visible (never disappearing between sweeps).
   - `useFrameToggle.ts`: `300ms` 2-frame `rest <-> talk` sprite toggle on working `PixelMascot` Monos and busy `ProjectMascot` Projects, plus the `BULB` pixel lightbulb indicator for `needs-you`.
   - `TerminalSpinner.tsx`: `80ms` synchronized 10-frame braille spinner.
   - **Orbital Specular Arc Sweep (Non-Blinking Artwork Rings):** Calm steady hairline base ring (`22%` emerald / `26%` amber) traced by a smooth rotating orbital light arc (`2.8s` emerald `#18E642` working sweep, `3.2s` amber `#F5A524` caution sweep; static ring under `useReducedMotion()` / `prefers-reduced-motion`).
   - **Non-Dismissing In-Place `EffortScrubber`:** Tapping or scrubbing stops inside `ModelPicker` or `QuickModelTray` updates the track, spring-gliding thumb, and readout strictly in-place (with backdrop `pointerdown` guards so modal sheets never dismiss on release).
   - **Whole-Row Thermal Propagation (`Max` Amber / `Ultra` Violet):** Engaging `Max` (`#F5A524`) or `Ultra` (`#B78BFA`) fires a `620ms` outward ignition ripple with `35ms`-staggered stop micro-pulses, transitioning into a continuous whole-row ambient light wave (`3.2s` amber / `2.8s` violet-platinum), drifting thumb micro-dot lattice, and `280ms` cool-down back to neutral (paused to static rim and floor under `prefers-reduced-motion`).
5. **Accessibility Degradation:** `useReducedMotion()` / `prefers-reduced-motion` freezes `AsciiField` on one frame, pauses sprite toggles/shimmer/orbital arc sweeps onto static states, turns spring morphs into `120ms` cross-fades, and replaces animated rings/clocks with static tabular states. Reduced transparency falls back to opaque `#121318` with `1px` `content(0.12)` rim (`>=10:1` text contrast).

---

## 3. MonoCode Native Components Adapted for Mobile

Adapting MonoCode Native (`crates/monocode-gpui/`) for mobile is not shrinking a desktop layout. Every component obeys three strict mobile ergonomics constraints:

- **One Open Ledge at a Time:** Only one expandable overlay above the composer (`ChangesShelf`, `AgentsPanel`, `ContextMeter` popover, `Slash Commands`, `QuickModelTray`, or `ApprovalCard` / `QuestionCard`) may be open at once. Opening a peer cleanly folds the previous one (`240ms`, `dampingRatio: 1.0`). Blocking `ApprovalCard`/`QuestionCard` always preempts non-blocking ledges and collapses `SubagentDock` into a `36pt` coexistence strip.
- **Thumb-Reach Anchoring & Zero Hover:** All live session instruments dock directly above the composer in the lower third of the viewport. Every desktop hover popover (`ContextMeter` + `CacheHit`, `SubagentDock` peek) becomes a clean tap-toggle popover or sheet with minimum `32pt` visual height and `44pt` touch hit-slop.
- **Zero Desktop Clutter:** Omit desktop multi-pane tabs, sidebar toggle buttons, keyboard shortcut hints, and raw multi-segment filesystem paths that wrap awkwardly on `375pt` widths.

### 3.1 `AsciiField` Animated Top-Fading Backdrop (`mobile/src/features/background/AsciiField.tsx`)

- **Role:** Signature ambient MonoCode backdrop on the empty Workspace Command Home (`New`) when no custom photo or Mono mascot is active.
- **Visual Spec:** Smoothly animated interfering-wave + top-center radial ripple ASCII character field using the full ramp (`" .·:-=+*#%@"`) covering the top `55%` (`REACH = 0.55`) with a soft bottom fade mask (`100% -> 88% -> 34% -> 0%`) into pure `#07080A` obsidian so the carved MonoCode mark, `What should we work on?` headline, `NowWorking` pill, and composer stay effortlessly legible.
- **Obsidian Atmospheric Sweep & Motion:** Renders at pronounced visibility (`opacity: 0.44` in prototype, throttled to a single managed ~15fps loop / native 10fps clock) using an Obsidian-calibrated cool atmospheric sweep (`#8EB8F8`, `#B794F6`, `#D2A8E8`, `#C8D6E8`, `#74E2B8`) so diagonal and radial interference crests visibly glide and breathe across the upper backdrop. Automatically cancels when navigating away from Home, and freezes to a single crisp static frame (`t = 1.8`) under `useReducedMotion()` / `prefers-reduced-motion: reduce`.

### 3.2 Composer Ledge System (`crates/monocode-gpui/src/conversation/composer_shelf.rs`)

Directly above the Active Session `Composer`, a single calm `34pt` horizontal **Ledge Trigger Row** (`content(0.03)` background, `content(0.08)` top hairline, `rounded-t: 14pt`) hosts 3 balanced triggers only when relevant data is present (hidden entirely on empty new sessions). Expandable ledge cards grow upward from the composer's top edge without scaling inner content.

```
╭────────────────────────────────────────────────────────╮
│ [ +184 -42 ▪▪▪▪▪ ⌄ ]   [ ● api-refactor ⚠ +2 ]  [ ◔ 29% ] │  <- Single 34pt Ledge Row (3 balanced items)
├────────────────────────────────────────────────────────┤
│  [mark] ~/monocode  ⎇ feat/mobile-obsidian...      [⌄] │  <- Composer Context Strip (no duplicate meter)
│  Ask, build...                                         │
│  [+] [/] [Opus 5.5 ▾] [◔ High] [🔒 Auto-edit] [☍ Orch] [↑] │
╰────────────────────────────────────────────────────────╯
```

#### A. `ChangesShelf` Pill & Review Ledge (`changes_shelf.rs`)
- **Trigger Pill:** Compact `30pt` pill (`content(0.06)` when open, `content(0.10)` rim) displaying tabular `+184` (`#00D492`), `-42` (`#FF6467`), MonoCode's signature **5-square GitHub diffstat bar** (`6pt` squares, `1.5pt` gap, `1.5pt` radius: proportional add/del split keeping at least 1 square for any non-zero side, empty slots in `content(0.12)`), and chevron. Shown only when the turn has uncommitted changes and is not mid-stream.
- **Expanded Ledge Card:** Grows upward directly above the composer matching `docs/screenshot.jpg`: header row `> N Files | Undo All | Keep All | Review` over a compact scrollable list (capped at `38%` viewport height) of modified files with file-type icon, relative filename, and `+a -d`. Tapping a file opens the Unified Diff screen; `Keep All` commits the review state with Medium haptic; `Undo All` triggers Warning haptic + inline confirmation.

#### B. `SubagentDock` Chips & Floating `AgentsPanelModal` (`subagent_dock.rs`, `AgentsDock.tsx`)
- **Trigger Chips & Exact Orchestrator Icon:** Up to **2 visible chips** on compact phones (`<400pt`) or **3 chips** on wider phones/iPad plus a `+N` overflow chip. Each `28pt` chip (`content(0.06)` fill, `8pt` radius) shows agent status dot, truncated short name, and live state mark: 1Hz tabular elapsed clock (`1m 14s`) while running, amber `#F5A524` warning if blocked (`Needs you`), subtle `content(0.45)` checkmark on `Done`, or crimson `#FF5454` alert on `Failed`. App-wide, every Orchestrator / Agents / Subagents button, badge, pill, popover row, and panel emblem uses MonoCode Native's exact Hugeicons `share.svg` (3 hollow circles in an equilateral triangle joined by curved circular arcs, keeping Git `branch` strictly for Git branches), with active Orchestrator mode chips and the `AgentsPanelModal` emblem tinted in authentic dark-mode fuchsia-lavender `#F6CFFF` (`rgba(246, 207, 255, 0.92)` foreground, `0.11` fill, `0.28` border).
- **Linger & Floating `AgentsPanelModal`:** Finished chips linger `2s` after a turn settles so completion checkmarks register before folding away cleanly. Opening Agents (from any chip, `+N`, or Home) launches MonoCode's floating all-4-corners `30pt`-radius `AgentsPanelModal` hovering `10pt` above the Composer (`12pt` side margins, open-glass hairline-divided rows with zero nested cards, circular `⌄` collapse control, inline Approve / Deny / Answer triage, and a quiet bottom `Autonomous on host` driver footer, matching `AgentsDock.tsx`).

#### C. `ContextMeter` + `CacheHit` Popover (`context_meter.rs`, `cache_hit.rs`)
- **Single Trigger Location:** Lives exclusively on the right end of the Transcript Composer Ledge (never duplicated inside the expanded Composer context strip). Displays a `14pt` clockwise progress ring (`2pt` stroke, `25%` background track starting at 12 o'clock) + tabular fill percentage (`29%`). Stroke stays calm neutral (`content(0.45)`) under `75%`, shifts to `#F5A524` amber at `>=75%`, and `#FF5454` crimson at `>=90%`.
- **Tap Popover:** Replaces desktop hover with a compact obsidian popover anchored directly above the ring (`#121318`, `1px` `content(0.10)` rim, tap outside or re-tap to dismiss):
  - Line 1 (primary tabular): `292k / 1M · 29% context`
  - Line 2 (cache headline, when reported): `94% cache hit`
  - Line 3 (muted secondary): `Latest turn · 68% this session`
  - Line 4 (Claude idle turns only, live countdown): `Cache expires in 4m 12s` (or `Cache expires in under a minute` / `Cache expired`).

### 3.3 MonoCode Native `Transcript` Grammar (`live_speed.rs`, `docs/screenshot.jpg`)

- **Quiet Tool Fold:** Single muted disclosure line `⌄ +N previous tool calls` (`13pt`, `content(0.50)`). Expanding reveals structured research / edit / run phases connected by opaque `content(0.14)` vertical tree rails (`rail_color`).
- **Turn Completion & `LiveSpeed` Footer:** Mirrors MonoCode Native's understated turn footer: `✓ Worked for 2m 39s` paired with a tabular `LiveSpeed` badge (`84.2 tok/s`, smoothed at `200-250ms` cadence):
  - `Writing`: live streaming rate in `content(0.75)` with subtle pulsing cursor dot.
  - `Paused` (tool execution, approval, or wait): turn average dimmed to `content(0.45)`.
  - `Finished`: settled turn average beside `✓ Worked for ...`. Tapping the footer row opens `TurnMetricsSheet` (rates, cache hit, cost estimate, full token breakdown).
- **Inline File Diff Cards:** Directly adapted from `docs/screenshot.jpg` (`TS src/surfaces/gridArcade.ts +100 -217`): compact `content(0.03)` card with `content(0.08)` border (`12pt` radius), language badge, monospace relative path, right-aligned tabular `+100 -217` (`#00D492` / `#FF6467`), and a 4 to 6 line unified diff preview using authentic `#10B981`/`#F43F5E` 15% row tints and Dark+ syntax tokens. Tapping pushes the full Unified Diff view.
- **Authentic Composer Controls & Inline Resting Model Pill:** In its resting capsule state on Home and idle sessions, the compact inline Model Selector pill (`[✺ Opus 5.5]`, `30pt` height) lives **inside the resting Composer capsule immediately to the left of the Mic/Send button** (replacing any floating bar above the composer). Tapping the pill opens the Model Command Deck directly; long-pressing opens `QuickModelTray` (`mobile/src/features/models/QuickModelTray.tsx`) anchored above the composer. When expanded, the composer reveals MonoCode's recognizable command bar: top context row `[mark] ~/monocode ⎇ branch` on the left (with generous `flex: 1` room and ONLY the collapse chevron on the right, avoiding any duplicate context meter), placeholder `Ask, build...`, and clean single-row thumb controls `[+] [/] [Model] [◔ Effort] [🔒 Access] [share Orchestrator/Mode]` on the left with `[Mic/Send]` on the right (`Fast` mode toggle lives exclusively inside the Model Command Deck).

### 3.4 MonoCode Native `SessionCard` & Age Groups (`shell/sidebar_list.rs`, `docs/screenshot.jpg`)

Replaces loose multi-badge rows with MonoCode's crisp 3-line scannable session card directly on `#07080A`, separated by `1px` `content(0.06)` hairlines:

- **Line 1 (Harness + Status/Age):** Provider emblem (`14pt`) + model name (`Claude Opus 5`, `Cursor Grok 4.6`) in `12.5pt` `content(0.55)` on left; right-aligned tabular age (`3m`, `22m`, `7h 59m`), synchronized `80ms` `TerminalSpinner` braille spinner / `2.8s` dual-layer `.shimmer-text` `Working...` label, or `#F5A524` `Needs approval` pill.
- **Line 2 (Headline):** Bold `15pt` single-line truncated session title (`#F4F5F7`).
- **Line 3 (Branch + Diffstat + Orchestration):** Monospace `⎇ monocode/main` on left; right-aligned tabular `+478 -2` (`#00D492` / `#FF6467`), tappable orchestration chip (`3 agents`) when lead, and project/worktree glyph.
- **Age Group Headers (`sidebar_list.rs`):** Sticky uppercase micro-labels (`11.5pt`, `content(0.45)`): **`Active`** (running or Needs You pinned first on mobile), **`Today`**, **`Yesterday`**, **`Last 7 days`**, **`Older`**.

### 3.5 Multi-Provider `UsageStrip` Bridge (`usage_footer/strip.rs`)

Translates MonoCode Native's multi-provider footer usage strip into Mobile's **Layer 4 Detached Floating Telemetry Pill**:

- **Multi-Provider Cycling:** Instead of locking Layer 4 to a single provider, horizontal swipe (with 1:1 finger tracking + `selectionAsync()` haptic detent) or subtle pagination dots cycle cleanly across all enabled usage-reporting providers (`Codex 97% · 6d left` -> `Claude 72% · 4h left` -> `Antigravity 16% · 12h left`).
- **Active-Session Follow:** Matches `usage_follows_tab` in `strip.rs` by defaulting the visible slot to the active workspace/session's provider.
- **1-Tap Portal:** Tapping the pill opens `ModelPicker.tsx` with the compact, slidable multi-provider **`UsageDeck`** pre-expanded and focused on the currently visible provider (zero standalone usage route).

---

## 4. High-Level Mobile UI/UX Architecture

### 4.1 Diagnosis of Current Mobile Friction Points

Auditing `mobile/src/` highlights six friction points solved by this unified spec:

1. **Quota & Multi-Provider Telemetry Is Buried (`ModelPicker.tsx`, `UsageDeck.tsx`):** Checking usage from Home requires opening the model picker and manually expanding `UsageDeck`, with no glanceable floating multi-provider strip or 1-tap jump into the pre-expanded deck.
2. **Changes Is Hidden From Primary Navigation (`projectHeader.tsx`):** `PROJECT_VIEWS` only exposes `["chat", "sessions"]`, burying `ChangesView` inside menus instead of giving modified files top-level swipe access and an in-transcript `ChangesShelf`.
3. **Flat Charcoal + Scattered Blue (`theme.ts`):** `#131313` background and `#4c9ef5` accents flatten OLED depth and dilute amber/crimson urgency when agents block.
4. **Missing MonoCode Native Live Instruments (`Composer.tsx`, `TranscriptTurn.tsx`):** Mobile hides context window fill (`ContextMeter`), prompt cache TTL (`CacheHit`), live streaming `tok/s` (`LiveSpeed`), and per-turn `ChangesShelf` review that MonoCode Native users rely on daily.
5. **Bottom Stack Competition (`ProjectScreen.tsx`, `LiveSessions.tsx`, `AgentsDock.tsx`):** Resting overlays stack inconsistently without an explicit "one open ledge at a time" rule or unified Layer 4 priority slot.
6. **Phone Drawer vs. iPad Sidebar Drift (`WorkspaceDrawer.tsx` vs. `WorkspaceSidebar.tsx`):** Phone and iPad diverge on section order and search availability.

### 4.2 Redesigned 4-Layer Spatial Shell

```
┌──────────────────────────────────────────────────────────┐
│ LAYER 1: Persistent Icon-Only Liquid Glass Top Chrome    │
│ [ ◫• ]           [ ✎ | ≡•1 | ±•4 ]                 [ ⚙ ] │
├──────────────────────────────────────────────────────────┤
│ LAYER 2: Frameless Obsidian Canvas (Swipeable Pages)     │
│                                                          │
│  • Page 0: Command Home (Animated AsciiField + Composer) │
│  • Page 1: Age-Grouped Sessions & Orchestration Feed     │
│  • Page 2: Git Changes & Unified Diff                    │
│  • Pushed Stack: Transcript + Composer Ledge System      │
│    (ChangesShelf | SubagentDock | ContextMeter)          │
├──────────────────────────────────────────────────────────┤
│ LAYER 4: Floating Multi-Provider UsageStrip / Triage     │
│         ╭──────────────────────────────────────╮         │
│         │ ((●))  Codex 97%  ·  6d left   •◦◦ ↗ │         │
│         ╰──────────────────────────────────────╯         │
└──────────────────────────────────────────────────────────┘
  LAYER 3: Native Sheets & Drawers (Overlay)
  • Left Swipe / Drawer Circle -> Workspace Drawer + Host Selector
  • Inline Composer Model Pill -> Model Command Deck + Embedded UsageDeck (tap) / QuickModelTray (long-press)
  • Layer 4 UsageStrip Pill    -> Model Command Deck with UsageDeck pre-expanded
  • Utility Cog                -> Settings & Host Diagnostics
```

#### Layer 1: Persistent Icon-Only Liquid Glass Top Chrome
- **Left Slot (Circular Drawer Button on iPhone / Compact Project Chip on iPad):** On iPhone, a sleek `38pt` circular Liquid Glass icon-only button matching the `38pt` Settings button on the right for clean symmetry, using MonoCode Native's `panel-left.svg` rounded-squircle sidebar icon (left vertical bar at `x=8.5`) with a crisp `7px` status corner dot (`2px` `#07080A` knockout border: amber on pending approval, crimson if offline, subtle emerald when healthy). On iPad (where the sidebar is pinned), renders a minimal compact project status chip. On pushed sessions, becomes `< Back` + title/lineage pill.
- **Center Slot (Icon-Only Obsidian Liquid Glass Segmented Switch):** Floating icon-only 3-segment pill using exact MonoCode Native Hugeicons SVGs (`pencil-edit-02.svg` for New, `list-bullet.svg` + compact amber badge for Sessions, `file-diff.svg` + compact badge for Changes; 2 segments in `Chats (~)`), with crisp `rgba(255,255,255,0.12)` active capsule highlight and `aria-label` / accessibility labels on every button.
- **Right Slot (Circular Utility Actions):** Matching `38pt` obsidian Liquid Glass Settings circle on workspace pages, or contextual `Agents` (`share.svg`) / `Changes` + `•••` circles inside an active session.

#### Layer 2: Primary Destinations
1. **Workspace Command Home (`New`):** Animated top-fading `AsciiField` interfering-wave backdrop (`REACH = 0.55`, `opacity: 0.44`, cool atmospheric sweep dissolving into `#07080A`), quiet worktree/branch selector (`⎇ branch`), and a **calm 3-layer bottom stack** (`NowWorking` pill -> Resting Composer -> Floating `UsageStrip` pill) with zero separate amber approval bar stacked above `NowWorking`. Tapping `NowWorking` fans out staggered `MiniPills` (`45ms` stagger, matching `LiveSessions.tsx`) using `share.svg` on agent chips, and opening Agents launches MonoCode's floating all-4-corners `30pt`-radius `AgentsPanelModal` hovering `10pt` above the Composer (`12pt` side margins, open-glass hairline-divided rows with zero nested cards, `#F6CFFF`-tinted `share.svg` orchestrator mark, circular `⌄` collapse, and quiet bottom `Autonomous on host` driver footer, matching `AgentsDock.tsx`). Inside the resting obsidian glass `Composer` capsule, the compact inline `30pt` Model Selector pill (`[✺ Opus 5.5]`) sits immediately to the left of the Mic/Send button (replacing any floating bar above the composer): tap opens the Model Command Deck directly; long-press opens `QuickModelTray` (`mobile/src/features/models/QuickModelTray.tsx`) anchored above the composer.
2. **Sessions & Orchestration Feed (`Sessions`):** Frameless hairline-divided 3-line MonoCode Native `SessionCard` rows grouped under `Active`, `Today`, `Yesterday`, `Last 7 days`, `Older`, with inline `+add -del` diffstats, `#F5A524` `Needs approval` pills, and tappable `N agents` chips (`share.svg`). Bottom glass search + filter capsule.
3. **Active Session Transcript + Composer Ledge (Pushed Route):** Full-bleed native transcript with `content(0.10)` user bubbles, quiet `⌄ +N previous tool calls` folds, inline File Diff Cards (`TS src/... +100 -217`), `✓ Worked for 2m 39s · 84.2 tok/s` footers, and the single calm 3-item Composer Ledge hosting `ChangesShelf`, `SubagentDock`, and `ContextMeter`+`CacheHit`. Child sessions show a tappable **Lead Lineage Pill** opening `SiblingSwitcherMenu`.
4. **Git Changes & Unified Diff (`Changes`):** Top-level swipeable page (and modal route). Collapsible `#121318` `Staged Changes` and `Changes` inset groups with `#00D492`/`#FF6467` `+add -del` counts, circular stage toggles, Dark+ syntax-highlighted Unified Diff sheets, and contextual glass bottom CTA (`Stage All` -> `Commit N files` -> `Publish Branch` / `Create PR`).

#### Layer 3: Supporting Native Sheets
- **Workspace & Host Drawer:** Unified section order on phone & iPad: **Host Selector pill** -> Filter & New Mono actions -> `Chats (~)` -> `Monos` -> `Projects` -> Bottom glass search + Settings cog (no standalone `Telemetry` section).
- **Model & Command Sheet (`ModelPicker.tsx`) with Embedded `UsageDeck`:** Inline search and a top-right header radial-ring quota pill (`[○ 97% ▾]`) that toggles MonoCode Mobile's compact, slidable multi-provider **`UsageDeck`** directly inside the sheet (also opened pre-expanded in 1 tap from the detached floating bottom `UsageStrip` pill on Home). Inside the Obsidian `UsageDeck`: horizontal swipe across enabled providers, `#18E642` healthy / `#F5A524` low (`<=20%`) / `#FF5454` exhausted (`<=10%`) 5h & Weekly quota bars, tabular reset countdowns, 1-tap multi-account switcher, and a compact brushed-silver metallic tier badge (`--silver-plate`, e.g. `Pro 5x` / `Max 20x`), powered 100% by `accounts.usage`. Below the header sits the pinned `#121318` **Active Configuration Deck** (Model identity + Fast toggle + `EffortScrubber` with amber Max / violet Ultra ticks + 4-mode `InlineAccessBar`), Provider Rail, and hairline model list.
- **Settings & Host Diagnostics Sheet:** Paired host diagnostics, appearance (`AsciiField` monochrome vs. tinted, theme presets), default model/effort, and usage display mode (`Remaining %` vs. `Used %`).

#### Layer 4: Detached Floating Multi-Provider Telemetry / Triage Pill
Centered `36pt` obsidian glass capsule (`--rim-specular` border) floating above the home indicator on non-keyboard screens (auto-tucking smoothly when the keyboard rises or while typing):
1. **Priority 1 (Amber Triage):** Any blocked session/agent in active scope morphs the pill into an amber-rimmed triage bar: `● 1 Needs You · builder-agent · Review ↗`. Tapping jumps directly to the blocked prompt.
2. **Priority 2 (Active Run Summary):** On `Sessions` / `Changes` while runs are active and unblocked, swipe cycles between provider usage chips and `2 running · Codex · Tap to inspect`.
3. **Priority 3 (Multi-Provider `UsageStrip` Default):** Displays active provider's live ring + tabular summary (`Codex 97% · 6d left`) with subtle pagination dots to swipe horizontally across enabled providers (`Claude 72%`, `Antigravity 16%`). Tapping opens `ModelPicker.tsx` with the compact `UsageDeck` pre-expanded and focused on that provider.

### 4.3 Responsive iPad / Wide Window (`>=740pt`) Adaptation

Preserves `WorkspaceLayout.tsx`'s `SIDEBAR_WIDTH (260) + MIN_CONTENT_WIDTH (480) = 740pt` breakpoint:
- **Persistent Left Obsidian Rail (`260pt`, `#0C0D10`):** Exact unified hierarchy (`Host Selector` -> `Search` -> `Chats (~)` -> `Monos` -> `Projects` -> `Recent Sessions`), separated by `1px` `content(0.06)` hairline (no standalone `Telemetry` section).
- **Adaptive Content Canvas (`>=480pt`):** `ModelPicker.tsx` renders as a centered floating command sheet (`520pt` max width) with the slidable `UsageDeck` cleanly embedded below the header radial-ring pill; Transcript prose caps at `720pt` centered (`COLUMN` spirit); Composer Ledge shows up to 3 `SubagentDock` chips before `+N` folding; Layer 4 pill docks centered within the content pane.

---

## 5. Screen-by-Screen Blueprint & State Matrix

### 5.1 Screen Architecture Summary

| Screen | Primary Layout & Visual Hierarchy | Key Interactions |
| --- | --- | --- |
| **1. Workspace Command Home (`New`)** | Layer 1 icon-only header (`panel-left` circle with status dot, icon-only `New` \| `Sessions` \| `Changes` switcher, `Settings` circle) -> animated `AsciiField` top-fading wave backdrop (`REACH = 0.55`, `opacity: 0.44`) -> worktree/branch selector -> calm 3-layer bottom stack (`NowWorking` pill -> Resting `Composer` with inline `30pt` `[✺ Opus 5.5]` Model Selector pill immediately left of Mic/Send -> Floating Layer 4 `UsageStrip` pill), with zero separate amber approval bar above `NowWorking`. | Tap `NowWorking` to fan out `45ms`-staggered `MiniPills` (`LiveSessions.tsx`) with `share.svg` agent chips; open Agents for floating all-4-corners `30pt`-radius `AgentsPanelModal` hovering `10pt` above Composer (`12pt` side margins, open-glass hairline rows, `⌄` collapse, `Autonomous on host` footer); tap inline Model pill for Model Command Deck or long-press for `QuickModelTray` anchored above Composer; swipe left to `Sessions`, edge-swipe right for Drawer. |
| **2. Sessions & Orchestration Feed (`Sessions`)** | Layer 1 icon-only header (`Sessions` icon active) -> age-grouped (`Active`, `Today`, `Yesterday`, `Last 7 days`, `Older`) 3-line MonoCode Native `SessionCard` list on `#07080A` with provider+model, bold title, `⎇ branch`, `+add -del`, and `share.svg` `N agents` chip. Bottom glass search + filter pill. | Tap row to push session; tap `N agents` chip to open lead with `AgentsPanel`; swipe left for Rename / Delete; filter by status (`Needs you`, `Working`, `All`) or harness. |
| **3. Active Session Transcript + Composer Ledge** | Layer 1 (`< Back`, title + branch or `Lead Lineage Pill`, `Agents` (`share.svg`)/`Changes` + `•••`) -> native transcript (`⌄ +N previous tool calls`, inline File Diff Cards `TS src/... +100 -217`, `✓ Worked for 2m 39s · 84.2 tok/s`) -> **3-item Composer Ledge** (`ChangesShelf` pill + 5-square bar, `SubagentDock` chips, single `ContextMeter` 14px ring) -> `Composer` (clean context strip with no duplicate meter; toolbar with `[+] [/] [Model] [Effort] [Access] [Orchestrator/Mode]` and no Fast toggle). | Tap `ChangesShelf` pill to unfold `> N Files \| Undo All \| Keep All \| Review`; tap `SubagentDock` chip for floating `AgentsPanelModal`; tap `ContextMeter` ring for `292k / 1M · 94% cache hit · TTL` popover; tap inline File Diff Card for Unified Diff. |
| **4. Git Changes & Unified Diff (`Changes`)** | Layer 1 (`Changes` active with file count badge) -> collapsible `#121318` `Staged Changes` & `Changes` groups -> file rows with check toggle, icon, path, `#00D492`/`#FF6467` `+N -M`, status letter -> contextual bottom glass CTA pill. | Optimistic stage/unstage toggle; header `+`/`-` for Stage/Unstage All; tap file row for Dark+ syntax-highlighted Unified Diff; tap bottom CTA for `CommitSheet`. |
| **5. Drawer, Model (+ Embedded `UsageDeck`) & Settings Sheets** | `#0C0D10` Drawer with Host Selector; `#121318` `ModelPicker.tsx` with header `[○ 97% ▾]` quota pill toggling the compact, slidable multi-provider `UsageDeck` (`#18E642`/`#F5A524`/`#FF5454` 5h & Weekly bars, reset countdowns, multi-account switcher, compact `--silver-plate` `Pro 5x`/`Max 20x` tier badge) above the pinned Active Configuration Deck (`EffortScrubber` + 4-mode `InlineAccessBar`); Settings with host diagnostics, appearance, and default model/effort. | Switch paired hosts live from Drawer top pill; toggle `UsageDeck` via header `[○ 97% ▾]` pill or open pre-expanded in 1 tap from the floating bottom `UsageStrip` pill; swipe providers and switch accounts inside `UsageDeck`; scrub `EffortScrubber` with detents; configure usage display mode in Settings. |

### 5.2 Edge & Operational State Matrix

| State | Visual & Spatial Treatment | Interactive Recovery |
| --- | --- | --- |
| **Offline / Reconnecting Host** | Top bar shows `ReconnectingStatus` with pulsing amber dot; Layer 4 pill shifts to amber-rimmed `Reconnecting to <host>...`; composer keeps draft editable while disabling Send/Stop. | Automatic reconnect via `ConnectionProvider`; tapping offline pill opens Host Selector / Settings diagnostics. |
| **Empty States (No Sessions / Clean Git)** | Home (`New`) shows smoothly animated top-fading `AsciiField` wave backdrop dissolving into obsidian; empty lists use restrained single-line obsidian typography (`No sessions yet`, `Working tree clean`) with zero decorative illustrations. | Composer ready immediately on `New`; `Changes` offers `Publish Branch` / `Create PR` when ahead of remote. |
| **Blocked Approval / Question (`Needs You`)** | Amber `#F5A524` is promoted exclusively: Layer 4 pill escalates to amber triage; `SessionCard` shows `Needs approval` / `Needs answer`; inside session, blocking card preempts open ledges while `SubagentDock` folds to a `36pt` coexistence strip. | 1-tap `Approve` / `Always Allow` / `Deny` or inline option tap directly in `AgentsPanel` or blocking card. |
| **Multi-Agent Orchestration & Child Lineage** | Lead sessions dock `SubagentDock` chips on the Composer Ledge and promote Orchestrator mark in top bar. Child sessions show tappable `Lead Lineage Pill` (`<share> Lead title ▾`) with amber dot if any sibling is blocked, plus `DelegatedBriefCard` at top of transcript. | Tap chip for `AgentsPanel` (`Needs You`, `Working`, `Done`, `Past`); tap `Lead Lineage Pill` for `SiblingSwitcherMenu` (`router.replace` between siblings, `router.navigate` back to lead). |
| **Context Pressure & Cache Expiry** | `ContextMeter` ring turns `#F5A524` at `>=75%` and `#FF5454` at `>=90%`. On Claude idle turns, expired prompt cache displays `Cache expired` inside the popover and an optional muted amber dot beside the ring. | Tap ring to inspect token fill + cache hit % + TTL countdown before deciding whether to compact or start a fresh session. |
| **Quota Stale / Exhausted / Older Host** | Stale usage keeps last bars visible with muted `Last known · 18:05`. Exhausted (`0%` left) shifts quota bar & Layer 4 ring to `#FF5454` and mounts `UsageLimitCard` with account switcher. Older hosts gracefully omit unsupported optional UI (`ContextMeter`) with zero broken placeholders. | Pull-to-refresh usage; tap an alternative account in the embedded `UsageDeck` to switch immediately. |

---

## 6. Phase 2 React Native Implementation Map & Wire Protocol Notes

Every redesigned capability maps directly to existing files in `mobile/src/` and existing **Expo SDK 57** dependencies in `mobile/package.json`. **Zero new native dependencies are required.**

### 6.1 File-by-File Mapping Table (`mobile/src/`)

| Redesigned Element | Target File(s) in `mobile/src/` | Concrete Phase 2 Changes | Existing Packages Used |
| --- | --- | --- | --- |
| **Obsidian + Translucent Content-Ink Tokens** | `src/ui/theme.ts`, `src/features/changes/diffTheme.ts` | Upgrade dark palette to `#07080A` canvas, `#0C0D10` rail/drawer, `#121318` inset, `#141414` code plane, `#EBEBEB`/`#F4F5F7` ink; expose `contentAlpha(a)` helpers (`0.03`, `0.04`, `0.06`, `0.10`, `0.14`, `0.20`), `signalGreen` (`#18E642`), and `silverPlate`. Align `diffTheme.ts` foregrounds with MonoCode Native `DIFF_ADD` (`#00D492`) / `DIFF_DEL` (`#FF6467`) and `15%`/`25%` `#10B981`/`#F43F5E` fills. | `expo-sqlite/kv-store`, React Native `StyleSheet` |
| **Liquid Glass Chrome & Tactile Springs** | `src/ui/LiquidView.tsx` | Replace `pressedScale = 1.05` bounce with critically damped `pressedScale = 0.97` (`dampingRatio: 1.0`, `140ms`); deepen obsidian glass tint (`rgba(12,13,18,0.52)`); upgrade `BORDER_GRADIENT` to `--rim-specular`; honor `useReducedMotion()` and reduced transparency. | `expo-glass-effect`, `expo-blur`, `expo-linear-gradient`, `react-native-reanimated`, `expo-haptics` |
| **`AsciiField` Animated Obsidian Wave Backdrop** | `src/features/background/AsciiField.tsx`, `src/features/sessions/EmptySession.tsx` | Keep `REACH = 0.55` and full character ramp (`" .·:-=+*#%@"`) with Obsidian-calibrated cool atmospheric sweep (`#8EB8F8`, `#B794F6`, `#D2A8E8`, `#C8D6E8`, `#74E2B8`), pronounced visibility (`opacity: 0.44` with smooth bottom mask), smooth animated drift on Home, and single-frame `useReducedMotion()` freeze. | `react-native-reanimated` |
| **Icon-Only Top Header (`panel-left`, 3-Segment Switcher, Settings)** | `src/features/workspace/projectHeader.tsx`, `src/features/workspace/ProjectPages.tsx`, `src/ui/SegmentedSwitch.tsx`, `src/features/workspace/ProjectScreen.tsx` | Restore `"changes"` to `PROJECT_VIEWS` for git projects (`["chat", "sessions", "changes"]`), keep `["chat", "sessions"]` for `Chats (~)`. Render symmetric `38pt` Liquid Glass circular Drawer (`panel-left.svg` + `7px` status corner dot) and Settings buttons flanking the icon-only `SegmentedSwitch` (`pencil-edit-02.svg`, `list-bullet.svg`, `file-diff.svg`) with compact count pills. Mount `ChangesView` as Page 2. | `react-native-reanimated`, `react-native-gesture-handler`, `expo-haptics` |
| **Composer Ledge, Inline Resting Model Pill & `QuickModelTray`** | **New:** `src/features/sessions/ComposerLedge.tsx` (integrated in `src/features/sessions/SessionScreen.tsx`, `src/features/sessions/Composer.tsx`), `src/features/models/QuickModelTray.tsx` | Implement single `34pt` `content(0.03)` 3-item ledge row above composer and enforce "one open ledge at a time" state machine (`none \| changes \| agents \| context \| slash \| quickModels`), yielding automatically to blocking `ApprovalCard`/`QuestionCard`. Place the compact `30pt` inline Model Selector pill (`[✺ Opus 5.5]`) inside the resting `Composer` capsule immediately left of Mic/Send (tap -> `ModelPicker` Command Deck, long-press -> `QuickModelTray` anchored above composer); expanded composer shows `[mark] ~/path ⎇ branch` (collapse chevron only, zero duplicate context meter), `Ask, build...`, and `[+] [/] [Model] [Effort] [Access] [Orchestrator/Mode]` (with `Fast` toggle exclusively inside `ModelPicker`, and `#F6CFFF`-tinted `share.svg` Orchestrator chip). | `react-native-reanimated`, `react-native-keyboard-controller`, `expo-haptics` |
| **`ChangesShelf` Pill (5-Square Diffstat) & Docked Review** | **New:** `src/features/sessions/ChangesShelf.tsx` | Port `changes_shelf.rs` 5-square proportional diffstat bar (`#00D492`/`#FF6467`/`content(0.12)`) + `+a -d` trigger pill unfolding docked `> N Files \| Undo All \| Keep All \| Review` card above composer. | `react-native-reanimated`, `expo-router`, `expo-haptics` |
| **Home `NowWorking`, `SubagentDock` & Floating `AgentsPanelModal`** | `src/features/sessions/LiveSessions.tsx`, `src/features/sessions/AgentsDock.tsx`, `src/features/sessions/AgentsPanelModal.tsx` | Keep Home's calm 3-layer stack (`NowWorking` -> Resting Composer -> `UsageStrip`, zero separate amber approval bar above `NowWorking`); tapping `NowWorking` fans out `45ms`-staggered `MiniPills` using `share.svg`. Adapt session `SubagentDock` to `28pt` `content(0.06)` ledge chips (2 on `<400pt`, 3 on wider/iPad + `+N`, 1Hz clocks, `2s` linger). Opening Agents launches MonoCode's floating all-4-corners `30pt`-radius `AgentsPanelModal` hovering `10pt` above Composer (`12pt` side margins, open-glass hairline-divided rows with zero nested cards, `#F6CFFF`-tinted `share.svg` header mark, circular `⌄` collapse, quiet `Autonomous on host` driver footer). | `react-native-reanimated`, `react-native-gesture-handler`, `expo-haptics` |
| **`ContextMeter` Ring & `CacheHit` Popover** | **New:** `src/features/sessions/ContextMeterPopover.tsx` | Render single `14pt` clockwise SVG ring (`2pt` stroke, `25%` track, neutral -> `#F5A524` at `75%` -> `#FF5454` at `90%`) + tabular `%` strictly in the Transcript Composer Ledge; tap opens anchored `#121318` popover showing `used / window`, latest & session `% cache hit`, and Claude idle TTL countdown. | `react-native-svg`, `react-native-reanimated`, `expo-haptics` |
| **MonoCode Native Transcript Grammar & Inline Diff Cards** | `src/features/sessions/TranscriptTurn.tsx`, `src/features/sessions/transcriptFormat.ts`, `src/features/sessions/TurnMetricsSheet.tsx`, **New:** `src/features/sessions/InlineFileDiffCard.tsx` | Refine fold disclosure (`⌄ +N previous tool calls`) with opaque `content(0.14)` rails; add `LiveSpeed` (`Writing` / `Paused` / `Finished` `tok/s` at `200-250ms` smoothing) alongside `✓ Worked for ...`; add tappable inline File Diff Cards (`TS src/... +100 -217`) using existing Dark+ syntax runs and diff palette. | `react-native-reanimated`, `expo-router`, `@expo/ui/swift-ui` |
| **3-Line `SessionCard` & Age Groups** | `src/features/sessions/SessionsPage.tsx`, `src/features/sessions/SessionCard.tsx` | Refactor rows to frameless 3-line MonoCode Native card (Provider+Model+Status/Age, Bold Title, `⎇ branch` + `+add -del` + `N agents` chip) grouped under `Active`, `Today`, `Yesterday`, `Last 7 days`, `Older`. | `react-native-gesture-handler`, `react-native-reanimated`, `expo-haptics` |
| **Layer 4 Multi-Provider `UsageStrip` & Embedded `UsageDeck`** | **New:** `src/features/models/FloatingTelemetryPill.tsx`, `src/features/models/UsageDeck.tsx`, `src/features/models/ModelPicker.tsx`, `src/features/models/useAccountUsage.ts` | Build priority-aware Layer 4 pill (`Needs You` > `Active Run` > swipeable multi-provider `UsageStrip` following active session provider); auto-tuck on keyboard open. Tapping opens `ModelPicker.tsx` with the compact, slidable multi-provider `UsageDeck` pre-expanded (also toggled via the `[○ 97% ▾]` header pill). Restyle `UsageDeck` with Obsidian tokens (`#18E642` healthy / `#F5A524` low / `#FF5454` exhausted 5h & Weekly quota bars, reset countdowns, multi-account switcher, compact `--silver-plate` `Pro 5x` / `Max 20x` tier badge). No standalone usage route. | `expo-glass-effect` (`LiquidView`), `expo-linear-gradient`, `react-native-svg`, `react-native-gesture-handler`, `react-native-keyboard-controller` |
| **Dual-Layer `Shimmer` & Orbital Specular Arc Rings** | `src/ui/Shimmer.tsx`, `src/features/sessions/LiveSessions.tsx`, `src/features/models/FloatingTelemetryPill.tsx` | Update `Shimmer.tsx` to a `2.8s` dual-layer monochrome light-band sweep over solid `54%` base ink so `Working...` never disappears between sweeps. Replace blinking/breathing artwork rings with a non-blinking Orbital Specular Arc Sweep (`22%` emerald / `26%` amber steady hairline base ring + `2.8s` emerald `#18E642` / `3.2s` amber `#F5A524` rotating orbital arc; static under `useReducedMotion()`). | `react-native-reanimated`, `react-native-svg`, `expo-linear-gradient` |
| **Unified Drawer, iPad Rail & Model/Changes Polish** | `src/features/workspace/WorkspaceDrawer.tsx`, `src/features/workspace/WorkspaceSidebar.tsx`, `src/features/models/ModelPicker.tsx`, `src/features/models/EffortScrubber.tsx`, `src/features/changes/ChangesView.tsx` | Unify phone drawer and iPad rail order + add search to `WorkspaceSidebar`; apply `#121318` inset + `content(0.10)` rim to `ModelPicker` Active Deck and `ChangesView` groups; tune `EffortScrubber` spring to `dampingRatio: 0.96`. | `react-native-reanimated`, `react-native-gesture-handler`, `expo-haptics` |

### 6.2 Wire Protocol Status: Existing Payloads vs. Additive Host/Desktop Fields

Every new Mobile Native component degrades gracefully when connected to an older desktop or machine host (`crates/mobile-link` / `host/mobile.ts`). The table below audits exact payload readiness against `mobile/src/features/workspace/types.ts`:

| Capability / Component | Already Exists on Wire Today | Additive Wire Fields Needed (`crates/mobile-link` + `host/mobile.ts`) | Graceful Fallback on Older Hosts |
| --- | --- | --- | --- |
| **`ChangesView` & Inline File Diff Syntax** | `Project.changes[]` (`ChangedFile`: `relative`, `status`, `additions`, `deletions`, `staged`, `unstaged`, `lines` with syntax `runs` & `palette`), `Project.additions`, `Project.deletions`. | **Per-turn `ChangesShelf` & `SessionCard` diffstats:** additive `sessionDiffTotals?: { files, additions, deletions }` on `SessionSummary`; turn-scoped review list + RPCs `review.keepAll` / `review.undoAll`; optional inline file-diff preview metadata on `TurnItem` edit steps. | `SessionCard` hides diffstat when absent; `ChangesShelf` pill falls back to project-level `changes` (read-only Review shortcut without `Undo All`/`Keep All`). |
| **`ContextMeter` + `CacheHit`** | Per-turn `Turn.metrics` already carries `inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheWriteTokens`, `cacheHitPercent`, `costUsd`. | Additive `contextUsage?: { used: number; window?: number }` on session watch frame; additive `cacheHit?: { latestPct: number; sessionPct?: number; ttlSeconds?: number; expiresAt?: number }` (or `cacheTtlSeconds` on `TurnMetrics`) for Claude TTL countdown. | If `contextUsage` is absent, hide the 14px ring on the ledge; per-turn `cacheHitPercent` continues showing inside `TurnMetricsSheet`. |
| **`LiveSpeed` (`tok/s`)** | Settled `Turn.outputRate` and `Turn.durationMs` already exist once a turn completes (`transcriptFormat.ts` already formats rates identically to GPUI). | Additive `liveSpeed?: { rate: number; average?: number; state: "writing" \| "paused" \| "finished" }` streamed on active watch frames (throttled `200-250ms`). | Shows settled `outputRate` after completion; hides live streaming rate mid-turn on older hosts. |
| **`SubagentDock` Chips** | `SessionSummary.orchestration` (`agents[]`, `runningCount`, `blockedCount`, `failedCount`), `AgentEntry` (`status`, `waiting`, `outcome`, `updatedAt`), `AgentRequest`. | Additive `startedAt?: number` on `AgentEntry` for accurate live 1Hz elapsed timers on running chips (currently only `updatedAt` is sent). | Falls back to live spinner / status dot without elapsed clock until `startedAt` is present. |
| **Multi-Provider `UsageStrip` & Embedded `UsageDeck`** | `accounts.usage` already returns `AccountUsageSnapshot` (`status`, `updatedAt`, `stale`, `meters[]`, `groups[]`) across configured providers, powering 5h & Weekly quota bars, reset countdowns, multi-account switching, and plan tier metadata immediately. | **None required for Phase 2.** Powered 100% by the existing `accounts.usage` payload (zero speculative backend fields needed). | Works out of the box on all current hosts; stale snapshots retain last-known bars with muted timestamp. |

### 6.3 Open Design Decisions to Validate in the HTML Prototype

Validate these four decisions directly inside `docs/mobile-redesign/index.html` before Phase 2 React Native production edits begin:

1. **Composer Ledge Density at `375pt` Width:** Verify that the 3-item Ledge (`[ +184 -42 ▪▪▪▪▪ ⌄ ]`, `[ ● api-refactor ⚠ +2 ]`, `[ ◔ 29% ]`) breathes cleanly on a compact `375pt` phone screen without crowding.
2. **`AsciiField` Contrast & Motion Balance:** Confirm that the smoothly animated cool atmospheric wave backdrop (`REACH = 0.55`, `opacity: 0.44`) feels vivid and hypnotic while keeping the icon-only top chrome, carved MonoCode mark, and `What should we work on?` headline effortlessly legible.
3. **Layer 4 `UsageStrip` Swipe Ergonomics on `New` Screen:** Confirm that horizontal provider cycling (`Codex 97%` -> `Claude 72%` -> `Antigravity 16%`) on the Layer 4 pill never conflicts with the horizontal `ProjectPages` swipe (`New` <-> `Sessions` <-> `Changes`), using gesture capture priority on the pill container.
4. **Brushed-Silver Plate in Alabaster Light Mode:** Verify `--silver-plate` tier badge contrast inside the embedded `UsageDeck` on `#FFFFFF` light sheets (anodized aluminum border vs. dark titanium plate).
