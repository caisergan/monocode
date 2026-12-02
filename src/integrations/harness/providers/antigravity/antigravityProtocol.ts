import { promptBlocks, type PromptContentBlock } from "../../../../features/sessions/model/attachments";
import type { AgentModel, ModelSetting, ModelSettingChoice } from "../../../../features/sessions/model/models";
import type { Attachment, RuntimeMode, ToolPreview, TurnMetrics } from "../../../../features/sessions/model/session";
import { normalizeTaskListStatus } from "../../../../features/sessions/model/taskList";
import {
  CUSTOM_OPTION_ID,
  isOtherOption,
  questionPromptTitle,
  type UserQuestion,
  type UserQuestionOption,
  type UserQuestionReply,
} from "../../../../features/sessions/model/userQuestion";
import type {
  AppMcpServerSpec,
  ApprovalReply,
  HarnessEvent,
} from "../../core/types";
import {
  composeToolTitle,
  extractSearchQuery,
  extractShellCommand,
  extractSkillName,
  extractToolPreview,
} from "../../core/preview";
import { acpAgentInfo } from "../../core/acpSubagents";

export type AntigravityModeId = "default" | "accept-edits" | "auto" | "plan";

export type AntigravityPermissionRequest = {
  title: string;
  kind?: string;
  callId?: string;
  preview?: ToolPreview;
  optionIds: string[];
  optionKinds: Record<string, string>;
};

export type AntigravityElicitationRequest = {
  title: string;
  callId?: string;
  questions: UserQuestion[];
  otherKeys: Record<string, string>;
};

export type AntigravityElicitationResponse =
  | { action: "accept"; content: Record<string, string | string[]> }
  | { action: "decline" }
  | { action: "cancel" };

export type SessionConfigOption = {
  id: string;
  category?: string;
  type?: string;
  currentValue?: string | boolean;
  /** Select values the option advertises, when it lists them. */
  choices?: string[];
};

export type AcpMcpServer = {
  name: string;
  command: string;
  args: string[];
  env: Array<{ name: string; value: string }>;
};

export function acpMcpServers(spec?: AppMcpServerSpec): AcpMcpServer[] {
  if (!spec) return [];
  return [
    {
      name: spec.name,
      command: spec.command,
      args: [...spec.args],
      env: Object.entries(spec.env).map(([name, value]) => ({ name, value })),
    },
  ];
}

export function appMcpKey(spec?: AppMcpServerSpec): string {
  if (!spec) return "";
  return JSON.stringify([
    spec.name,
    spec.command,
    spec.args,
    Object.entries(spec.env).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  ]);
}

export function antigravityPromptBlocks(
  text: string,
  attachments: Attachment[] = [],
): PromptContentBlock[] {
  return promptBlocks(text, attachments);
}

export function readAvailableModes(raw: unknown): string[] | undefined {
  const rec = asRecord(raw);
  const modes = rec?.availableModes;
  if (!Array.isArray(modes)) return undefined;
  const ids: string[] = [];
  for (const item of modes) {
    const id = stringField(asRecord(item) ?? {}, "id");
    if (id && !ids.includes(id)) ids.push(id);
  }
  return ids.length > 0 ? ids : undefined;
}

export function antigravityFullAccessFallbackMode(
  availableModes?: readonly string[],
): AntigravityModeId {
  if (
    availableModes &&
    availableModes.length > 0 &&
    !availableModes.includes("accept-edits") &&
    availableModes.includes("default")
  ) {
    return "default";
  }
  return "accept-edits";
}

export function antigravityModeId(
  runtimeMode: RuntimeMode,
  planning = false,
  availableModes?: readonly string[],
): AntigravityModeId {
  // The client still denies non-read permissions while planning or read-only.
  if (planning || runtimeMode === "read-only") return "plan";
  if (runtimeMode === "full-access") {
    // No mode skips every prompt: full access prefers auto and approves the
    // rest. When auto is unavailable (e.g. Windows 10 without the OS terminal
    // sandbox), fall back to accept-edits/default — full access still
    // auto-approves every permission prompt on the client side.
    if (
      availableModes &&
      availableModes.length > 0 &&
      !availableModes.includes("auto")
    ) {
      return antigravityFullAccessFallbackMode(availableModes);
    }
    return "auto";
  }
  if (runtimeMode === "auto") return "auto";
  if (runtimeMode === "auto-accept-edits") return "accept-edits";
  return "default";
}

