import * as Haptics from "expo-haptics";
import { router } from "expo-router";
import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  ActivityIndicator,
  FlatList,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  useWindowDimensions,
  View,
  type LayoutChangeEvent,
  type ListRenderItemInfo,
} from "react-native";
import Animated, {
  Easing,
  ReduceMotion,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withSequence,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useConnection } from "@/features/connection/ConnectionProvider";
import { ProviderLogo } from "@/features/sessions/ProviderLogo";
import { SettingsPage } from "@/features/settings/SettingsUI";
import { useDefaultModel } from "@/features/settings/defaultModel";
import { useShowRemainingUsage, useShowUsageBar } from "@/features/settings/usageBar";
import { projectForRoute } from "@/features/workspace/routing";
import type { Harness } from "@/features/workspace/types";
import { useWorkspace } from "@/features/workspace/WorkspaceProvider";
import { Collapsible } from "@/ui/Collapsible";
import { Icon, type IconName } from "@/ui/Icon";
import {
  contentAlpha,
  radii,
  themedStyles,
  useColors,
  useScheme,
  withAlpha,
  type Scheme,
} from "@/ui/theme";

import { ACCESS_MODES } from "./access";
import { EffortScrubber, effortWarmTone } from "./EffortScrubber";
import {
  effortSetting,
  fastSetting,
  otherSettings,
  settingValue,
  withModel,
} from "./modelChoice";
import { useModelBookmarks } from "./modelFavorites";
import { useSessionChoice } from "./sessionChoice";
import type {
  CatalogModel,
  ModelAccount,
  ModelPick,
  RuntimeMode,
} from "./types";
import {
  reportsProviderUsage,
  useMultiProviderUsage,
  type ProviderUsageState,
} from "./useAccountUsage";
import { useModelCatalog } from "./useModelCatalog";
import {
  summarizeProviderUsage,
  UsageDeck,
  UsageHeaderPill,
  type UsageProviderSlide,
} from "./UsageDeck";

const EASE_OUT = Easing.bezier(0.23, 1, 0.32, 1);
/** Search rows drawn at once; each has its own press and star springs. */
const SEARCH_LIMIT = 60;
const WIDE_BREAKPOINT = 740;
const WIDE_SHEET_MAX_WIDTH = 520;

const REDUCE_MOTION_OPT =
  ReduceMotion?.System !== undefined
    ? { reduceMotion: ReduceMotion.System }
    : {};

const useSafeReducedMotion: () => boolean =
  typeof useReducedMotion === "function" ? useReducedMotion : () => false;

const useSafeWindowDimensions: () => { width: number; height: number } =
  typeof useWindowDimensions === "function"
    ? useWindowDimensions
    : () => ({ width: 393, height: 852 });

const safeContentAlpha = (scheme: Scheme, alpha: number): string =>
  typeof contentAlpha === "function"
    ? contentAlpha(scheme, alpha)
    : scheme === "dark"
      ? `rgba(235, 235, 235, ${alpha})`
      : `rgba(14, 16, 21, ${alpha})`;

const HARNESS_SHORT_LABELS: Partial<Record<Harness, string>> = {
  claude: "Claude",
  antigravity: "Antigravity",
  codex: "Codex",
  pi: "Pi",
  opencode: "OpenCode",
  cursor: "Cursor",
  grok: "Grok",
  omp: "OMP",
  fx: "FX",
  hermes: "Hermes",
  devin: "Devin",
};

const ACCESS_SHORT_LABELS: Record<RuntimeMode, string> = {
  supervised: "Supervised",
  "auto-accept-edits": "Auto-edit",
  auto: "Auto",
  "full-access": "Full",
};

const EMPTY_USAGE_STATE: ProviderUsageState = {
  accounts: {},
  error: null,
  refreshing: false,
};

const EMPTY_ACCOUNTS: ModelAccount[] = [];

type ModelListItem =
  | { kind: "heading"; key: string; title: string }
  | {
      kind: "model";
      key: string;
      entry: CatalogModel;
      showLogo: boolean;
      harnessLabel?: string;
      showHairline?: boolean;
    }
  | { kind: "searchMore"; key: string; shownCount: number };

/** An option with its choices, each with an icon and a line under it if it has them. */
type Option = {
  id: string;
  label: string;
  value: string;
  description?: string;
  choices: {
    value: string;
    label: string;
    hint?: string;
    icon?: IconName;
    /** Shown in amber: efforts past high, full access. */
    warm?: boolean;
  }[];
  onPick: (value: string) => void;
  /** Drawn as the effort scrubber, or as a switch between its two choices, off then on. */
  control?: "slider" | "switch";
};

function shortHarnessLabel(id: Harness, fallback: string): string {
  return HARNESS_SHORT_LABELS[id] ?? fallback;
}

/**
 * What the picker screens share: the desktop's models, the session's choice,
 * and the chosen model's options and access. Each change goes straight to the
 * session, or to the new one about to start.
 */