export function autoPermissionOption(
  runtimeMode: RuntimeMode,
  kind: string | undefined,
  optionIds: string[],
  optionKinds: Record<string, string> = {},
): string | null {
  if (
    runtimeMode !== "full-access" &&
    !(runtimeMode === "auto-accept-edits" && kind === "edit")
  ) return null;
  return permissionOptionId("allow", optionIds, optionKinds);
}

/** ACP option IDs are opaque; prefer the advertised semantic kind. */
export function permissionOptionId(
  decision: ApprovalReply,
  optionIds: string[],
  optionKinds: Record<string, string> = {},
): string | null {
  const kinds = decision === "session"
    ? ["allow_always", "allow_once"]
    : decision === "allow"
      ? ["allow_once", "allow_always"]
      : ["reject_once", "reject_always"];
  for (const kind of kinds) {
    const id = optionIds.find((id) => optionKinds[id] === kind);
    if (id) return id;
  }
  return pickOption(optionIds, decision === "session"
    ? ["allow-always", "allow_always", "allow-once", "allow_once", "allow"]
    : decision === "allow"
      ? ["allow-once", "allow_once", "allow-always", "allow_always", "allow"]
      : ["reject-once", "reject_once", "reject-always", "reject_always", "reject", "deny"]);
}

/** Whether the request offers an "always allow" option. */
export function permissionCanRemember(
  optionIds: string[],
  optionKinds: Record<string, string> = {},
): boolean {
  return optionIds.some(
    (id) =>
      optionKinds[id] === "allow_always" ||
      id === "allow-always" ||
      id === "allow_always",
  );
}

export function permissionRequestFromAcp(
  params: unknown,
): AntigravityPermissionRequest {
  const rec = asRecord(params);
  const subject = asRecord(rec?.subject);
  const tool =
    asRecord(rec?.toolCall) ??
    asRecord(rec?.tool_call) ??
    asRecord(subject?.toolCall) ??
    asRecord(subject) ??
    rec ??
    {};
  const command = stringField(subject ?? {}, "command");
  const kind = stringField(tool, "kind") ?? stringField(subject ?? {}, "kind");
  const preview = extractToolPreview(tool, tool);
  const label =
    toolLabel(tool) ??
    command ??
    stringField(rec ?? {}, "title");
  const title =
    composeToolTitle({
      kind,
      title: label,
      command: command ?? extractShellCommand(tool),
      skill: extractSkillName(tool),
      path: preview?.path,
      query: preview?.query ?? extractSearchQuery(tool),
      previewKind: preview?.kind,
    }) || "Permission";
  const options = Array.isArray(rec?.options) ? rec.options : [];
  const optionIds = options
    .map((item) => asRecord(item)?.optionId ?? asRecord(item)?.option_id)
    .filter((value): value is string => typeof value === "string");
  const optionKinds: Record<string, string> = {};
  for (const item of options) {
    const option = asRecord(item);
    const id = option?.optionId ?? option?.option_id;
    if (typeof id === "string" && typeof option?.kind === "string") {
      optionKinds[id] = option.kind;
    }
  }

  return {
    title,
    kind,
    callId:
      stringField(tool, "toolCallId") ??
      stringField(tool, "tool_call_id") ??
      stringField(rec ?? {}, "toolCallId") ??
      stringField(subject ?? {}, "toolCallId"),
    preview,
    optionIds,
    optionKinds,
  };
}

const QUESTION_KEY_RE = /^q([1-9]\d*)$/;

function isQuestionProperty(
  prop: Record<string, unknown> | null,
): prop is Record<string, unknown> {
  return prop !== null && (prop.type === "string" || prop.type === "array");
}

function isOtherProperty(
  prop: Record<string, unknown> | null,
): prop is Record<string, unknown> {
  return prop !== null && (prop.type === undefined || prop.type === "string");
}

export function elicitationRequestFromAcp(
  params: unknown,
): AntigravityElicitationRequest | null {
  const rec = asRecord(params);
  if (!rec || rec.mode !== "form") return null;
  const schema = asRecord(rec.requestedSchema);
  const properties = asRecord(schema?.properties);
  if (!properties) return null;

  const numbered: Array<{ key: string; index: number }> = [];
  const otherProps: string[] = [];

  for (const key of Object.keys(properties)) {
    const prop = asRecord(properties[key]);
    if (!isQuestionProperty(prop)) continue;
    const match = QUESTION_KEY_RE.exec(key);
    if (match) {
      numbered.push({ key, index: Number(match[1]) });
      continue;
    }
    if (key.endsWith("_other")) {
      const base = key.slice(0, -"_other".length);
      if (
        base.length > 0 &&
        isQuestionProperty(asRecord(properties[base])) &&
        isOtherProperty(prop)
      ) {
        continue;
      }
    }
    otherProps.push(key);
  }

  numbered.sort((a, b) => a.index - b.index);
  otherProps.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const orderedKeys = [...numbered.map((entry) => entry.key), ...otherProps];
  if (orderedKeys.length === 0) return null;

  const message = trimmedString(rec.message);
  const singleQuestion = orderedKeys.length === 1;
  const questions: UserQuestion[] = [];
  const otherKeys: Record<string, string> = {};

  for (const key of orderedKeys) {
    const prop = asRecord(properties[key]);
    if (!isQuestionProperty(prop)) continue;
    const multiSelect = prop.type === "array";
    const options = multiSelect
      ? elicitationOptionsFromArray(prop)
      : elicitationOptionsFromString(prop);
    const candidateOther = `${key}_other`;
    const otherSchema = asRecord(properties[candidateOther]);
    const otherKey = isOtherProperty(otherSchema) ? candidateOther : undefined;
    if (otherKey) otherKeys[key] = otherKey;
    const prompt =
      trimmedString(prop.title) ??
      trimmedString(prop.description) ??
      (singleQuestion ? message : undefined) ??
      key;
    questions.push({
      id: key,
      prompt,
      multiSelect,
      allowCustom: Boolean(otherKey) || options.length === 0,
      options,
    });
  }

  if (questions.length === 0) return null;

  const callId =
    trimmedString(rec.toolCallId) ?? trimmedString(rec.tool_call_id);
  const title = message ?? questionPromptTitle(questions);

  return {
    title,
    ...(callId ? { callId } : {}),
    questions,
    otherKeys,
  };
}

export function elicitationResponseFromReply(
  reply: UserQuestionReply,
  questions: UserQuestion[],
  otherKeys: Record<string, string> = {},
): AntigravityElicitationResponse {
  if (reply.kind !== "answered") {
    return { action: "decline" };
  }
  const content: Record<string, string | string[]> = {};
  for (const question of questions) {
    const custom = reply.custom?.[question.id]?.trim() ?? "";
    const seen = new Set<string>();
    const selected: string[] = [];
    for (const id of reply.answers[question.id] ?? []) {
      if (seen.has(id) || id === CUSTOM_OPTION_ID) {
        continue;
      }
      const option = question.options.find((item) => item.id === id);
      if (!option) continue;
      if (isOtherOption(option) && question.allowCustom && Boolean(custom)) {
        continue;
      }
      seen.add(id);
      selected.push(id);
    }
    if (question.options.length === 0) {
      if (custom) {
        content[question.id] = question.multiSelect ? [custom] : custom;
      }
    } else {
      if (selected.length > 0) {
        content[question.id] = question.multiSelect ? selected : selected[0];
      }
      if (custom && question.allowCustom) {
        content[otherKeys[question.id] ?? `${question.id}_other`] = custom;
      }
    }
  }
  if (Object.keys(content).length === 0) {
    return { action: "decline" };
  }
  return { action: "accept", content };
}

function elicitationOptionsFromString(
  prop: Record<string, unknown>,
): UserQuestionOption[] {
  const fromOneOf = optionsFromConstSchema(prop.oneOf);
  if (fromOneOf.length > 0) return fromOneOf;
  const fromAnyOf = optionsFromConstSchema(prop.anyOf);
  if (fromAnyOf.length > 0) return fromAnyOf;
  return optionsFromEnum(prop.enum);
}