function useModelPicker(
  projectId: string | undefined,
  sessionId: string | undefined,
) {
  const { projects, chats } = useWorkspace();
  const project = projectForRoute(projects, projectId, chats);
  // A Mono's conversation needs no project: the desktop answers for it alone.
  const mono = sessionId?.startsWith("mono:")
    ? sessionId.slice("mono:".length)
    : undefined;
  const { catalog, error } = useModelCatalog(
    project?.id ?? (mono && sessionId),
    sessionId,
  );
  const { chosen, access, accounts, pickModel, pickAccess, pickAccount } =
    useSessionChoice(project, sessionId);

  const choice = chosen?.pick ?? catalog?.current ?? null;
  const model = catalog?.models.find((entry) => entry.id === choice?.model);
  const effort = effortSetting(model);
  const fast = fastSetting(model);
  const others = otherSettings(model);
  // fx has no permissions, so the desktop shows no picker for it.
  const showAccess = choice?.harness !== "fx";

  const catalogAccounts = catalog?.accounts;
  const accountsByProvider = useMemo(() => {
    const map: Partial<Record<Harness, ModelAccount[]>> = {};
    if (!catalogAccounts) return map;
    for (const account of catalogAccounts) {
      const list = map[account.provider];
      if (list) list.push(account);
      else map[account.provider] = [account];
    }
    return map;
  }, [catalogAccounts]);

  const accountsForProvider = useCallback(
    (provider: Harness) => accountsByProvider[provider] ?? EMPTY_ACCOUNTS,
    [accountsByProvider],
  );

  const currentHarness = catalog?.current.harness;
  const currentProviderAccountId = catalog?.current.providerAccountId;
  const catalogSelectedAccounts = catalog?.selectedAccounts;
  const selectedAccountForProvider = useCallback(
    (provider: Harness) =>
      accounts[provider] ??
      (sessionId && currentHarness === provider
        ? currentProviderAccountId
        : catalogSelectedAccounts?.[provider]) ??
      "default",
    [
      accounts,
      sessionId,
      currentHarness,
      currentProviderAccountId,
      catalogSelectedAccounts,
    ],
  );

  const selectAccountForProvider = (provider: Harness, id: string) => {
    if (!choice || (!project && !mono)) return;
    const currentId = selectedAccountForProvider(provider);
    if (id === currentId) return;

    const providerModel =
      provider === choice.harness
        ? model
        : catalog?.models.find((entry) => entry.harness === provider);
    const targetPick: ModelPick =
      provider === choice.harness
        ? choice
        : providerModel
          ? withModel(choice, providerModel)
          : { ...choice, harness: provider };
    const name = providerModel?.name ?? targetPick.model;
    pickAccount(targetPick, name, id);

    // Switching the active chat's provider account opens a fresh draft with the
    // chosen account, preserving model & permissions (existing behavior).
    if (provider === choice.harness) {
      if (mono) {
        router.dismissTo({ pathname: "/mono/[monoId]", params: { monoId: mono } });
      } else if (sessionId && project) {
        router.dismissTo({
          pathname: "/project/[projectId]",
          params: { projectId: project.id },
        });
      }
    }
  };

  // Only the model's part: permissions are set apart.
  const update = ({ harness, model: nextModel, modelSettings }: ModelPick) => {
    const name =
      catalog?.models.find((entry) => entry.id === nextModel)?.name ?? nextModel;
    pickModel({ harness, model: nextModel, modelSettings }, name);
  };

  const setSetting = (id: string, nextValue: string) => {
    if (!choice) return;
    update({
      ...choice,
      modelSettings: { ...choice.modelSettings, [id]: nextValue },
    });
  };

  const pick = (entry: CatalogModel): string | null => {
    if (!choice || entry.id === choice.model) return null;
    void Haptics.selectionAsync();
    const prevEffort = effort ? settingValue(choice, effort) : undefined;
    const nextChoice = withModel(choice, entry);
    const nextEffortSetting = effortSetting(entry);
    const nextEffortVal = nextEffortSetting
      ? settingValue(nextChoice, nextEffortSetting)
      : undefined;
    update(nextChoice);
    if (
      prevEffort &&
      nextEffortSetting &&
      nextEffortVal &&
      nextEffortVal !== prevEffort
    ) {
      const nextLabel =
        nextEffortSetting.options.find((opt) => opt.value === nextEffortVal)
          ?.label ?? nextEffortVal;
      return `Effort adapted to ${nextLabel}`;
    }
    return null;
  };

  const options: Option[] = !choice
    ? []
    : [
        ...(effort
          ? [
              {
                id: effort.id,
                label: effort.label,
                value: settingValue(choice, effort),
                description: effort.description,
                choices: effort.options.map((option) => ({
                  ...option,
                  warm: effortWarmTone(option.value) !== null,
                })),
                control: "slider" as const,
                onPick: (next: string) => setSetting(effort.id, next),
              },
            ]
          : []),
        ...(fast
          ? [
              {
                id: fast.setting.id,
                label: "Fast mode",
                value: settingValue(choice, fast.setting),
                choices: [
                  {
                    value: fast.off,
                    label: "Off",
                    hint: "Standard speed and cost.",
                  },
                  {
                    value: fast.on,
                    label: "On",
                    hint: "Quicker replies, at a higher cost.",
                  },
                ],
                onPick: (next: string) => setSetting(fast.setting.id, next),
                control: "switch" as const,
              },
            ]
          : []),
        ...others.map((setting) => ({
          id: setting.id,
          label: setting.label,
          value: settingValue(choice, setting),
          description: setting.description,
          choices: setting.options,
          onPick: (next: string) => setSetting(setting.id, next),
        })),
        ...(showAccess
          ? [
              {
                id: "access",
                label: "Access",
                value: access,
                choices: ACCESS_MODES.map((mode) => ({
                  value: mode.id,
                  label: mode.label,
                  hint: mode.hint,
                  icon: mode.icon,
                  warm: mode.id === "full-access",
                })),
                onPick: (next: string) => pickAccess(next as RuntimeMode),
              },
            ]
          : []),
      ];

  return {
    catalog,
    error,
    choice,
    model,
    effort,
    fast,
    others,
    access,
    showAccess,
    pick,
    setSetting,
    pickAccess,
    options,
    accountsForProvider,
    selectedAccountForProvider,
    selectAccountForProvider,
    resolvedProjectId: project?.id,
    /** Usage loads for a project's sessions and a Mono's chat alike. */
    usageEnabled: !!project || !!mono,
  };
}

type RailTab = "saved" | Harness;

/**
 * Unified single-surface mobile model picker ("Command Deck"):
 * - Compact header with inline morphing search & radial-ring Quota Pill
 * - Smoothly expandable slidable Multi-Provider Usage Deck
 * - Pinned Active Configuration Deck (Model identity + Fast pill + Thermal Effort Scrubber + Inline 4-mode Access bar)
 * - Horizontal Provider Rail (★ Saved favorites/recents + all providers)
 * - Virtualized crafted model rows with tactile press scale, checkmarks, and favorite pinning
 */
export function ModelList({
  projectId,
  sessionId,
  query: externalQuery = "",
  onOpenOptions: _onOpenOptions,
  showHeader = false,
  initialUsageOpen = false,
  initialUsageProvider,
  onClose,
}: {
  projectId: string | undefined;
  sessionId: string | undefined;
  query: string;
  onOpenOptions: () => void;
  /** Render the unified inline header (Model + Quota Ring + Inline Search + Done/Close). */
  showHeader?: boolean;
  /** Pre-expand the embedded UsageDeck on open (e.g. from Layer 4 UsageStrip). */
  initialUsageOpen?: boolean;
  /** Focus this provider slide inside the embedded UsageDeck on open. */
  initialUsageProvider?: Harness;
  onClose?: () => void;
}) {
  const colors = useColors();
  const scheme = useScheme();
  const styles = useStyles();
  const insets = useSafeAreaInsets();
  const reducedMotion = useSafeReducedMotion();
  const { width: windowWidth } = useSafeWindowDimensions();
  const isWide = windowWidth >= WIDE_BREAKPOINT;
  const defaultModel = useDefaultModel();
  const [showUsageBar] = useShowUsageBar();
  const { favorites, recents, toggleFavorite, recordRecent } =
    useModelBookmarks();

  const {
    catalog,
    error,
    choice,
    model,
    effort,
    fast,
    others,
    access,
    showAccess,
    pick,
    setSetting,
    pickAccess,
    accountsForProvider,
    selectedAccountForProvider,
    selectAccountForProvider,
    resolvedProjectId,
    usageEnabled,
  } = useModelPicker(projectId, sessionId);
  const [showRemaining] = useShowRemainingUsage();
  // Paired with a machine's host, not a desktop (see nativeLink's isMachine).
  const machine = !!useConnection().pairing?.desktop.machine;

  // Local inline search when `showHeader` is enabled; falls back to `externalQuery`
  // when embedded under a native stack header (e.g. Mono profile).
  const [searchingInline, setSearchingInline] = useState(false);
  const [inlineQuery, setInlineQuery] = useState("");
  const searchInputRef = useRef<TextInput>(null);
  const searchFocusTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeQuery = showHeader ? inlineQuery : externalQuery;
  const needle = activeQuery.trim().toLowerCase();
  const searching = searchingInline || needle.length > 0;

  // Usage drawer + active provider slide (pre-expanded when opened from Layer 4 UsageStrip)
  const [usageOpen, setUsageOpen] = useState(Boolean(initialUsageOpen));
  const [usageOverride, setUsageOverride] = useState<{
    forHarness: Harness | undefined;
    provider: Harness;
    fromInitial?: boolean;
  } | null>(
    initialUsageProvider
      ? {
          forHarness: undefined,
          provider: initialUsageProvider,
          fromInitial: true,
        }
      : null,
  );
  const [trackedInitialUsage, setTrackedInitialUsage] = useState({
    open: initialUsageOpen,
    provider: initialUsageProvider,
  });
  if (
    trackedInitialUsage.open !== initialUsageOpen ||
    trackedInitialUsage.provider !== initialUsageProvider
  ) {
    setTrackedInitialUsage({
      open: initialUsageOpen,
      provider: initialUsageProvider,
    });
    if (initialUsageOpen) setUsageOpen(true);
    if (initialUsageProvider) {
      setUsageOverride({
        forHarness: choice?.harness,
        provider: initialUsageProvider,
        fromInitial: true,
      });
    }
  }
  const [dirty, setDirty] = useState(false);
  const [whisper, setWhisper] = useState<string | null>(null);
  const whisperTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Horizontal Provider Rail tab selection
  const [selectedTab, setSelectedTab] = useState<RailTab | null>(null);
  const activeTab: RailTab = selectedTab ?? choice?.harness ?? "saved";

  const choiceHarness = choice?.harness;
  const usageProvider = usageOverride
    ? usageOverride.fromInitial || usageOverride.forHarness === choiceHarness
      ? usageOverride.provider
      : null
    : null;

  useEffect(() => {
    return () => {
      if (whisperTimer.current) clearTimeout(whisperTimer.current);
      if (searchFocusTimer.current) clearTimeout(searchFocusTimer.current);
    };
  }, []);

  // Build ordered list of usage-capable providers present in the catalog.
  const usageProviders = useMemo<Harness[]>(() => {
    if (!showUsageBar || !catalog) return [];
    // Older desktops and older direct hosts predate mobile usage and send
    // neither `accounts` nor `usage: true`.
    if (catalog.accounts === undefined && catalog.usage !== true) {
      return [];
    }
    return catalog.harnesses
      .map((h) => h.id)
      .filter((id) => reportsProviderUsage(id));
  }, [catalog, showUsageBar]);

  const activeUsageProvider: Harness | undefined =
    usageProvider && usageProviders.includes(usageProvider)
      ? usageProvider
      : choiceHarness && usageProviders.includes(choiceHarness)
        ? choiceHarness
        : usageProviders[0];

  const multiUsage = useMultiProviderUsage(resolvedProjectId, usageProviders, {
    enabled: usageEnabled && usageProviders.length > 0,
    // Pi and Hermes bill through the chosen model's provider: this chat's.
    models: choice ? { [choice.harness]: choice.model } : undefined,
    // A desktop shows usage as its own setting says; a machine has none.
    showRemaining: machine && showRemaining,
    activeProvider: activeUsageProvider,
    deckOpen: usageOpen,
  });

  const usageSlides = useMemo<UsageProviderSlide[]>(() => {
    if (!catalog) return [];
    return usageProviders.map((providerId) => {
      const harness = catalog.harnesses.find((h) => h.id === providerId);
      const label = harness?.label ?? providerId;
      return {
        id: providerId,
        label,
        shortLabel: shortHarnessLabel(providerId, label),
        accounts: accountsForProvider(providerId),
        selectedAccountId: selectedAccountForProvider(providerId),
        usage: multiUsage.byProvider[providerId] ?? EMPTY_USAGE_STATE,
      };
    });
  }, [
    catalog,
    usageProviders,
    accountsForProvider,
    selectedAccountForProvider,
    multiUsage.byProvider,
  ]);

  const headerUsageSlide = useMemo(() => {
    if (!usageSlides.length) return null;
    if (usageOpen && activeUsageProvider) {
      return (
        usageSlides.find((s) => s.id === activeUsageProvider) ?? usageSlides[0]
      );
    }
    if (choiceHarness) {
      const own = usageSlides.find((s) => s.id === choiceHarness);
      if (own) return own;
    }
    return usageSlides[0];
  }, [usageSlides, usageOpen, activeUsageProvider, choiceHarness]);

  const headerUsageSummary = useMemo(
    () =>
      headerUsageSlide
        ? summarizeProviderUsage(headerUsageSlide, { showRemaining })
        : null,
    [headerUsageSlide, showRemaining],
  );

  const harnessLabels = useMemo(() => {
    const map: Partial<Record<Harness, string>> = {};
    if (!catalog) return map;
    for (const h of catalog.harnesses) {
      map[h.id] = h.label;
    }
    return map;
  }, [catalog]);

  const favoriteSet = useMemo(() => new Set(favorites), [favorites]);

  const railTabs = useMemo<
    { id: RailTab; label: string; fullLabel: string; isSaved?: boolean }[]
  >(() => {
    if (!catalog) return [];
    return [
      { id: "saved", label: "Saved", fullLabel: "Saved", isSaved: true },
      ...catalog.harnesses.map((h) => ({
        id: h.id as RailTab,
        label: shortHarnessLabel(h.id, h.label),
        fullLabel: h.label,
      })),
    ];
  }, [catalog]);

  const activeTabRef = useRef(activeTab);
  useLayoutEffect(() => {
    activeTabRef.current = activeTab;
  }, [activeTab]);

  const handleSelectTab = useCallback((next: RailTab) => {
    if (next === activeTabRef.current) return;
    setSelectedTab(next);
    void Haptics.selectionAsync();
  }, []);

  const handleToggleUsage = useCallback(() => {
    setUsageOpen((current) => !current);
  }, []);

  const handleChangeUsageProvider = useCallback(
    (provider: Harness) => {
      setUsageOverride({ forHarness: choiceHarness, provider });
    },
    [choiceHarness],
  );

  const handleBrowseProviderModels = useCallback(
    (provider: Harness) => {
      setUsageOpen(false);
      handleSelectTab(provider);
    },
    [handleSelectTab],
  );

  const handlePickModel = (entry: CatalogModel) => {
    const prevHarness = choice?.harness;
    const adapted = pick(entry);
    recordRecent(entry.id);
    if (prevHarness && entry.harness !== prevHarness) {
      setUsageOverride(null);
    }
    setDirty(true);
    if (adapted) {
      setWhisper(adapted);
      if (whisperTimer.current) clearTimeout(whisperTimer.current);
      whisperTimer.current = setTimeout(() => setWhisper(null), 2600);
    } else {
      setWhisper(null);
    }
  };

  const handlePickModelRef = useRef(handlePickModel);
  useLayoutEffect(() => {
    handlePickModelRef.current = handlePickModel;
  });
  const onSelectModel = useCallback((entry: CatalogModel) => {
    handlePickModelRef.current(entry);
  }, []);

  const handlePickAccountImpl = (provider: Harness, accountId: string) => {
    const targetAccount = accountsForProvider(provider).find(
      (a) => a.id === accountId,
    );
    selectAccountForProvider(provider, accountId);
    if (targetAccount) setUsageOpen(false);
  };
  const handlePickAccountRef = useRef(handlePickAccountImpl);
  useLayoutEffect(() => {
    handlePickAccountRef.current = handlePickAccountImpl;
  });
  const handlePickAccount = useCallback(
    (provider: Harness, accountId: string) => {
      handlePickAccountRef.current(provider, accountId);
    },
    [],
  );

  const pickAccessRef = useRef(pickAccess);
  useLayoutEffect(() => {
    pickAccessRef.current = pickAccess;
  });
  const handleAccessChange = useCallback((next: RuntimeMode) => {
    if (next === "full-access") {
      void Haptics.notificationAsync(
        Haptics.NotificationFeedbackType.Warning,
      );
    } else {
      void Haptics.selectionAsync();
    }
    pickAccessRef.current(next);
    setDirty(true);
  }, []);

  // Filtered models for search, Saved tab, or active provider tab. An empty
  // search lists nothing: every provider's models at once (Pi and OpenCode
  // bring hundreds) would stall the sheet as it opens.
  const searchMatches = useMemo(() => {
    if (!catalog || !needle) return [];
    return catalog.models.filter((entry) => {
      const harnessLabel = harnessLabels[entry.harness] ?? "";
      return [entry.name, entry.id, entry.provider ?? "", harnessLabel].some(
        (field) => field.toLowerCase().includes(needle),
      );
    });
  }, [catalog, needle, harnessLabels]);

  const shownMatches = useMemo(
    () => searchMatches.slice(0, SEARCH_LIMIT),
    [searchMatches],
  );

  const modelById = useMemo(() => {
    const map = new Map<string, CatalogModel>();
    if (!catalog) return map;
    for (const entry of catalog.models) {
      map.set(entry.id, entry);
    }
    return map;
  }, [catalog]);

  const savedPinned = useMemo(
    () =>
      favorites
        .map((id) => modelById.get(id))
        .filter((m): m is CatalogModel => !!m),
    [favorites, modelById],
  );

  const savedRecents = useMemo(
    () =>
      recents
        .filter((id) => !favoriteSet.has(id))
        .map((id) => modelById.get(id))
        .filter((m): m is CatalogModel => !!m),
    [recents, favoriteSet, modelById],
  );

  const tabModels = useMemo(
    () =>
      catalog && activeTab !== "saved"
        ? catalog.models.filter((m) => m.harness === activeTab)
        : [],
    [catalog, activeTab],
  );

  const groupedTabModels = useMemo(
    () => groupModelsForDisplay(activeTab, tabModels),
    [activeTab, tabModels],
  );

  const listItems = useMemo<ModelListItem[]>(() => {
    if (!catalog) return [];
    if (searching) {
      if (!needle || searchMatches.length === 0) return [];
      const items: ModelListItem[] = [
        {
          kind: "heading",
          key: "search:heading",
          title: `${searchMatches.length} ${searchMatches.length === 1 ? "match" : "matches"} across providers`,
        },
        ...shownMatches.map((entry, idx) => ({
          kind: "model" as const,
          key: `search:${entry.id}`,
          entry,
          showLogo: true,
          harnessLabel: harnessLabels[entry.harness],
          showHairline: idx > 0,
        })),
      ];
      if (searchMatches.length > shownMatches.length) {
        items.push({
          kind: "searchMore",
          key: "search:more",
          shownCount: shownMatches.length,
        });
      }
      return items;
    }

    if (activeTab === "saved") {
      const items: ModelListItem[] = [];
      if (savedPinned.length > 0) {
        items.push({
          kind: "heading",
          key: "saved:pinned",
          title: "Pinned favorites",
        });
        savedPinned.forEach((entry, idx) => {
          items.push({
            kind: "model",
            key: `pinned:${entry.id}`,
            entry,
            showLogo: true,
            harnessLabel: harnessLabels[entry.harness],
            showHairline: idx > 0,
          });
        });
      }
      if (savedRecents.length > 0) {
        items.push({
          kind: "heading",
          key: "saved:recents",
          title: "Recently used",
        });
        savedRecents.forEach((entry, idx) => {
          items.push({
            kind: "model",
            key: `recent:${entry.id}`,
            entry,
            showLogo: true,
            harnessLabel: harnessLabels[entry.harness],
            showHairline: idx > 0,
          });
        });
      }
      return items;
    }

    if (tabModels.length === 0) return [];
    const items: ModelListItem[] = [];
    for (const group of groupedTabModels) {
      if (group.name) {
        items.push({
          kind: "heading",
          key: `group:${activeTab}:${group.name}`,
          title: group.name,
        });
      }
      group.models.forEach((entry, idx) => {
        items.push({
          kind: "model",
          key: `tab:${activeTab}:${entry.id}`,
          entry,
          showLogo: false,
          showHairline: idx > 0,
        });
      });
    }
    return items;
  }, [
    catalog,
    searching,
    needle,
    searchMatches.length,
    shownMatches,
    harnessLabels,
    activeTab,
    savedPinned,
    savedRecents,
    tabModels.length,
    groupedTabModels,
  ]);

  const selectedModelId = choice?.model;
  const defaultModelId = defaultModel?.pick.model;
  const hairlineColor = safeContentAlpha(scheme, 0.06);

  // Keep FlatList cell rendering completely decoupled from usageOpen and usage snapshots.
  const listExtraData = useMemo(
    () => ({
      selectedModelId,
      defaultModelId,
      favoriteSet,
      reducedMotion,
      hairlineColor,
    }),
    [selectedModelId, defaultModelId, favoriteSet, reducedMotion, hairlineColor],
  );

  const keyExtractor = useCallback((item: ModelListItem) => item.key, []);

  const renderListItem = useCallback(
    ({ item }: ListRenderItemInfo<ModelListItem>) => {
      if (item.kind === "heading") {
        return <Text style={styles.groupHeading}>{item.title}</Text>;
      }
      if (item.kind === "searchMore") {
        return (
          <Text style={[styles.muted, styles.searchMore]}>
            {`Showing the first ${item.shownCount}. Keep typing to narrow it down.`}
          </Text>
        );
      }
      return (
        <Fragment>
          {item.showHairline ? (
            <View
              style={[styles.rowHairline, { backgroundColor: hairlineColor }]}
            />
          ) : null}
          <ModelRow
            entry={item.entry}
            selected={item.entry.id === selectedModelId}
            isDefault={item.entry.id === defaultModelId}
            starred={favoriteSet.has(item.entry.id)}
            showLogo={item.showLogo}
            harnessLabel={item.harnessLabel}
            reducedMotion={reducedMotion}
            onSelect={onSelectModel}
            onToggleStar={toggleFavorite}
          />
        </Fragment>
      );
    },
    [
      selectedModelId,
      defaultModelId,
      favoriteSet,
      reducedMotion,
      hairlineColor,
      onSelectModel,
      toggleFavorite,
      styles,
    ],
  );

  // Loading / error state
  if (!catalog || !choice) {
    return (
      <SettingsPage>
        <View style={styles.loading}>
          {error ? (
            <Text style={styles.muted}>{error}</Text>
          ) : (
            <ActivityIndicator color={colors.muted} />
          )}
        </View>
      </SettingsPage>
    );
  }

  const activeHarnessInfo = catalog.harnesses.find(
    (h) => h.id === choice.harness,
  );
  const fastOn = fast ? settingValue(choice, fast.setting) === fast.on : false;
  const currentEffortValue = effort ? settingValue(choice, effort) : undefined;
  const activeRefreshing = !!(
    activeUsageProvider &&
    multiUsage.byProvider[activeUsageProvider]?.refreshing
  );

  // Passed as a React element (never an inline component function) so FlatList
  // reconciles Collapsible and UsageDeck in place instead of remounting them.
  const listHeader = !searching ? (
    <View style={styles.listHeader}>
      {/* Compact Quota Pill bar when rendered without the custom sheet header (e.g. Mono profile) */}
      {!showHeader && headerUsageSummary ? (
        <View style={styles.embeddedUsageHeader}>
          <Text style={styles.sectionHeading}>Usage &amp; Accounts</Text>
          <UsageHeaderPill
            summary={headerUsageSummary}
            open={usageOpen}
            onPress={handleToggleUsage}
          />
        </View>
      ) : null}

      {/* Expandable Slidable Multi-Provider Usage Deck */}
      {usageSlides.length > 0 && activeUsageProvider ? (
        <Collapsible open={usageOpen}>
          <View style={styles.usageDeckSlot}>
            <UsageDeck
              slides={usageSlides}
              activeProviderId={activeUsageProvider}
              initialProvider={initialUsageProvider}
              activeModelHarness={choice.harness}
              existingSession={!!sessionId}
              showRemaining={showRemaining}
              onChangeProvider={handleChangeUsageProvider}
              onPickAccount={handlePickAccount}
              onRefreshProvider={multiUsage.refresh}
              onBrowseProviderModels={handleBrowseProviderModels}
            />
          </View>
        </Collapsible>
      ) : null}

      {/* Pinned Active Model Command Deck (Inline Effort + Fast + Access + Other Settings) */}
      <View
        onStartShouldSetResponder={() => true}
        style={[
          styles.activeDeck,
          { borderColor: safeContentAlpha(scheme, 0.1) },
        ]}
      >
        {/* Row 1: Identity + Fast Mode Tactile Pill */}
        <View style={styles.deckIdentity}>
          <View
            style={[
              styles.deckLogoBox,
              {
                backgroundColor: safeContentAlpha(scheme, 0.06),
                borderColor: safeContentAlpha(scheme, 0.1),
              },
            ]}
          >
            <ProviderLogo harness={choice.harness} size={19} />
          </View>
          <View style={styles.deckNameCol}>
            <Text style={styles.deckModelName} numberOfLines={1}>
              {model?.name ?? choice.model}
            </Text>
            <Text style={styles.deckModelSub} numberOfLines={1}>
              {model?.provider
                ? `${model.provider} via ${shortHarnessLabel(choice.harness, activeHarnessInfo?.label ?? choice.harness)}`
                : (activeHarnessInfo?.label ?? choice.harness)}
            </Text>
          </View>
          {fast ? (
            <Pressable
              accessibilityRole="switch"
              accessibilityLabel="Fast mode"
              accessibilityState={{ checked: fastOn }}
              hitSlop={{ top: 7, bottom: 7, left: 6, right: 6 }}
              onPress={(event) => {
                event?.stopPropagation?.();
                void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                setSetting(fast.setting.id, fastOn ? fast.off : fast.on);
                setDirty(true);
              }}
              style={({ pressed }) => [
                styles.fastPill,
                {
                  backgroundColor: safeContentAlpha(scheme, 0.06),
                  borderColor: safeContentAlpha(scheme, 0.1),
                },
                fastOn && {
                  backgroundColor: withAlpha(colors.caution, 0.16),
                  borderColor: withAlpha(colors.caution, 0.4),
                },
                pressed && styles.pressedScale,
              ]}
            >
              <Icon
                name="automation"
                size={13}
                color={fastOn ? colors.caution : colors.muted}
              />
              <Text
                style={[
                  styles.fastPillLabel,
                  fastOn && { color: colors.caution },
                ]}
              >
                Fast
              </Text>
            </Pressable>
          ) : null}
        </View>

        {/* Row 2: Tactile Thermal Effort Scrubber */}
        {effort && currentEffortValue !== undefined ? (
          <EffortScrubber
            label={effort.label}
            options={effort.options}
            value={currentEffortValue}
            whisper={whisper}
            onChange={(next) => {
              setSetting(effort.id, next);
              setDirty(true);
            }}
          />
        ) : null}

        {/* Row 3: Compact Inline 4-Mode Access Control Strip */}
        {showAccess ? (
          <InlineAccessBar value={access} onChange={handleAccessChange} />
        ) : null}

        {/* Optional model-specific extra settings (compact inline chips) */}
        {others.map((setting) => {
          const currentVal = settingValue(choice, setting);
          return (
            <View key={setting.id} style={styles.otherSettingBlock}>
              <Text style={styles.otherSettingLabel}>{setting.label}</Text>
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={styles.otherChipsRow}
              >
                {setting.options.map((opt) => {
                  const selected = opt.value === currentVal;
                  return (
                    <Pressable
                      key={opt.value}
                      accessibilityRole="button"
                      accessibilityState={{ selected }}
                      onPress={() => {
                        if (selected) return;
                        void Haptics.selectionAsync();
                        setSetting(setting.id, opt.value);
                        setDirty(true);
                      }}
                      style={({ pressed }) => [
                        styles.otherChip,
                        selected && styles.otherChipSelected,
                        pressed && styles.pressedScale,
                      ]}
                    >
                      <Text
                        style={[
                          styles.otherChipLabel,
                          selected && styles.otherChipLabelSelected,
                        ]}
                      >
                        {opt.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </ScrollView>
            </View>
          );
        })}
      </View>

      {/* Horizontal Provider Rail (★ Saved + Providers) */}
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.providerRail}
      >
        {railTabs.map((tab) => {
          const active = activeTab === tab.id;
          const hasSelected = !tab.isSaved && tab.id === choice.harness;
          return (
            <Pressable
              key={tab.id}
              accessibilityRole="tab"
              accessibilityLabel={tab.fullLabel}
              accessibilityState={{ selected: active }}
              onPress={() => handleSelectTab(tab.id)}
              style={({ pressed }) => [
                styles.providerTab,
                {
                  backgroundColor: safeContentAlpha(scheme, 0.04),
                  borderColor: safeContentAlpha(scheme, 0.08),
                },
                active && styles.providerTabActive,
                pressed && styles.pressedScale,
              ]}
            >
              {tab.isSaved ? (
                <Icon
                  name="star"
                  size={14}
                  color={active ? colors.inverse : colors.caution}
                />
              ) : (
                <ProviderLogo
                  harness={tab.id as Harness}
                  size={15}
                  color={active ? colors.inverse : colors.content}
                />
              )}
              <Text
                style={[
                  styles.providerTabLabel,
                  active && styles.providerTabLabelActive,
                ]}
                numberOfLines={1}
              >
                {tab.label}
              </Text>
              {hasSelected ? (
                <View
                  style={[
                    styles.providerActiveDot,
                    {
                      backgroundColor: active
                        ? colors.inverse
                        : (colors.signalGreen ?? colors.accent),
                      opacity: active ? 0.55 : 1,
                    },
                  ]}
                />
              ) : null}
            </Pressable>
          );
        })}
      </ScrollView>
    </View>
  ) : null;

  const listEmpty = searching ? (
    !needle ? (
      <View style={styles.emptyBox}>
        <Text style={styles.muted}>
          {`Search ${catalog.models.length} ${catalog.models.length === 1 ? "model" : "models"} across providers.`}
        </Text>
      </View>
    ) : (
      <View style={styles.emptyBox}>
        <Text style={styles.muted}>No matching models.</Text>
        {showHeader && inlineQuery ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => setInlineQuery("")}
            style={styles.clearSearchBtn}
          >
            <Text style={styles.clearSearchLabel}>Clear search</Text>
          </Pressable>
        ) : null}
      </View>
    )
  ) : activeTab === "saved" ? (
    <View style={styles.emptyBox}>
      <Text style={styles.muted}>
        Star models to pin your go-to lineup here.
      </Text>
    </View>
  ) : (
    <View style={styles.emptyBox}>
      <Text style={styles.muted}>No models from this provider yet.</Text>
    </View>
  );

  const scrollBody = (
    <FlatList
      data={listItems}
      keyExtractor={keyExtractor}
      renderItem={renderListItem}
      extraData={listExtraData}
      ListHeaderComponent={listHeader}
      ListEmptyComponent={listEmpty}
      keyboardShouldPersistTaps="handled"
      showsVerticalScrollIndicator={false}
      initialNumToRender={16}
      maxToRenderPerBatch={12}
      windowSize={5}
      updateCellsBatchingPeriod={30}
      refreshControl={
        usageProviders.length > 0 && activeUsageProvider ? (
          <RefreshControl
            refreshing={activeRefreshing}
            onRefresh={() => multiUsage.refresh(activeUsageProvider)}
            tintColor={colors.muted}
            colors={[colors.muted]}
          />
        ) : undefined
      }
      contentContainerStyle={[
        styles.scrollContent,
        isWide && styles.wideContent,
        { paddingBottom: insets.bottom + 36 },
      ]}
    />
  );

  if (!showHeader) {
    return <View style={styles.fill}>{scrollBody}</View>;
  }

  return (
    <View style={styles.sheetRoot}>
      {/* Unified Inline Sheet Header (Model + Quota Ring Pill + Search + Done/Close) */}
      <View style={[styles.sheetHeader, isWide && styles.wideContent]}>
        {searchingInline ? (
          <>
            <View
              style={[
                styles.searchBar,
                {
                  backgroundColor: safeContentAlpha(scheme, 0.06),
                  borderColor: safeContentAlpha(scheme, 0.2),
                },
              ]}
            >
              <Icon name="search" size={15} color={colors.muted} />
              <TextInput
                ref={searchInputRef}
                value={inlineQuery}
                onChangeText={setInlineQuery}
                placeholder="Find across all providers…"
                placeholderTextColor={colors.muted}
                autoCapitalize="none"
                autoCorrect={false}
                returnKeyType="search"
                style={styles.searchInput}
              />
              {inlineQuery ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Clear search"
                  hitSlop={6}
                  onPress={() => setInlineQuery("")}
                  style={styles.searchClear}
                >
                  <Icon name="close" size={11} color={colors.muted} />
                </Pressable>
              ) : null}
            </View>
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                if (searchFocusTimer.current) {
                  clearTimeout(searchFocusTimer.current);
                  searchFocusTimer.current = null;
                }
                setSearchingInline(false);
                setInlineQuery("");
                void Haptics.selectionAsync();
              }}
              style={({ pressed }) => [
                styles.searchCancelBtn,
                pressed && styles.pressedOpacity,
              ]}
            >
              <Text style={styles.searchCancelLabel}>Cancel</Text>
            </Pressable>
          </>
        ) : (
          <>
            <Text style={styles.sheetTitle}>Model</Text>
            {headerUsageSummary ? (
              <UsageHeaderPill
                summary={headerUsageSummary}
                open={usageOpen}
                onPress={handleToggleUsage}
              />
            ) : null}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Find a model"
              hitSlop={6}
              onPress={() => {
                void Haptics.selectionAsync();
                setUsageOpen(false);
                setSearchingInline(true);
                if (searchFocusTimer.current) {
                  clearTimeout(searchFocusTimer.current);
                }
                searchFocusTimer.current = setTimeout(() => {
                  searchFocusTimer.current = null;
                  searchInputRef.current?.focus();
                }, 60);
              }}
              style={({ pressed }) => [
                styles.hdrCircleBtn,
                {
                  backgroundColor: safeContentAlpha(scheme, 0.06),
                  borderColor: safeContentAlpha(scheme, 0.1),
                },
                pressed && styles.pressedScale,
              ]}
            >
              <Icon name="search" size={15} color={colors.content} />
            </Pressable>
            {dirty ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Done"
                hitSlop={{ top: 6, bottom: 6, left: 4, right: 4 }}
                onPress={() => {
                  void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                  (onClose ?? (() => router.back()))();
                }}
                style={({ pressed }) => [
                  styles.hdrDoneBtn,
                  pressed && styles.pressedScale,
                ]}
              >
                <Text style={styles.hdrDoneLabel}>Done</Text>
              </Pressable>
            ) : (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Close"
                hitSlop={6}
                onPress={() => {
                  void Haptics.selectionAsync();
                  (onClose ?? (() => router.back()))();
                }}
                style={({ pressed }) => [
                  styles.hdrCircleBtn,
                  {
                    backgroundColor: safeContentAlpha(scheme, 0.06),
                    borderColor: safeContentAlpha(scheme, 0.1),
                  },
                  pressed && styles.pressedScale,
                ]}
              >
                <Icon name="close" size={15} color={colors.content} />
              </Pressable>
            )}
          </>
        )}
      </View>

      {scrollBody}
    </View>
  );
}