function elicitationOptionsFromArray(
  prop: Record<string, unknown>,
): UserQuestionOption[] {
  const items = asRecord(prop.items);
  if (!items) return [];
  const fromAnyOf = optionsFromConstSchema(items.anyOf);
  if (fromAnyOf.length > 0) return fromAnyOf;
  const fromOneOf = optionsFromConstSchema(items.oneOf);
  if (fromOneOf.length > 0) return fromOneOf;
  return optionsFromEnum(items.enum);
}

function optionsFromConstSchema(raw: unknown): UserQuestionOption[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const options: UserQuestionOption[] = [];
  for (const item of raw) {
    const rec = asRecord(item);
    if (!rec || typeof rec.const !== "string" || !rec.const.trim()) continue;
    const id = rec.const;
    if (seen.has(id)) continue;
    seen.add(id);
    const label = trimmedString(rec.title) ?? id.trim();
    const description = trimmedString(rec.description);
    options.push({
      id,
      label,
      ...(description ? { description } : {}),
    });
  }
  return options;
}

function optionsFromEnum(raw: unknown): UserQuestionOption[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const options: UserQuestionOption[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !item.trim()) continue;
    if (seen.has(item)) continue;
    seen.add(item);
    options.push({ id: item, label: item.trim() });
  }
  return options;
}

function trimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

export function eventsFromAcpUpdate(params: unknown): HarnessEvent[] {
  const rec = asRecord(params);
  const update = asRecord(rec?.update) ?? rec;
  if (!update) return [];
  const kind = String(
    update.sessionUpdate ?? update.session_update ?? update.type ?? "",
  );

  if (kind === "agent_message_chunk" || kind === "agent_message") {
    const text = textFromContent(
      update.content ?? update.text,
      kind === "agent_message" ? "\n" : "",
    );
    return text ? [{ type: "message.delta", text }] : [];
  }

  if (kind === "agent_thought_chunk" || kind === "agent_thought") {
    const text = textFromContent(
      update.content ?? update.text,
      kind === "agent_thought" ? "\n" : "",
    );
    return text ? [{ type: "reasoning.delta", text }] : [];
  }

  if (
    kind === "tool_call" ||
    kind === "tool_call_update" ||
    kind === "tool_call_content_chunk"
  ) {
    const tool =
      asRecord(update.toolCall) ?? asRecord(update.tool_call) ?? update;
    const callId = String(
      tool.toolCallId ??
        tool.tool_call_id ??
        update.toolCallId ??
        update.tool_call_id ??
        "",
    );
    if (!callId) return [];
    const status = stringField(update, "status") ?? stringField(tool, "status");
    const rawToolKind = stringField(update, "kind") ?? stringField(tool, "kind");
    const rawToolName = (
      stringField(tool, "name") ??
      stringField(update, "name") ??
      ""
    )
      .trim()
      .toLowerCase();
    const command = extractShellCommand(
      update.rawInput,
      tool.rawInput,
      update.raw_input,
      tool.raw_input,
      update.input,
      tool.input,
      update,
    );
    const toolKind =
      rawToolKind && rawToolKind !== "other"
        ? rawToolKind
        : command || rawToolName === "run_command"
          ? "execute"
          : rawToolKind;
    const preview = extractToolPreview(update, tool);
    const title =
      composeToolTitle({
        kind: toolKind,
        title: toolLabel(update) ?? toolLabel(tool),
        command,
        skill: extractSkillName(
          update.rawInput,
          tool.rawInput,
          update.raw_input,
          tool.raw_input,
          update.input,
          tool.input,
          update,
        ),
        path: preview?.path,
        query:
          preview?.query ??
          extractSearchQuery(
            update.rawInput ??
              tool.rawInput ??
              update.raw_input ??
              tool.raw_input ??
              update.input ??
              tool.input,
          ),
        previewKind: preview?.kind,
      }) ||
      toolLabel(update) ||
      toolLabel(tool);
    return [
      {
        type: "tool.updated",
        callId,
        title,
        kind: toolKind,
        status,
        detail: toolDetail(update, tool),
        preview,
        ...acpAgentInfo(update, tool, toolKind, title),
      },
    ];
  }

  if (kind === "plan" || kind === "current_plan") {
    const event = planEvent(update);
    return event ? [event] : [];
  }

  return usageFromUpdate(update);
}

/** The model to run: the requested one when set, else the session's current or first choice. */
export function antigravityModelChoice(
  requested: string,
  option: SessionConfigOption | undefined,
): string | undefined {
  const trimmed = requested.trim();
  if (trimmed) return trimmed;
  const current =
    typeof option?.currentValue === "string" ? option.currentValue.trim() : "";
  if (current) return current;
  return option?.choices?.[0];
}

const EFFORT_ORDER = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
] as const;

const EFFORT_LABELS: Record<(typeof EFFORT_ORDER)[number], string> = {
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
  ultra: "Ultra",
};

const EFFORT_KEYS = new Set([
  "effort",
  "reasoning",
  "reasoningeffort",
  "reasoning_effort",
  "thought_level",
  "thinking_level",
]);

export function isAntigravityEffortKey(key: string): boolean {
  return EFFORT_KEYS.has(key.trim().toLowerCase());
}

export function nearestAntigravityEffort(
  value: string,
  choices: string[],
): string | undefined {
  const needle = value.trim().toLowerCase();
  const exact = choices.find((choice) => choice.toLowerCase() === needle);
  if (exact) return exact;
  const requested = EFFORT_ORDER.indexOf(
    needle as (typeof EFFORT_ORDER)[number],
  );
  if (requested < 0) return undefined;
  let best: { distance: number; choice: string } | undefined;
  for (let i = 0; i < EFFORT_ORDER.length; i++) {
    const level = EFFORT_ORDER[i];
    const matched = choices.find((choice) => choice.toLowerCase() === level);
    if (!matched) continue;
    const distance = Math.abs(i - requested);
    if (!best || distance < best.distance) {
      best = { distance, choice: matched };
    }
  }
  return best?.choice;
}

export function modelsFromSessionNew(raw: unknown): AgentModel[] {
  const rec = asRecord(raw);
  const options = Array.isArray(rec?.configOptions) ? rec.configOptions : [];
  const modelId = extractModelConfigId(readConfigOptions(options));
  const modelOption = options.map(asRecord).find((item) => item?.id === modelId);
  const choices = configChoices(modelOption?.options);
  const settings: ModelSetting[] = [];
  let sessionThoughtCurrent = "";
  for (const item of options) {
    const option = asRecord(item);
    if (option?.category !== "thought_level") continue;
    sessionThoughtCurrent = String(option.currentValue ?? "");
    // agy calls xhigh "Extra"; every other surface says "Extra High".
    const values = configChoices(option.options).map((choice) => ({
      value: choice.value,
      label: EFFORT_LABELS[choice.value as keyof typeof EFFORT_LABELS] ?? choice.label,
    }));
    if (values.length < 2) continue;
    settings.push({
      id: "effort",
      label: "Effort",
      kind: "select",
      value: values.some((choice) => choice.value === sessionThoughtCurrent)
        ? sessionThoughtCurrent : values[0].value,
      options: values,
    });
  }
  const legacy = asRecord(rec?.models);
  const available = Array.isArray(legacy?.availableModels)
    ? legacy.availableModels : [];
  const availableIds = available.flatMap((item) => {
    const model = asRecord(item);
    const value =
      stringField(model ?? {}, "modelId") ??
      stringField(model ?? {}, "id") ??
      stringField(model ?? {}, "value");
    return value ? [value] : [];
  });
  const models = choices.length > 0 ? choices : available.flatMap((item) => {
    const model = asRecord(item);
    const value = stringField(model ?? {}, "modelId");
    return value ? [{ value, label: String(model?.name ?? value) }] : [];
  });
  const narrowFromAvailable = choices.length > 0 && availableIds.length > 0;
  const baseIds = new Set(models.map(({ value }) => value));
  return [...new Map(models.map(({ value, label }) => {
    let modelSettings = settings;
    if (narrowFromAvailable) {
      const variants: string[] = [];
      let exact = false;
      for (const avail of availableIds) {
        if (avail === value) {
          exact = true;
        } else if (!baseIds.has(avail) && avail.startsWith(`${value}-`)) {
          const suffix = avail.slice(value.length + 1);
          if (
            EFFORT_ORDER.includes(suffix as (typeof EFFORT_ORDER)[number]) &&
            !variants.includes(suffix)
          ) {
            variants.push(suffix);
          }
        }
      }
      if (variants.length >= 2) {
        const ordered = EFFORT_ORDER.filter((level) => variants.includes(level));
        const current =
          (sessionThoughtCurrent && nearestAntigravityEffort(sessionThoughtCurrent, ordered)) ||
          variants[0];
        modelSettings = [{
          id: "effort",
          label: "Effort",
          kind: "select",
          value: current,
          options: ordered.map((level) => ({
            value: level,
            label: EFFORT_LABELS[level],
          })),
        }];
      } else if (exact || variants.length === 1) {
        modelSettings = [];
      }
    }
    return [value, {
      id: `antigravity:${value}`,
      harness: "antigravity" as const,
      name: label,
      nativeId: value,
      ...(modelSettings.length > 0 ? { settings: modelSettings } : {}),
    }];
  })).values()];
}