/** Inline 4-mode Access Control Bar with sliding spring thumb and live description line. */
const InlineAccessBar = memo(function InlineAccessBar({
  value,
  onChange,
}: {
  value: RuntimeMode;
  onChange: (next: RuntimeMode) => void;
}) {
  const colors = useColors();
  const scheme = useScheme();
  const styles = useStyles();
  const reducedMotion = useSafeReducedMotion();

  const selectedIndex = Math.max(
    0,
    ACCESS_MODES.findIndex((mode) => mode.id === value),
  );
  const activeMode = ACCESS_MODES[selectedIndex] ?? ACCESS_MODES[0];
  const isFull = activeMode.id === "full-access";

  const [barWidth, setBarWidth] = useState(0);
  const thumbX = useSharedValue(0);
  const innerWidth = Math.max(0, barWidth - 6);
  const segWidth = innerWidth > 0 ? (innerWidth - 9) / ACCESS_MODES.length : 0;

  useEffect(() => {
    if (segWidth <= 0) return;
    const target = selectedIndex * (segWidth + 3);
    if (reducedMotion) {
      thumbX.set(target);
    } else {
      thumbX.set(
        withSpring(target, {
          duration: 240,
          dampingRatio: 1.0,
          ...REDUCE_MOTION_OPT,
        }),
      );
    }
  }, [selectedIndex, segWidth, reducedMotion, thumbX]);

  const thumbStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: thumbX.get() }],
    opacity: segWidth > 0 ? 1 : 0,
  }));

  const strongInk = colors.inkStrong ?? colors.content;

  return (
    <View style={styles.accessSection}>
      <View
        onLayout={(event: LayoutChangeEvent) => {
          const w = event.nativeEvent.layout.width;
          if (w > 0 && Math.abs(w - barWidth) > 0.5) {
            setBarWidth(w);
            const sw = (w - 6 - 9) / ACCESS_MODES.length;
            thumbX.set(selectedIndex * (sw + 3));
          }
        }}
        style={[
          styles.accessBar,
          {
            backgroundColor:
              scheme === "dark" ? "#0A0C10" : colors.surfaceRaised,
            borderColor: safeContentAlpha(scheme, 0.1),
          },
        ]}
      >
        {segWidth > 0 ? (
          <Animated.View
            pointerEvents="none"
            style={[
              styles.accessThumb,
              {
                width: segWidth,
                backgroundColor:
                  scheme === "dark"
                    ? "rgba(255, 255, 255, 0.14)"
                    : colors.surface,
                borderColor:
                  scheme === "dark"
                    ? "rgba(255, 255, 255, 0.2)"
                    : safeContentAlpha(scheme, 0.14),
              },
              isFull && {
                backgroundColor: withAlpha(colors.caution, 0.18),
                borderColor: withAlpha(colors.caution, 0.45),
              },
              thumbStyle,
            ]}
          />
        ) : null}

        {ACCESS_MODES.map((mode) => {
          const selected = mode.id === value;
          const warm = mode.id === "full-access";
          const tint =
            selected && warm
              ? colors.caution
              : selected
                ? strongInk
                : colors.muted;
          return (
            <Pressable
              key={mode.id}
              accessibilityRole="button"
              accessibilityLabel={`Access: ${mode.label}`}
              accessibilityState={{ selected }}
              hitSlop={{ top: 8, bottom: 8, left: 2, right: 2 }}
              onPress={(event) => {
                event?.stopPropagation?.();
                if (!selected) onChange(mode.id);
              }}
              style={({ pressed }) => [
                styles.accessSeg,
                pressed && styles.pressedScale,
              ]}
            >
              <Icon name={mode.icon} size={11} color={tint} />
              <Text
                numberOfLines={1}
                style={[
                  styles.accessSegLabel,
                  { color: tint },
                  selected && styles.accessSegLabelActive,
                ]}
              >
                {ACCESS_SHORT_LABELS[mode.id]}
              </Text>
            </Pressable>
          );
        })}
      </View>
      <Text
        style={[styles.accessHint, isFull && { color: colors.caution }]}
        numberOfLines={2}
      >
        {activeMode.hint}
      </Text>
    </View>
  );
});