function configChoices(raw: unknown): ModelSettingChoice[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item) => {
    const rec = asRecord(item);
    if (Array.isArray(rec?.options)) return configChoices(rec.options);
    const value = stringField(rec ?? {}, "value");
    return value ? [{ value, label: String(rec?.name ?? rec?.label ?? value) }] : [];
  });
}

export function readConfigOptions(raw: unknown): SessionConfigOption[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item) => {
    const rec = asRecord(item);
    const id = String(rec?.id ?? rec?.configId ?? "").trim();
    if (!id) return [];
    const choices = configChoices(rec?.options).map((choice) => choice.value);
    return [
      {
        id,
        category: typeof rec?.category === "string" ? rec.category : undefined,
        type: typeof rec?.type === "string" ? rec.type : undefined,
        currentValue:
          typeof rec?.currentValue === "string" ||
          typeof rec?.currentValue === "boolean"
            ? rec.currentValue
            : undefined,
        ...(choices.length > 0 ? { choices } : {}),
      },
    ];
  });
}

export function extractModelConfigId(
  options: SessionConfigOption[],
): string {
  // A model selector is never a boolean option — a boolean typed "model" would
  // coerce any model id to false in set_config_option.
  const isSelectable = (option: SessionConfigOption) =>
    option.type !== "boolean";
  const exact = options.find(
    (option) => option.id === "model" && isSelectable(option),
  );
  if (exact) return exact.id;
  // A provider selector is not the model picker.
  const model = options.find(
    (option) =>
      option.category === "model" &&
      option.id !== "provider" &&
      isSelectable(option),
  );
  return model?.id ?? "model";
}

export function resolveSettingConfigId(
  options: SessionConfigOption[],
  settingId: string,
): string | undefined {
  const needle = settingId.trim().toLowerCase();
  const exact = options.find((option) => option.id.toLowerCase() === needle);
  if (exact) return exact.id;
  if (isAntigravityEffortKey(needle)) {
    return options.find(
      (option) =>
        option.type !== "boolean" &&
        (isAntigravityEffortKey(option.id) ||
          option.category === "thought_level"),
    )?.id;
  }
  if (needle === "fast" || needle === "fastmode" || needle === "fast_mode") {
    return options.find(
      (option) =>
        option.id === "fast" ||
        option.id === "fast_mode" ||
        option.id.toLowerCase().includes("fast"),
    )?.id;
  }
  return undefined;
}

export function sessionIdFromResult(result: unknown): string | undefined {
  const rec = asRecord(result);
  const id = rec?.sessionId ?? rec?.session_id ?? rec?.id;
  return typeof id === "string" && id.trim() ? id.trim() : undefined;
}


function extractUsageRecord(
  rec: Record<string, unknown>,
): Record<string, unknown> | null {
  return (
    asRecord(rec.usage) ??
    asRecord(rec.tokenUsage) ??
    asRecord(rec.token_usage) ??
    (hasUsageFields(rec) ? rec : null)
  );
}

export function usageMetricsFromRecord(
  usage: Record<string, unknown>,
): TurnMetrics | null {
  const inputTokens =
    numberField(usage, "inputTokens") ?? numberField(usage, "input_tokens");
  const thoughtTokens =
    numberField(usage, "thoughtTokens") ?? numberField(usage, "thought_tokens");
  // ACP outputTokens already includes thoughtTokens; fall back to
  // thoughtTokens only when outputTokens itself was omitted.
  const outputTokens =
    numberField(usage, "outputTokens") ??
    numberField(usage, "output_tokens") ??
    thoughtTokens;
  const cacheReadTokens =
    numberField(usage, "cachedReadTokens") ??
    numberField(usage, "cached_read_tokens") ??
    numberField(usage, "cacheReadTokens") ??
    numberField(usage, "cache_read_input_tokens");
  const cacheWriteTokens =
    numberField(usage, "cachedWriteTokens") ??
    numberField(usage, "cached_write_tokens") ??
    numberField(usage, "cacheWriteTokens") ??
    numberField(usage, "cache_creation_input_tokens");
  const cacheReported = cacheReadTokens != null || cacheWriteTokens != null;
  if (
    inputTokens == null &&
    outputTokens == null &&
    cacheReadTokens == null &&
    cacheWriteTokens == null
  ) {
    return null;
  }
  const cacheableInput =
    (inputTokens ?? 0) + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0);
  return {
    ...(inputTokens != null ? { inputTokens } : {}),
    ...(outputTokens != null ? { outputTokens } : {}),
    ...(cacheReadTokens != null ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens != null ? { cacheWriteTokens } : {}),
    ...(cacheReported && cacheableInput > 0
      ? { cacheHitPercent: ((cacheReadTokens ?? 0) / cacheableInput) * 100 }
      : {}),
  };
}

export function turnMetricsFromPromptResult(
  result: unknown,
): TurnMetrics | null {
  const rec = asRecord(result);
  if (!rec) return null;
  const usage = extractUsageRecord(rec);
  return usage ? usageMetricsFromRecord(usage) : null;
}

function addOptional(
  a: number | undefined,
  b: number | undefined,
): number | undefined {
  if (a == null) return b;
  if (b == null) return a;
  return a + b;
}

/**
 * Sum disjoint per-segment `session/prompt` usage across an initial prompt and
 * any mid-turn steer continuations, recomputing `cacheHitPercent` from the
 * summed totals whenever any segment reported cache fields.
 */
export function accumulateTurnMetrics(
  total: TurnMetrics | null | undefined,
  segment: TurnMetrics | null | undefined,
): TurnMetrics | null {
  if (!segment) return total ?? null;
  const inputTokens = addOptional(total?.inputTokens, segment.inputTokens);
  const outputTokens = addOptional(total?.outputTokens, segment.outputTokens);
  const cacheReadTokens = addOptional(
    total?.cacheReadTokens,
    segment.cacheReadTokens,
  );
  const cacheWriteTokens = addOptional(
    total?.cacheWriteTokens,
    segment.cacheWriteTokens,
  );
  const cacheTtlSeconds = segment.cacheTtlSeconds ?? total?.cacheTtlSeconds;
  const cacheReported = cacheReadTokens != null || cacheWriteTokens != null;
  const cacheableInput =
    (inputTokens ?? 0) + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0);
  if (
    inputTokens == null &&
    outputTokens == null &&
    cacheReadTokens == null &&
    cacheWriteTokens == null &&
    cacheTtlSeconds == null &&
    segment.cacheHitPercent == null
  ) {
    return total ?? null;
  }
  return {
    ...(inputTokens != null ? { inputTokens } : {}),
    ...(outputTokens != null ? { outputTokens } : {}),
    ...(cacheReadTokens != null ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens != null ? { cacheWriteTokens } : {}),
    ...(cacheReported && cacheableInput > 0
      ? { cacheHitPercent: ((cacheReadTokens ?? 0) / cacheableInput) * 100 }
      : !total && segment.cacheHitPercent != null
        ? { cacheHitPercent: segment.cacheHitPercent }
        : {}),
    ...(cacheTtlSeconds != null ? { cacheTtlSeconds } : {}),
  };
}