/** Crafted model list row with tactile press scale, capability meta, and spring star pin. */
const ModelRow = memo(function ModelRow({
  entry,
  selected,
  isDefault,
  starred,
  showLogo = false,
  harnessLabel,
  reducedMotion,
  onSelect,
  onToggleStar,
}: {
  entry: CatalogModel;
  selected: boolean;
  isDefault: boolean;
  starred: boolean;
  showLogo?: boolean;
  harnessLabel?: string;
  reducedMotion: boolean;
  onSelect: (entry: CatalogModel) => void;
  onToggleStar: (modelId: string) => void;
}) {
  const colors = useColors();
  const scheme = useScheme();
  const styles = useStyles();

  const rowScale = useSharedValue(1);
  const starScale = useSharedValue(1);

  const rowAnim = useAnimatedStyle(() => ({
    transform: [{ scale: rowScale.get() }],
  }));
  const starAnim = useAnimatedStyle(() => ({
    transform: [{ scale: starScale.get() }],
  }));

  const effort = effortSetting(entry);
  const fast = fastSetting(entry);
  const metaParts: string[] = [];
  if (entry.provider) metaParts.push(entry.provider);
  else if (showLogo && harnessLabel) metaParts.push(harnessLabel);
  if (effort) metaParts.push(`${effort.options.length} effort levels`);
  const strongInk = colors.inkStrong ?? colors.content;

  return (
    <Animated.View style={rowAnim}>
      <View
        style={[
          styles.modelRow,
          selected && {
            backgroundColor: safeContentAlpha(scheme, 0.08),
            borderColor: safeContentAlpha(scheme, 0.14),
          },
        ]}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={entry.name}
          accessibilityState={{ selected }}
          onPressIn={() => {
            rowScale.set(
              withTiming(0.985, {
                duration: 100,
                easing: EASE_OUT,
                ...REDUCE_MOTION_OPT,
              }),
            );
          }}
          onPressOut={() => {
            rowScale.set(
              withTiming(1, {
                duration: 140,
                easing: EASE_OUT,
                ...REDUCE_MOTION_OPT,
              }),
            );
          }}
          onPress={() => onSelect(entry)}
          style={styles.modelRowMainBtn}
        >
          {showLogo ? (
            <View
              style={[
                styles.modelRowLogo,
                { backgroundColor: safeContentAlpha(scheme, 0.06) },
              ]}
            >
              <ProviderLogo harness={entry.harness} size={14} />
            </View>
          ) : null}
          <View style={styles.rowText}>
            <View style={styles.rowTitle}>
              <Text
                style={[styles.rowLabel, selected && styles.rowLabelSelected]}
                numberOfLines={1}
              >
                {entry.name}
              </Text>
              {isDefault ? (
                <View
                  style={[
                    styles.badge,
                    { backgroundColor: safeContentAlpha(scheme, 0.08) },
                  ]}
                >
                  <Text style={styles.badgeLabel}>Default</Text>
                </View>
              ) : null}
            </View>
            {metaParts.length > 0 || fast ? (
              <View style={styles.rowMeta}>
                {fast ? (
                  <Icon name="automation" size={11} color={colors.caution} />
                ) : null}
                {metaParts.length > 0 ? (
                  <Text style={styles.rowHint} numberOfLines={1}>
                    {metaParts.join(" · ")}
                  </Text>
                ) : null}
              </View>
            ) : null}
          </View>
          {selected ? <Icon name="check" size={18} color={strongInk} /> : null}
        </Pressable>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${starred ? "Unpin" : "Pin"} ${entry.name}`}
          accessibilityState={{ selected: starred }}
          hitSlop={6}
          onPress={() => {
            if (starred) {
              void Haptics.selectionAsync();
            } else {
              void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
            }
            if (!reducedMotion) {
              starScale.set(
                withSequence(
                  withTiming(0.8, { duration: 70 }),
                  withSpring(1, {
                    duration: 240,
                    dampingRatio: 0.65,
                    ...REDUCE_MOTION_OPT,
                  }),
                ),
              );
            }
            onToggleStar(entry.id);
          }}
          style={styles.starBtn}
        >
          <Animated.View style={starAnim}>
            <Icon
              name="star"
              size={15}
              color={starred ? colors.caution : colors.faint}
            />
          </Animated.View>
        </Pressable>
      </View>
    </Animated.View>
  );
});

/** Splits Antigravity Gemini vs third-party models cleanly, mirroring desktop ModelPicker. */
function groupModelsForDisplay(
  tab: RailTab,
  models: CatalogModel[],
): { name: string; models: CatalogModel[] }[] {
  if (tab === "antigravity") {
    const gemini: CatalogModel[] = [];
    const thirdParty: CatalogModel[] = [];
    for (const entry of models) {
      const bare = entry.id.replace(/^antigravity:/, "");
      if (bare.startsWith("gemini-")) gemini.push(entry);
      else thirdParty.push(entry);
    }
    if (gemini.length > 0 && thirdParty.length > 0) {
      return [
        { name: "Gemini", models: gemini },
        { name: "Third-party", models: thirdParty },
      ];
    }
  }
  return [{ name: "", models }];
}

/**
 * Legacy/deep-linked Options screen (`/models/options` and Mono profile model options),
 * upgraded to use the tactile `EffortScrubber` so every options route shares the new craft.
 */
export function ModelOptions({
  projectId,
  sessionId,
}: {
  projectId: string | undefined;
  sessionId: string | undefined;
}) {
  const colors = useColors();
  const styles = useStyles();
  const { options } = useModelPicker(projectId, sessionId);
  return (
    <SettingsPage>
      <View style={styles.optionsBody}>
        {options.map((option) =>
          option.control === "slider" ? (
            <View key={option.id} style={[styles.card, styles.control]}>
              <EffortControl
                label={option.label}
                options={option.choices}
                value={option.value}
                onChange={option.onPick}
              />
              {option.description ? (
                <Text style={styles.rowHint}>{option.description}</Text>
              ) : null}
            </View>
          ) : option.control === "switch" ? (
            <View key={option.id} style={[styles.card, styles.control]}>
              <View style={styles.toggleRow}>
                <Icon name="automation" size={18} color={colors.content} />
                <View style={styles.rowText}>
                  <Text style={styles.rowLabel}>{option.label}</Text>
                  <Text style={styles.rowHint}>
                    {option.value === option.choices[1]?.value
                      ? option.choices[1]?.hint
                      : option.choices[0]?.hint}
                  </Text>
                </View>
                <Switch
                  value={option.value === option.choices[1]?.value}
                  onValueChange={(on) => {
                    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                    option.onPick(option.choices[on ? 1 : 0].value);
                  }}
                  trackColor={{ true: colors.accent }}
                />
              </View>
            </View>
          ) : (
            <View key={option.id} style={styles.block}>
              <Text style={styles.groupHeading}>{option.label}</Text>
              {option.description ? (
                <Text style={styles.pageNote}>{option.description}</Text>
              ) : null}
              <View style={styles.card}>
                {option.choices.map((entry, index) => {
                  const selected = entry.value === option.value;
                  const tone = entry.warm ? colors.caution : colors.content;
                  return (
                    <Fragment key={entry.value}>
                      {index > 0 ? <View style={styles.divider} /> : null}
                      <Pressable
                        accessibilityRole="button"
                        accessibilityState={{ selected }}
                        onPress={() => {
                          if (selected) return;
                          if (entry.warm) {
                            void Haptics.notificationAsync(
                              Haptics.NotificationFeedbackType.Warning,
                            );
                          } else {
                            void Haptics.selectionAsync();
                          }
                          option.onPick(entry.value);
                        }}
                        style={({ pressed }) => [
                          styles.legacyRow,
                          pressed && styles.pressedOpacity,
                        ]}
                      >
                        {entry.icon ? (
                          <Icon name={entry.icon} size={18} color={tone} />
                        ) : null}
                        <View style={styles.rowText}>
                          <Text
                            style={[
                              styles.rowLabel,
                              { color: tone },
                              selected && styles.rowLabelSelected,
                            ]}
                          >
                            {entry.label}
                          </Text>
                          {entry.hint ? (
                            <Text style={styles.rowHint}>{entry.hint}</Text>
                          ) : null}
                        </View>
                        {selected ? (
                          <Icon name="check" size={18} color={colors.accent} />
                        ) : null}
                      </Pressable>
                    </Fragment>
                  );
                })}
              </View>
            </View>
          ),
        )}
      </View>
    </SettingsPage>
  );
}

/** Exported EffortControl used by Settings → Providers → Models as well as ModelOptions. */
export function EffortControl({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: { value: string; label: string }[];
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <EffortScrubber
      label={label}
      options={options}
      value={value}
      onChange={onChange}
    />
  );
}

const useStyles = themedStyles((colors) => ({
  fill: {
    flex: 1,
  },
  sheetRoot: {
    flex: 1,
    backgroundColor: colors.drawer ?? colors.sheet,
  },
  wideContent: {
    maxWidth: WIDE_SHEET_MAX_WIDTH,
    alignSelf: "center",
    width: "100%",
  },
  sheetHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 16,
    paddingTop: Platform.OS === "android" ? 12 : 20,
    paddingBottom: 10,
    minHeight: 54,
  },
  sheetTitle: {
    color: colors.inkStrong ?? colors.content,
    fontSize: 18,
    fontWeight: "700",
    letterSpacing: -0.35,
    marginRight: "auto",
  },
  hdrCircleBtn: {
    width: 32,
    height: 32,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  hdrDoneBtn: {
    height: 32,
    paddingHorizontal: 14,
    borderRadius: radii?.pill ?? 999,
    backgroundColor: colors.accent,
    alignItems: "center",
    justifyContent: "center",
  },
  hdrDoneLabel: {
    color: colors.inverse,
    fontSize: 13,
    fontWeight: "600",
  },
  searchBar: {
    flex: 1,
    height: 36,
    borderRadius: radii?.row ?? 12,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 11,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  searchInput: {
    flex: 1,
    color: colors.content,
    fontSize: 15,
    paddingVertical: 0,
  },
  searchClear: {
    width: 18,
    height: 18,
    borderRadius: 9,
    backgroundColor: colors.fill,
    alignItems: "center",
    justifyContent: "center",
  },
  searchCancelBtn: {
    paddingHorizontal: 4,
    paddingVertical: 6,
  },
  searchCancelLabel: {
    color: colors.inkStrong ?? colors.content,
    fontSize: 15,
    fontWeight: "500",
  },
  scrollContent: {
    paddingHorizontal: 16,
    paddingTop: 4,
  },
  listHeader: {
    gap: 12,
    marginBottom: 12,
  },
  embeddedUsageHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 2,
  },
  sectionHeading: {
    color: colors.muted,
    fontSize: 11.5,
    fontWeight: "600",
    letterSpacing: 0.3,
    textTransform: "uppercase",
  },
  usageDeckSlot: {
    paddingBottom: 2,
  },
  activeDeck: {
    borderRadius: radii?.card ?? 20,
    borderCurve: "continuous",
    backgroundColor: colors.surface,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 13,
    gap: 12,
  },
  deckIdentity: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  deckLogoBox: {
    width: 34,
    height: 34,
    borderRadius: 10,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  deckNameCol: {
    flex: 1,
    gap: 1,
  },
  deckModelName: {
    color: colors.inkStrong ?? colors.content,
    fontSize: 15.5,
    fontWeight: "600",
    letterSpacing: -0.25,
  },
  deckModelSub: {
    color: colors.muted,
    fontSize: 12,
  },
  fastPill: {
    height: 30,
    paddingHorizontal: 10,
    borderRadius: radii?.pill ?? 999,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  fastPillLabel: {
    color: colors.muted,
    fontSize: 12.5,
    fontWeight: "600",
  },
  accessSection: {
    gap: 5,
  },
  accessBar: {
    position: "relative",
    flexDirection: "row",
    gap: 3,
    padding: 3,
    borderRadius: radii?.row ?? 12,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
  },
  accessThumb: {
    position: "absolute",
    top: 3,
    bottom: 3,
    left: 3,
    borderRadius: 9,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
  },
  accessSeg: {
    flex: 1,
    height: 29,
    borderRadius: 9,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 3,
    zIndex: 2,
    paddingHorizontal: 2,
  },
  accessSegLabel: {
    fontSize: 11,
    fontWeight: "500",
    letterSpacing: -0.2,
  },
  accessSegLabelActive: {
    fontWeight: "600",
  },
  accessHint: {
    color: colors.muted,
    fontSize: 11.5,
    lineHeight: 16,
    paddingHorizontal: 3,
  },
  otherSettingBlock: {
    gap: 6,
  },
  otherSettingLabel: {
    color: colors.muted,
    fontSize: 12,
    fontWeight: "600",
    paddingHorizontal: 2,
  },
  otherChipsRow: {
    gap: 6,
  },
  otherChip: {
    height: 30,
    paddingHorizontal: 11,
    borderRadius: 9,
    backgroundColor: colors.fill,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.stroke,
    alignItems: "center",
    justifyContent: "center",
  },
  otherChipSelected: {
    backgroundColor: colors.selection,
    borderColor: withAlpha(colors.content, 0.24),
  },
  otherChipLabel: {
    color: colors.muted,
    fontSize: 12.5,
    fontWeight: "500",
  },
  otherChipLabelSelected: {
    color: colors.inkStrong ?? colors.content,
    fontWeight: "600",
  },
  providerRail: {
    gap: 6,
    paddingVertical: 2,
  },
  providerTab: {
    height: 34,
    paddingHorizontal: 11,
    borderRadius: radii?.pill ?? 999,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  providerTabActive: {
    backgroundColor: colors.inkStrong ?? colors.content,
    borderColor: colors.inkStrong ?? colors.content,
  },
  providerTabLabel: {
    color: colors.muted,
    fontSize: 13,
    fontWeight: "500",
  },
  providerTabLabelActive: {
    color: colors.inverse,
    fontWeight: "600",
  },
  providerActiveDot: {
    width: 5,
    height: 5,
    borderRadius: 3,
  },
  rowHairline: {
    height: StyleSheet.hairlineWidth,
    marginHorizontal: 10,
  },
  groupHeading: {
    color: colors.muted,
    fontSize: 11.5,
    fontWeight: "600",
    letterSpacing: 0.3,
    textTransform: "uppercase",
    paddingHorizontal: 6,
    paddingTop: 10,
    paddingBottom: 4,
  },
  modelRow: {
    flexDirection: "row",
    alignItems: "center",
    borderRadius: radii?.row ?? 12,
    borderCurve: "continuous",
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: "transparent",
    paddingLeft: 10,
    paddingRight: 4,
  },
  modelRowMainBtn: {
    flex: 1,
    minHeight: 50,
    paddingVertical: 9,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  modelRowLogo: {
    width: 24,
    height: 24,
    borderRadius: 7,
    alignItems: "center",
    justifyContent: "center",
  },
  rowText: {
    flex: 1,
    gap: 2,
  },
  rowTitle: {
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
  },
  rowLabel: {
    color: colors.content,
    fontSize: 15,
    fontWeight: "500",
    flexShrink: 1,
  },
  rowLabelSelected: {
    color: colors.inkStrong ?? colors.content,
    fontWeight: "600",
  },
  rowMeta: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
  },
  rowHint: {
    color: colors.muted,
    fontSize: 12.5,
  },
  badge: {
    paddingHorizontal: 6,
    paddingVertical: 1.5,
    borderRadius: 5,
  },
  badgeLabel: {
    color: colors.muted,
    fontSize: 11,
    fontWeight: "600",
  },
  starBtn: {
    width: 36,
    height: 36,
    alignItems: "center",
    justifyContent: "center",
  },
  emptyBox: {
    paddingVertical: 32,
    alignItems: "center",
    gap: 10,
  },
  clearSearchBtn: {
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderRadius: radii?.pill ?? 999,
    backgroundColor: colors.fill,
  },
  clearSearchLabel: {
    color: colors.content,
    fontSize: 13,
    fontWeight: "500",
  },
  loading: {
    paddingTop: 40,
    alignItems: "center",
  },
  muted: {
    color: colors.muted,
    fontSize: 14.5,
    textAlign: "center",
  },
  searchMore: {
    paddingVertical: 14,
    paddingHorizontal: 20,
    fontSize: 13,
  },
  pressedScale: {
    opacity: 0.78,
    transform: [{ scale: 0.97 }],
  },
  pressedOpacity: {
    opacity: 0.55,
  },
  // Legacy ModelOptions styles
  optionsBody: {
    gap: 20,
  },
  block: {
    gap: 8,
  },
  pageNote: {
    color: colors.muted,
    fontSize: 14,
    paddingHorizontal: 4,
  },
  card: {
    paddingHorizontal: 12,
    borderRadius: radii?.card ?? 20,
    borderCurve: "continuous",
    backgroundColor: colors.surface,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.stroke,
  },
  control: {
    paddingVertical: 14,
    paddingHorizontal: 16,
    gap: 8,
  },
  toggleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  legacyRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    minHeight: 52,
    paddingHorizontal: 4,
    paddingVertical: 10,
  },
  divider: {
    height: StyleSheet.hairlineWidth,
    marginHorizontal: 4,
    backgroundColor: colors.hairline ?? colors.stroke,
  },
}));