function usageFromUpdate(update: Record<string, unknown>): HarnessEvent[] {
  const usage = extractUsageRecord(update);
  if (!usage) return [];
  const metrics = usageMetricsFromRecord(usage);
  const derivedUsed =
    metrics &&
    (metrics.inputTokens != null ||
      metrics.outputTokens != null ||
      metrics.cacheReadTokens != null ||
      metrics.cacheWriteTokens != null)
      ? (metrics.inputTokens ?? 0) +
        (metrics.outputTokens ?? 0) +
        (metrics.cacheReadTokens ?? 0) +
        (metrics.cacheWriteTokens ?? 0)
      : undefined;
  const used =
    numberField(usage, "used") ??
    numberField(usage, "usedTokens") ??
    numberField(usage, "used_tokens") ??
    numberField(usage, "totalTokens") ??
    numberField(usage, "total_tokens") ??
    derivedUsed;
  const window =
    numberField(usage, "window") ??
    numberField(usage, "size") ??
    numberField(usage, "contextWindow") ??
    numberField(usage, "context_window") ??
    numberField(usage, "maxTokens") ??
    numberField(usage, "max_tokens");
  const events: HarnessEvent[] = [];
  if (used != null || window != null) {
    events.push({
      type: "context",
      ...(used != null ? { used } : {}),
      ...(window != null ? { window } : {}),
    });
  }
  if (metrics) {
    events.push({ type: "turn.metrics", ...metrics });
  }
  return events;
}

function hasUsageFields(rec: Record<string, unknown>): boolean {
  return [
    "used",
    "usedTokens",
    "used_tokens",
    "totalTokens",
    "total_tokens",
    "inputTokens",
    "input_tokens",
    "outputTokens",
    "output_tokens",
    "thoughtTokens",
    "thought_tokens",
    "cachedReadTokens",
    "cached_read_tokens",
    "cacheReadTokens",
    "cache_read_input_tokens",
    "cachedWriteTokens",
    "cached_write_tokens",
    "cacheWriteTokens",
    "cache_creation_input_tokens",
    "window",
    "size",
    "contextWindow",
    "context_window",
    "maxTokens",
    "max_tokens",
  ].some((key) => numberField(rec, key) != null);
}

function planEvent(update: Record<string, unknown>): HarnessEvent | null {
  const entries = update.entries ?? update.plan;
  if (Array.isArray(entries)) {
    const items = entries.flatMap((item) => {
      const rec = asRecord(item);
      if (!rec) return [];
      const content = String(rec.content ?? rec.text ?? rec.title ?? "").trim();
      if (!content) return [];
      return [
        {
          text: content,
          status: normalizeTaskListStatus(rec.status),
        },
      ];
    });
    return { type: "tasks.updated", items };
  }
  if (typeof update.text === "string" && update.text.trim()) {
    return { type: "plan", text: update.text };
  }
  return null;
}

function toolLabel(rec: Record<string, unknown>): string | undefined {
  return (
    humanField(rec, "title") ??
    humanField(rec, "name") ??
    humanField(rec, "toolName") ??
    humanField(rec, "tool_name")
  );
}

function toolDetail(
  update: Record<string, unknown>,
  tool: Record<string, unknown>,
): string | undefined {
  const content =
    textFromContent(update.content, "\n") ||
    textFromContent(tool.content, "\n");
  if (content.trim()) return cap(content);
  const output = update.rawOutput ?? tool.rawOutput;
  if (typeof output === "string" && output.trim()) return cap(output);
  const outputText = textFromContent(output);
  return outputText.trim() ? cap(outputText) : undefined;
}

function cap(value: string, max = 8_000): string {
  const text = value.trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n…`;
}

function pickOption(optionIds: string[], preferred: string[]): string | null {
  for (const id of preferred) {
    if (optionIds.includes(id)) return id;
  }
  return null;
}

function humanField(
  rec: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = stringField(rec, key);
  if (!value || looksLikeCallId(value)) return undefined;
  return value;
}

function looksLikeCallId(value: string): boolean {
  const text = value.trim();
  return (
    /^(call[-_]?|tool[-_])[a-z0-9_-]+$/i.test(text) ||
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      text,
    )
  );
}

function textFromContent(content: unknown, separator = ""): string {
  if (typeof content === "string") return content;
  const rec = asRecord(content);
  if (rec && typeof rec.text === "string") return rec.text;
  if (rec && rec.content != null) return textFromContent(rec.content, separator);
  if (Array.isArray(content)) {
    return content
      .map((item) => textFromContent(item, separator))
      .filter(Boolean)
      .join(separator);
  }
  return "";
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

export function stringField(
  rec: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = rec[key];
  return typeof value === "string" && value.trim() ? value : undefined;
}

function numberField(
  rec: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = rec[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
