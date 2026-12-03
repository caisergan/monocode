import {
  promptBlocks,
  type PromptContentBlock,
} from "../../../../features/sessions/model/attachments";
import type {
  AgentModel,
  ModelSetting,
  ModelSettingChoice,
} from "../../../../features/sessions/model/models";
import type {
  Attachment,
  RuntimeMode,
  TaskListItem,
  ToolPreview,
} from "../../../../features/sessions/model/session";
import { normalizeTaskListStatus } from "../../../../features/sessions/model/taskList";
import {
  selectedAnswerLabels,
  type UserQuestion,
  type UserQuestionOption,
  type UserQuestionReply,
} from "../../../../features/sessions/model/userQuestion";
import { acpAgentInfo } from "../../core/acpSubagents";
import {
  composeToolTitle,
  extractSearchQuery,
  extractShellCommand,
  extractSkillName,
  extractToolPreview,
} from "../../core/preview";
import { upstreamProviderName } from "../../core/providerNames";
import type {
  AppMcpServerSpec,
  ApprovalReply,
  HarnessEvent,
} from "../../core/types";

export type HermesBackgroundDispatch = {
  callId: string;
  delegationId: string;
  transcripts: string[];
};

export type HermesAcpMcpServer = {
  name: string;
  command: string;
  args: string[];
  env: Array<{ name: string; value: string }>;
};

export type HermesConfigOption = {
  id: string;
  name?: string;
  description?: string;
  category?: string;
  type?: string;
  currentValue?: string | boolean;
  choices?: ModelSettingChoice[];
};

export type HermesPermissionRequest = {
  title: string;
  kind?: string;
  callId?: string;
  preview?: ToolPreview;
  optionIds: string[];
  optionKinds: Record<string, string>;
};

export type HermesElicitationRequest = {
  title: string;
  callId?: string;
  questions: UserQuestion[];
};

export type HermesElicitationResponse =
  | { action: "accept"; content: { answer: string | string[] } }
  | { action: "decline" }
  | { action: "cancel" };

export const HERMES_AUTH_HELP =
  "Configure Hermes with `hermes model`, then verify it with `hermes acp --check`.";

const EFFORT_ORDER = [
  "off",
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
] as const;

const EFFORT_LABELS: Record<string, string> = {
  default: "Default",
  off: "Off",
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

const APPROVAL_CARD_PREFIXES = [
  "edit-approval-",
  "perm-check-",
  "model-confirm-",
] as const;

const HERMES_TOOL_KIND: Record<string, string> = {
  terminal: "execute",
  read_file: "read",
  write_file: "edit",
  patch: "edit",
  skill_manage: "skill",
  skill_view: "skill",
  skills_list: "skill",
  memory: "other",
  session_search: "search",
  search_files: "search",
  web_search: "search",
  web_extract: "fetch",
  browser_navigate: "fetch",
  todo: "tasks",
  todo_list: "tasks",
  delegate_task: "agent",
};

/**
 * Hermes writes ordinary provider-health warnings to stderr. Only promote
 * explicit authentication failures into the conversation; a broad match on
 * words such as `credential` also catches logger names like
 * `agent.credential_pool` and makes successful turns look broken.
 */
export function hermesStderrAuthError(line: string): string | null {
  const detail = line.trim();
  if (!detail || /\[(?:debug|info|warning)\]/i.test(detail)) return null;

  const message = detail.replace(
    /^\d{4}-\d{2}-\d{2}[^[]*\[(?:error|critical)\]\s*(?:[\w.]+:\s*)?/i,
    "",
  );
  if (
    !/(?:not authenticated|authentication (?:required|failed)|unauthorized|(?:missing|invalid|expired|revoked) (?:api key|credential|token)|no (?:llm )?provider (?:is )?configured|provider.+(?:not configured|requires authentication))/i.test(
      message,
    )
  ) {
    return null;
  }
  return `${message}\n\n${HERMES_AUTH_HELP}`;
}

/** Hermes accepts the standard ACP text, image, and resource-link blocks. */
export function hermesPromptBlocks(
  text: string,
  attachments: Attachment[] = [],
): PromptContentBlock[] {
  return promptBlocks(text, attachments);
}

/**
 * A message for a turn that is still running. Hermes queues a plain prompt
 * behind the turn and answers it only once that has run too; `/steer <text>`
 * hands the text to the running turn and is answered at once. A slash command
 * of the user's own goes as it is, and so does a message with images: Hermes
 * reads a command only out of plain text.
 */
export function hermesSteerBlocks(
  text: string,
  attachments: Attachment[] = [],
): PromptContentBlock[] {
  const blocks = hermesPromptBlocks(text, attachments);
  if (blocks.length !== 1 || blocks[0]?.type !== "text") return blocks;
  const trimmed = blocks[0].text.trim();
  if (!trimmed) return blocks;
  const word = trimmed.split(/\s+/)[0] ?? "";
  // `/etc/hosts is wrong` is a message, not a command: sent as it is,
  // Hermes would queue it as a second prompt behind the turn.
  const isCommand = /^\/[A-Za-z0-9_-]+$/.test(word);
  if (isCommand) return blocks;
  return [{ type: "text", text: `/steer ${trimmed}` }];
}

/**
 * Format MonoCode's `monocode_app` stdio MCP server spec for ACP
 * `session/new`, `session/resume`, and `session/load`.
 */
export function hermesMcpServers(
  appMcp?: AppMcpServerSpec,
): HermesAcpMcpServer[] {
  if (!appMcp) return [];
  const name = appMcp.name.trim();
  const command = appMcp.command.trim();
  if (!name || !command) return [];
  return [
    {
      name,
      command,
      args: [...appMcp.args],
      env: Object.entries(appMcp.env).map(([key, value]) => ({
        name: key,
        value,
      })),
    },
  ];
}

/** The request's "always allow" option, when Hermes offers one: the one
 *  "Allow for this session" picks. */
export function hermesAlwaysAllowOption(params: unknown): string | null {
  const options = asRecord(params)?.options;
  for (const item of Array.isArray(options) ? options : []) {
    const option = asRecord(item);
    const id = option?.optionId ?? option?.option_id;
    if (typeof id !== "string") continue;
    if (
      option?.kind === "allow_always" ||
      id === "allow_always" ||
      id === "allow-always"
    )
      return id;
  }
  return null;
}

/** ACP option IDs are opaque; prefer the advertised semantic `option.kind`. */
export function hermesPermissionOptionId(
  decision: ApprovalReply,
  optionIds: string[],
  optionKinds: Record<string, string> = {},
): string | null {
  const kinds =
    decision === "session"
      ? ["allow_always", "allow_once"]
      : decision === "allow"
        ? ["allow_once", "allow_always"]
        : ["reject_once", "reject_always"];
  for (const kind of kinds) {
    const id = optionIds.find((candidate) => optionKinds[candidate] === kind);
    if (id) return id;
  }
  const fallbacks =
    decision === "session"
      ? ["allow-always", "allow_always", "allow-once", "allow_once", "allow"]
      : decision === "allow"
        ? ["allow-once", "allow_once", "allow-always", "allow_always", "allow"]
        : [
            "reject-once",
            "reject_once",
            "reject-always",
            "reject_always",
            "reject",
            "deny",
          ];
  for (const fallback of fallbacks) {
    const id = optionIds.find(
      (candidate) => candidate.toLowerCase() === fallback,
    );
    if (id) return id;
  }
  return null;
}

/** Whether the permission request offers an "always allow" option. */
export function hermesPermissionCanRemember(
  optionIds: string[],
  optionKinds: Record<string, string> = {},
): boolean {
  return optionIds.some(
    (id) =>
      optionKinds[id] === "allow_always" ||
      id.toLowerCase() === "allow-always" ||
      id.toLowerCase() === "allow_always",
  );
}

/** Automatic permission selection for non-supervised, non-read-only modes. */
export function hermesAutoPermissionOption(
  runtimeMode: RuntimeMode,
  kind: string | undefined,
  optionIds: string[],
  optionKinds: Record<string, string> = {},
): string | null {
  if (optionIds.length === 0) return null;
  if (runtimeMode === "supervised" || runtimeMode === "read-only") return null;
  const tool = (kind ?? "").toLowerCase();
  if (
    runtimeMode === "auto-accept-edits" &&
    (tool === "execute" || tool === "other" || tool === "fetch")
  ) {
    return null;
  }
  if (runtimeMode === "full-access") {
    return hermesPermissionOptionId("session", optionIds, optionKinds);
  }
  return hermesPermissionOptionId("allow", optionIds, optionKinds);
}

/** Parse an incoming ACP `session/request_permission` request for Hermes. */
export function hermesPermissionRequestFromAcp(
  params: unknown,
): HermesPermissionRequest {
  const rec = asRecord(params);
  const subject = asRecord(rec?.subject);
  const tool =
    asRecord(rec?.toolCall) ??
    asRecord(rec?.tool_call) ??
    asRecord(subject?.toolCall) ??
    asRecord(subject) ??
    rec ??
    {};

  const rawInput =
    asRecord(tool.rawInput) ??
    asRecord(tool.raw_input) ??
    asRecord(tool.input);
  const rawTool = stringField(rawInput ?? {}, "tool")?.toLowerCase();
  const rawArgs = asRecord(rawInput?.arguments);
  const rawTitle =
    humanField(tool, "title") ??
    stringField(subject ?? {}, "command") ??
    humanField(rec ?? {}, "title");
  const splitTitle = rawTitle ? splitHermesTitle(rawTitle) : null;
  const titleTool =
    splitTitle && splitTitle.tool in HERMES_TOOL_KIND
      ? splitTitle.tool
      : undefined;
  const hermesToolName = rawTool ?? titleTool;

  const explicitKind =
    stringField(tool, "kind") ?? stringField(subject ?? {}, "kind");
  const inferredKind = hermesToolName
    ? HERMES_TOOL_KIND[hermesToolName]
    : undefined;
  const kind =
    explicitKind && explicitKind !== "other"
      ? explicitKind
      : (inferredKind ?? explicitKind);

  const syntheticTool: Record<string, unknown> = rawArgs
    ? {
        ...tool,
        kind: kind ?? tool.kind,
        rawInput: rawArgs,
        input: rawArgs,
      }
    : tool;
  const preview =
    extractToolPreview(syntheticTool, syntheticTool) ??
    fallbackHermesPreview(hermesToolName, splitTitle?.preview, kind);

  const command =
    stringField(subject ?? {}, "command") ??
    extractShellCommand(syntheticTool, rawArgs, tool) ??
    (hermesToolName === "terminal" ? splitTitle?.preview || undefined : undefined);

  const label =
    humanField(tool, "title") ??
    humanField(tool, "name") ??
    (hermesToolName === "patch"
      ? "Edit"
      : hermesToolName === "write_file"
        ? "Write"
        : hermesToolName === "terminal"
          ? "Bash"
          : undefined) ??
    command ??
    stringField(rec ?? {}, "title");

  const title =
    composeToolTitle({
      kind,
      title: label,
      command,
      skill: extractSkillName(syntheticTool, rawArgs, tool),
      path: preview?.path,
      query: preview?.query ?? extractSearchQuery(syntheticTool),
      previewKind: preview?.kind,
    }) ||
    rawTitle ||
    "Permission";

  const options = Array.isArray(rec?.options) ? rec.options : [];
  const optionIds: string[] = [];
  const optionKinds: Record<string, string> = {};
  for (const item of options) {
    const option = asRecord(item);
    const id = option?.optionId ?? option?.option_id;
    if (typeof id !== "string" || !id) continue;
    optionIds.push(id);
    if (typeof option?.kind === "string") {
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

/**
 * A `clarify` question as Hermes's `acp_adapter/elicitation.py` asks it: the
 * question as the form's message, and one `answer` to give: free text, one
 * of the choices offered, or several of them. A form that asks for anything
 * else returns null and is declined.
 */
export function hermesElicitationRequestFromAcp(
  params: unknown,
): HermesElicitationRequest | null {
  const rec = asRecord(params);
  if (!rec || rec.mode !== "form") return null;
  const schema = asRecord(rec.requestedSchema);
  const properties = asRecord(schema?.properties);
  const answer = asRecord(properties?.answer);
  const asked = typeof rec.message === "string" ? rec.message.trim() : "";
  if (!answer || !asked) return null;

  const multiSelect = answer.type === "array";
  const rawChoices = multiSelect
    ? asRecord(answer.items)?.enum
    : answer.enum;
  const options: UserQuestionOption[] = [];
  const seen = new Set<string>();
  if (Array.isArray(rawChoices)) {
    for (const item of rawChoices) {
      if (typeof item !== "string") continue;
      const trimmed = item.trim();
      if (!trimmed || seen.has(item)) continue;
      seen.add(item);
      options.push({ id: item, label: trimmed });
    }
  }

  const callId =
    stringField(rec, "toolCallId") ?? stringField(rec, "tool_call_id");

  return {
    title: asked,
    ...(callId ? { callId } : {}),
    questions: [
      {
        id: "answer",
        prompt: asked,
        multiSelect,
        // Hermes takes an answer in the user's own words beside its choices.
        allowCustom: true,
        options,
      },
    ],
  };
}

/** Convert a MonoCode `UserQuestionReply` into Hermes's ACP form elicitation reply. */
export function hermesElicitationResponseFromReply(
  reply: UserQuestionReply,
  question: UserQuestion,
): HermesElicitationResponse {
  if (reply.kind !== "answered") {
    return { action: "decline" };
  }
  const labels = selectedAnswerLabels(question, reply).filter(
    (entry) => entry.trim().length > 0,
  );
  if (labels.length === 0) {
    return { action: "decline" };
  }
  return {
    action: "accept",
    content: {
      answer: question.multiSelect ? labels : labels.join(", "),
    },
  };
}

/** Map MonoCode access levels to Hermes' edit-approval modes. */
export function hermesModeId(
  runtimeMode: RuntimeMode,
  planning = false,
): "default" | "accept_edits" | "dont_ask" {
  if (planning || runtimeMode === "read-only" || runtimeMode === "supervised") {
    return "default";
  }
  if (runtimeMode === "auto-accept-edits") return "accept_edits";
  return "dont_ask";
}

export function hermesStartupError(error: unknown): Error {
  const detail = error instanceof Error ? error.message : String(error);
  if (/auth|credential|api key|provider|configure|setup/i.test(detail)) {
    return new Error(`${detail.trim()}\n\n${HERMES_AUTH_HELP}`);
  }
  if (/timed out/i.test(detail)) {
    return new Error(`Hermes Agent did not start. ${HERMES_AUTH_HELP}`);
  }
  return new Error(`Hermes Agent did not start. ${detail}`);
}

export function hermesSessionId(result: unknown): string | undefined {
  const rec = asRecord(result);
  const id = rec?.sessionId ?? rec?.session_id ?? rec?.id;
  return typeof id === "string" && id.trim() ? id.trim() : undefined;
}

export function hermesCurrentModelId(result: unknown): string | undefined {
  const rec = asRecord(result);
  const models = asRecord(rec?.models);
  const value = models?.currentModelId ?? models?.current_model_id;
  if (typeof value === "string" && value.trim()) return value.trim();
  const options = readHermesConfigOptions(rec?.configOptions);
  const modelOpt =
    options.find((opt) => opt.id === "model" && opt.type !== "boolean") ??
    options.find(
      (opt) =>
        opt.category === "model" &&
        opt.id !== "provider" &&
        opt.type !== "boolean",
    );
  return typeof modelOpt?.currentValue === "string" &&
    modelOpt.currentValue.trim()
    ? modelOpt.currentValue.trim()
    : undefined;
}

export function isHermesEffortKey(key: string): boolean {
  return EFFORT_KEYS.has(key.trim().toLowerCase());
}

export function nearestHermesEffort(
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

function configChoices(raw: unknown): ModelSettingChoice[] {
  if (!Array.isArray(raw)) return [];
  const out: ModelSettingChoice[] = [];
  for (const item of raw) {
    if (typeof item === "string" && item.trim()) {
      out.push({ value: item, label: item.trim() });
      continue;
    }
    const rec = asRecord(item);
    if (!rec) continue;
    if (Array.isArray(rec.options)) {
      out.push(...configChoices(rec.options));
      continue;
    }
    const value = stringField(rec, "value");
    if (value) {
      out.push({
        value,
        label: String(rec.name ?? rec.label ?? value).trim() || value,
      });
    }
  }
  return out;
}

/** Parse ACP `configOptions` returned by Hermes `session/new`, `session/load`, or updates. */
export function readHermesConfigOptions(raw: unknown): HermesConfigOption[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item) => {
    const rec = asRecord(item);
    const id = String(rec?.id ?? rec?.configId ?? "").trim();
    if (!id) return [];
    const choices = configChoices(rec?.options);
    const current = rec?.currentValue ?? rec?.current_value;
    return [
      {
        id,
        name: typeof rec?.name === "string" ? rec.name.trim() || undefined : undefined,
        description:
          typeof rec?.description === "string"
            ? rec.description.trim() || undefined
            : undefined,
        category: typeof rec?.category === "string" ? rec.category : undefined,
        type: typeof rec?.type === "string" ? rec.type : undefined,
        currentValue:
          typeof current === "string" || typeof current === "boolean"
            ? current
            : undefined,
        ...(choices.length > 0 ? { choices } : {}),
      },
    ];
  });
}

export type ResolvedHermesConfigSetting = {
  configId: string;
  value: string | boolean;
  isBoolean?: boolean;
  alreadyApplied: boolean;
};

/**
 * Resolve a MonoCode `modelSettings` entry against Hermes's advertised
 * `configOptions`, matching `acp.rs:758-850` and `antigravity.ts`.
 */
export function resolveHermesConfigSetting(
  options: HermesConfigOption[],
  settingId: string,
  rawValue: string,
): ResolvedHermesConfigSetting | null {
  const key = settingId.trim().toLowerCase();
  const value = rawValue.trim();
  if (!key || !value) return null;
  if (
    key === "provider" ||
    key === "model" ||
    key === "mode" ||
    key === "fast" ||
    key === "fastmode" ||
    key === "fast_mode"
  ) {
    return null;
  }

  let option: HermesConfigOption | undefined;
  if (isHermesEffortKey(key)) {
    option =
      options.find(
        (candidate) =>
          candidate.type !== "boolean" &&
          candidate.id !== "thinking" &&
          candidate.id.toLowerCase() === key,
      ) ??
      options.find(
        (candidate) =>
          candidate.type !== "boolean" &&
          candidate.id !== "thinking" &&
          (candidate.category === "thought_level" ||
            isHermesEffortKey(candidate.id)),
      );
  } else if (key === "service_tier" || key === "servicetier") {
    option = options.find((candidate) => {
      const id = candidate.id.toLowerCase();
      return id === "service_tier" || id === "servicetier";
    });
  } else {
    option = options.find((candidate) => candidate.id.toLowerCase() === key);
  }

  if (!option) return null;
  if (
    option.id === "provider" ||
    option.id === "model" ||
    option.id === "mode"
  ) {
    return null;
  }

  if (option.type === "boolean") {
    if (value !== "true" && value !== "false") return null;
    const boolValue = value === "true";
    return {
      configId: option.id,
      value: boolValue,
      isBoolean: true,
      alreadyApplied: option.currentValue === boolValue,
    };
  }

  const choiceValues = (option.choices ?? []).map((choice) => choice.value);
  let resolvedValue = value;
  const isEffort =
    option.category === "thought_level" || isHermesEffortKey(option.id);
  if (choiceValues.length > 0) {
    const exact = choiceValues.find(
      (choice) => choice.toLowerCase() === value.toLowerCase(),
    );
    if (exact) {
      resolvedValue = exact;
    } else if (
      option.id === "reasoning_effort" &&
      value.toLowerCase() === "default"
    ) {
      // Hermes lists `default` only while no level is set, and takes it at any
      // time to revert to the level its own config.yaml names.
      resolvedValue = "default";
    } else if (isEffort) {
      const nearest = nearestHermesEffort(value, choiceValues);
      if (!nearest) return null;
      resolvedValue = nearest;
    } else {
      return null;
    }
  }

  const alreadyApplied =
    typeof option.currentValue === "string" &&
    option.currentValue === resolvedValue;
  return {
    configId: option.id,
    value: resolvedValue,
    alreadyApplied,
  };
}

function modelSettingsFromConfigOptions(
  options: HermesConfigOption[],
): ModelSetting[] {
  const settings: ModelSetting[] = [];
  let addedEffort = false;
  for (const option of options) {
    if (
      option.id === "model" ||
      option.id === "mode" ||
      option.id === "provider" ||
      option.category === "model" ||
      option.category === "mode"
    ) {
      continue;
    }
    const isEffort =
      option.type !== "boolean" &&
      option.id !== "thinking" &&
      (option.category === "thought_level" || isHermesEffortKey(option.id));
    if (isEffort) {
      if (addedEffort) continue;
      const rawChoices = option.choices ?? [];
      if (rawChoices.length === 0) continue;
      const values: ModelSettingChoice[] = rawChoices.map((choice) => ({
        value: choice.value,
        label:
          EFFORT_LABELS[choice.value.toLowerCase()] ?? choice.label,
      }));
      if (
        option.id === "reasoning_effort" &&
        !values.some((choice) => choice.value === "default")
      ) {
        values.unshift({ value: "default", label: "Default" });
      }
      if (values.length < 2) continue;
      const current =
        typeof option.currentValue === "string" ? option.currentValue : "";
      settings.push({
        id: "effort",
        label: "Effort",
        ...(option.description ? { description: option.description } : {}),
        kind: "select",
        value: values.some((choice) => choice.value === current)
          ? current
          : values[0].value,
        options: values,
      });
      addedEffort = true;
      continue;
    }

    if (
      option.id.toLowerCase() === "fast" ||
      option.id.toLowerCase() === "fast_mode"
    ) {
      continue;
    }

    if (option.type === "boolean") {
      settings.push({
        id: option.id,
        label: option.name || displayName(option.id),
        ...(option.description ? { description: option.description } : {}),
        kind: "toggle",
        value: option.currentValue === true ? "true" : "false",
        options: [
          { value: "true", label: "On" },
          { value: "false", label: "Off" },
        ],
      });
      continue;
    }

    const choices = option.choices ?? [];
    if (choices.length < 2) continue;
    const current =
      typeof option.currentValue === "string" ? option.currentValue : "";
    settings.push({
      id: option.id,
      label: option.name || displayName(option.id),
      ...(option.description ? { description: option.description } : {}),
      kind: "select",
      value: choices.some((choice) => choice.value === current)
        ? current
        : choices[0].value,
      options: choices,
    });
  }
  return settings;
}

/**
 * Hermes' ACP adapter completes `delegate_task` as soon as detached children
 * are dispatched. The JSON handle is wrapped in the tool call's text content,
 * so recover it before the shared ACP parser caps the detail for display.
 */
export function hermesBackgroundDispatch(
  params: unknown,
): HermesBackgroundDispatch | null {
  const envelope = asRecord(params);
  const update = asRecord(envelope?.update) ?? envelope;
  if (!update) return null;
  const tool =
    asRecord(update.toolCall) ?? asRecord(update.tool_call) ?? update;
  const callId = String(
    tool.toolCallId ??
      tool.tool_call_id ??
      update.toolCallId ??
      update.tool_call_id ??
      "",
  ).trim();
  if (!callId) return null;

  const candidates: unknown[] = [
    update.rawOutput,
    update.raw_output,
    tool.rawOutput,
    tool.raw_output,
  ];
  collectContent(update.content, candidates);
  if (tool !== update) collectContent(tool.content, candidates);

  for (const candidate of candidates) {
    const dispatch = dispatchRecord(candidate);
    if (!dispatch) continue;
    const delegationId = String(
      dispatch.delegation_id ?? dispatch.delegationId ?? callId,
    ).trim();
    const rawTranscripts =
      dispatch.live_transcripts ?? dispatch.liveTranscripts;
    const transcripts = Array.isArray(rawTranscripts)
      ? rawTranscripts.filter(
          (value): value is string =>
            typeof value === "string" && value.trim().length > 0,
        )
      : [];
    if (!delegationId || transcripts.length === 0) continue;
    return { callId, delegationId, transcripts };
  }
  return null;
}

/** Read the standard ACP SessionModelState + configOptions returned by Hermes session/new. */
export function modelsFromHermesSession(result: unknown): AgentModel[] {
  const rec = asRecord(result);
  const sessionConfig = readHermesConfigOptions(rec?.configOptions);
  const sessionSettings = modelSettingsFromConfigOptions(sessionConfig);

  const state = asRecord(rec?.models);
  const rawAvailable = state?.availableModels ?? state?.available_models;
  const rawList: unknown[] = Array.isArray(rawAvailable)
    ? rawAvailable
    : (() => {
        const modelOption =
          sessionConfig.find(
            (opt) => opt.id === "model" && opt.type !== "boolean",
          ) ??
          sessionConfig.find(
            (opt) =>
              opt.category === "model" &&
              opt.id !== "provider" &&
              opt.type !== "boolean",
          );
        return (modelOption?.choices ?? []).map((choice) => ({
          modelId: choice.value,
          name: choice.label,
        }));
      })();
  if (rawList.length === 0) return [];

  const current = hermesCurrentModelId(result);
  const seen = new Set<string>();
  const models: AgentModel[] = [];
  for (const item of rawList) {
    const model = asRecord(item);
    if (!model) continue;
    if (model.hidden === true) continue;
    const nativeId = String(
      model.modelId ?? model.model_id ?? model.value ?? model.id ?? "",
    ).trim();
    if (!nativeId || seen.has(nativeId)) continue;
    seen.add(nativeId);
    const rawName = String(model.name ?? model.title ?? nativeId).trim();
    const provider = hermesModelProvider(nativeId, rawName, model.description);
    const name = provider ? stripProviderPrefix(rawName, provider.name) : rawName;
    const rowConfig = readHermesConfigOptions(model.configOptions);
    const rowSettings =
      rowConfig.length > 0
        ? modelSettingsFromConfigOptions(rowConfig)
        : sessionSettings;
    models.push({
      id: `hermes:${nativeId}`,
      harness: "hermes",
      name: name || displayName(nativeId),
      nativeId,
      ...(provider ? { provider } : {}),
      ...(rowSettings.length > 0 ? { settings: rowSettings } : {}),
    });
  }

  // The model active in Hermes is the right default for a newly selected
  // provider. setHarnessModels chooses the first model for generic catalogs.
  if (current) {
    const index = models.findIndex((model) => model.nativeId === current);
    if (index > 0) models.unshift(...models.splice(index, 1));
  }
  return models;
}

/**
 * The card Hermes opens for a permission it asks (`edit-approval-N`,
 * `perm-check-N`, `model-confirm-N`): the request itself is what MonoCode
 * shows, and the call it is about has a row already.
 */
export function hermesApprovalCard(callId: string): boolean {
  return APPROVAL_CARD_PREFIXES.some(
    (prefix) => callId.startsWith(prefix) && callId.length > prefix.length,
  );
}

/**
 * `⏩ Steer queued for the active turn: <text>`: Hermes's word that a steer
 * was taken, sent into the reply. The message itself is already shown.
 */
export function isHermesSteerReceipt(chunk: string): boolean {
  return chunk.trimStart().startsWith("⏩ Steer queued for the active turn:");
}

/**
 * Hermes ends a turn by sending the settled reply once more when its
 * `display.show_reasoning` is on: the last reasoning as a block, then the
 * whole answer its stream already gave. The reasoning came as thought chunks;
 * what is left to show is the part of the answer not yet shown.
 */
export function hermesReplyRemainder(shown: string, chunk: string): string {
  if (isHermesSteerReceipt(chunk)) return "";
  const answer = afterReasoningBlock(chunk);
  if (answer === null) return chunk;
  const shownTrimmed = shown.trim();
  const saidTrimmed = answer.trim();
  if (!shownTrimmed) return answer;
  if (shownTrimmed.endsWith(saidTrimmed)) return "";
  if (saidTrimmed.startsWith(shownTrimmed)) {
    return saidTrimmed.slice(shownTrimmed.length);
  }
  return answer;
}

/** `💭 **Reasoning:**`, a fenced block, a blank line: what follows them. */
function afterReasoningBlock(chunk: string): string | null {
  const trimmedStart = chunk.trimStart();
  if (!trimmedStart.startsWith("💭 ")) return null;
  const afterEmoji = trimmedStart.slice("💭 ".length);
  const newline = afterEmoji.indexOf("\n");
  if (newline < 0) return null;
  const header = afterEmoji.slice(0, newline);
  const rest = afterEmoji.slice(newline + 1);
  if (!header.trimEnd().endsWith(":**")) return null;
  if (!rest.startsWith("```\n")) return null;
  const body = rest.slice("```\n".length);
  const closeIdx = body.indexOf("\n```\n");
  if (closeIdx >= 0) {
    return body.slice(closeIdx + "\n```\n".length);
  }
  return body.endsWith("\n```") ? "" : null;
}

type TrackedHermesTool = {
  rawTitle?: string;
  toolName?: string;
  previewText?: string;
  locationPath?: string;
  locationLine?: number;
  kind?: string;
  command?: string;
  filePath?: string;
  hadDiffEdit?: boolean;
  output: string;
};

/**
 * Stateful parser for Hermes ACP `session/update` notifications.
 *
 * Hermes's `acp_adapter/tools.py` sends no `rawInput` for built-in tools and
 * puts `tool: preview` only on the tool call's opening frame; it also replays
 * the settled reply with a `💭 **Reasoning:**` block when `display.show_reasoning`
 * is enabled, echoes steer receipts, and opens stray `edit-approval-*` /
 * `perm-check-*` cards. Tracking per-call titles and emitted text across frames
 * keeps `editedFiles`, diffs, tool previews, and message text clean.
 */
export class HermesUpdateParser {
  private readonly calls = new Map<string, TrackedHermesTool>();
  private shownReply = "";
  private lastMessageId: string | undefined;

  resetMessage(): void {
    this.shownReply = "";
    this.lastMessageId = undefined;
  }

  resetAll(): void {
    this.calls.clear();
    this.resetMessage();
  }

  parse(params: unknown, isChild = false): HarnessEvent[] {
    const rec = asRecord(params);
    const update = asRecord(rec?.update) ?? rec;
    if (!update) return [];
    const kind = String(
      update.sessionUpdate ?? update.session_update ?? update.type ?? "",
    );

    if (kind === "agent_message_chunk" || kind === "agent_message") {
      const rawText = textFromContent(
        update.content ?? update.text,
        kind === "agent_message" ? "\n" : "",
      );
      if (!rawText) return [];
      if (isHermesSteerReceipt(rawText)) return [];
      if (isChild) return [{ type: "message.delta", text: rawText }];

      const messageId =
        stringField(update, "messageId") ?? stringField(update, "message_id");
      if (afterReasoningBlock(rawText) !== null) {
        const remainder = hermesReplyRemainder(this.shownReply, rawText);
        if (!remainder) return [];
        this.shownReply += remainder;
        if (messageId) this.lastMessageId = messageId;
        return [{ type: "message.delta", text: remainder }];
      }

      if (
        messageId !== undefined &&
        this.lastMessageId !== undefined &&
        messageId !== this.lastMessageId &&
        this.shownReply.length > 0
      ) {
        this.shownReply = "";
        this.lastMessageId = messageId;
      } else if (messageId !== undefined) {
        this.lastMessageId = messageId;
      }
      this.shownReply =
        kind === "agent_message" ? rawText : this.shownReply + rawText;
      return [{ type: "message.delta", text: rawText }];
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
      return this.parseToolUpdate(kind, update);
    }

    if (kind === "plan" || kind === "current_plan") {
      const event = planEvent(update);
      return event ? [event] : [];
    }

    return usageFromUpdate(update);
  }

  private parseToolUpdate(
    kind: string,
    update: Record<string, unknown>,
  ): HarnessEvent[] {
    const tool =
      asRecord(update.toolCall) ?? asRecord(update.tool_call) ?? update;
    const callId = String(
      tool.toolCallId ??
        tool.tool_call_id ??
        update.toolCallId ??
        update.tool_call_id ??
        "",
    ).trim();
    if (!callId || hermesApprovalCard(callId)) return [];

    let state = this.calls.get(callId);
    if (!state) {
      state = { output: "" };
      this.calls.set(callId, state);
    }

    const frameTitle =
      stringField(tool, "title") ?? stringField(update, "title");
    if (frameTitle) {
      state.rawTitle = frameTitle;
      const split = splitHermesTitle(frameTitle);
      state.toolName = split.tool;
      state.previewText = split.preview;
    }

    const location = extractFirstLocation(update) ?? extractFirstLocation(tool);
    if (location?.path) state.locationPath = location.path;
    if (location?.line != null) state.locationLine = location.line;

    const frameKind =
      stringField(update, "kind") ?? stringField(tool, "kind");
    if (frameKind && (frameKind !== "other" || !state.kind)) {
      state.kind = frameKind;
    }

    const status = stringField(update, "status") ?? stringField(tool, "status");
    const frameOutput =
      textFromContent(update.content, "\n") ||
      textFromContent(tool.content, "\n") ||
      rawOutputText(update.rawOutput ?? update.raw_output ?? tool.rawOutput ?? tool.raw_output);
    if (kind === "tool_call_content_chunk") {
      if (frameOutput) state.output += frameOutput;
    } else if (frameOutput) {
      state.output = frameOutput;
    }

    const diff =
      extractHermesDiff(update.content) ?? extractHermesDiff(tool.content);

    const hermesTool = state.toolName;
    if (hermesTool && hermesTool in HERMES_TOOL_KIND) {
      return this.presentHermesTool(
        callId,
        hermesTool,
        state.previewText ?? "",
        state,
        update,
        tool,
        status,
        diff,
      );
    }

    return this.presentGenericTool(callId, state, update, tool, status);
  }

  private presentHermesTool(
    callId: string,
    toolName: string,
    previewText: string,
    state: TrackedHermesTool,
    update: Record<string, unknown>,
    tool: Record<string, unknown>,
    status: string | undefined,
    diff: HermesDiffBlock | null,
  ): HarnessEvent[] {
    const locationPath = state.locationPath;
    const path = locationPath || previewText;
    const events: HarnessEvent[] = [];

    if (toolName === "delegate_task") {
      const title = previewText || "Delegate task";
      events.push({
        type: "tool.updated",
        callId,
        title,
        kind: "agent",
        status,
        detail: cap(state.output) || undefined,
      });
      return events;
    }

    if (toolName === "terminal") {
      let detail: string | undefined;
      if (state.output.startsWith("$ ")) {
        state.command = state.output.slice(2).trim();
        state.output = "";
      } else {
        const cleaned = terminalOutput(state.output);
        if (cleaned !== null) {
          detail = cap(cleaned) || undefined;
        } else if (state.output.trim()) {
          detail = cap(state.output);
        }
      }
      const command =
        state.command ||
        extractShellCommand(update.rawInput, tool.rawInput, update, tool) ||
        previewText;
      if (command) state.command = command;
      const synthetic = command ? { command } : {};
      const preview = extractToolPreview(
        { kind: "execute", title: "Bash", rawInput: synthetic, input: synthetic },
        { kind: "execute", title: "Bash", rawInput: synthetic },
      );
      const title =
        composeToolTitle({
          kind: "execute",
          title: "Bash",
          command,
          path: preview?.path,
          query: preview?.query,
          previewKind: preview?.kind,
        }) || (command ? `Run ${command}` : "Bash");
      events.push({
        type: "tool.updated",
        callId,
        title,
        kind: "execute",
        status,
        detail,
        preview,
      });
      return events;
    }

    if (toolName === "read_file") {
      const file = locationPath || stripLineSuffix(previewText);
      if (file) state.filePath = file;
      const resolvedPath = state.filePath || file;
      const preview: ToolPreview | undefined = resolvedPath
        ? {
            kind: "read",
            title: "Read",
            path: resolvedPath,
            fileName: basename(resolvedPath),
            ...(state.locationLine != null
              ? { startLine: state.locationLine }
              : {}),
          }
        : undefined;
      const title =
        composeToolTitle({
          kind: "read",
          title: "Read",
          path: resolvedPath || undefined,
          previewKind: "read",
        }) || "Read";
      events.push({
        type: "tool.updated",
        callId,
        title,
        kind: "read",
        status,
        detail: cap(state.output) || undefined,
        preview,
      });
      return events;
    }

    if (
      toolName === "write_file" ||
      toolName === "patch" ||
      toolName === "skill_manage"
    ) {
      if (diff) {
        const file = diff.path || state.filePath || path;
        if (file) state.filePath = file;
        state.hadDiffEdit = true;
        const isWrite = toolName === "write_file" && !diff.oldText;
        const label = isWrite ? "Write" : "Edit";
        const syntheticContent = [
          {
            type: "diff",
            path: file,
            oldText: diff.oldText,
            newText: diff.newText,
          },
        ];
        const preview =
          extractToolPreview(
            {
              kind: "edit",
              title: label,
              content: syntheticContent,
              ...(file
                ? {
                    locations: [
                      {
                        path: file,
                        ...(state.locationLine != null
                          ? { line: state.locationLine }
                          : {}),
                      },
                    ],
                  }
                : {}),
            },
            { kind: "edit", title: label, content: syntheticContent },
          ) ??
          (file
            ? {
                kind: "write" as const,
                title: label,
                path: file,
                fileName: basename(file),
              }
            : undefined);
        const title =
          composeToolTitle({
            kind: "edit",
            title: label,
            path: file || undefined,
            previewKind: "write",
          }) || label;
        events.push({
          type: "tool.updated",
          callId,
          title,
          kind: "edit",
          status,
          detail: cap(state.output) || undefined,
          preview,
        });
        return events;
      }

      if (toolName === "skill_manage" && !state.hadDiffEdit) {
        const { action, name } = skillNote(state.output, previewText);
        const title = composeToolTitle({ kind: "skill", skill: name }) || `Skill ${name}`;
        events.push({
          type: "tool.updated",
          callId,
          title: action && action !== "update" ? `${title} (${action})` : title,
          kind: "skill",
          status,
          detail: cap(state.output) || undefined,
        });
        return events;
      }

      const file = state.filePath || path;
      if (file) state.filePath = file;
      const label = toolName === "write_file" ? "Write" : "Edit";
      const preview: ToolPreview | undefined = file
        ? {
            kind: "write",
            title: label,
            path: file,
            fileName: basename(file),
          }
        : undefined;
      const title =
        composeToolTitle({
          kind: "edit",
          title: label,
          path: file || undefined,
          previewKind: "write",
        }) || label;
      events.push({
        type: "tool.updated",
        callId,
        title,
        kind: "edit",
        status,
        detail: cap(state.output) || undefined,
        preview,
      });
      return events;
    }

    if (toolName === "skill_view" || toolName === "skills_list") {
      const { name } = skillNote(state.output, previewText);
      const title =
        composeToolTitle({ kind: "skill", skill: name }) || `Skill ${name}`;
      events.push({
        type: "tool.updated",
        callId,
        title,
        kind: "skill",
        status,
        detail: cap(state.output) || undefined,
      });
      return events;
    }

    if (toolName === "search_files") {
      const { pattern, within } = searchedFiles(
        state.output,
        previewText,
        locationPath,
      );
      const preview: ToolPreview | undefined = pattern
        ? { kind: "search", title: "Grep", query: pattern }
        : undefined;
      const title =
        composeToolTitle({
          kind: "search",
          title: "Grep",
          query: pattern || undefined,
          path: within !== "." ? within : undefined,
          previewKind: "search",
        }) || "Grep";
      events.push({
        type: "tool.updated",
        callId,
        title,
        kind: "search",
        status,
        detail: cap(state.output) || undefined,
        preview,
      });
      return events;
    }

    if (toolName === "web_search") {
      const query = previewText || undefined;
      const preview: ToolPreview | undefined = query
        ? { kind: "search", title: "WebSearch", query }
        : undefined;
      const title =
        composeToolTitle({
          kind: "search",
          title: "WebSearch",
          query,
          previewKind: "search",
        }) || "WebSearch";
      events.push({
        type: "tool.updated",
        callId,
        title,
        kind: "search",
        status,
        detail: cap(state.output) || undefined,
        preview,
      });
      return events;
    }

    if (toolName === "web_extract" || toolName === "browser_navigate") {
      const title = previewText ? `Fetch ${previewText}` : "WebFetch";
      events.push({
        type: "tool.updated",
        callId,
        title,
        kind: "fetch",
        status,
        detail: cap(state.output) || undefined,
      });
      return events;
    }

    if (toolName === "memory") {
      const { action, target, said } = memoryNote(state.output, previewText);
      const targetPart = target ? ` (${target})` : "";
      const saidPart = said ? `: ${said}` : "";
      events.push({
        type: "tool.updated",
        callId,
        title: `Memory ${action}${targetPart}${saidPart}`,
        kind: "other",
        status,
        detail: cap(state.output) || undefined,
      });
      return events;
    }

    if (toolName === "session_search") {
      const query = previewText || undefined;
      events.push({
        type: "tool.updated",
        callId,
        title: query ? `Search sessions: ${query}` : "Session search",
        kind: "search",
        status,
        detail: cap(state.output) || undefined,
        ...(query
          ? { preview: { kind: "search", title: "Session search", query } }
          : {}),
      });
      return events;
    }

    if (toolName === "todo" || toolName === "todo_list") {
      const items = hermesTodoItems(state.output);
      events.push({
        type: "tool.updated",
        callId,
        title: "TodoWrite",
        kind: "tasks",
        status,
        detail: cap(state.output) || undefined,
      });
      if (items.length > 0) {
        events.push({ type: "tasks.updated", items });
      }
      return events;
    }

    return this.presentGenericTool(callId, state, update, tool, status);
  }

  private presentGenericTool(
    callId: string,
    state: TrackedHermesTool,
    update: Record<string, unknown>,
    tool: Record<string, unknown>,
    status: string | undefined,
  ): HarnessEvent[] {
    const toolKind = state.kind;
    const preview = extractToolPreview(update, tool);
    const command = extractShellCommand(
      update.rawInput,
      tool.rawInput,
      update.raw_input,
      tool.raw_input,
      update.input,
      tool.input,
      update,
    );
    const rawLabel =
      humanField(update, "title") ??
      humanField(tool, "title") ??
      humanField(update, "name") ??
      humanField(tool, "name") ??
      state.rawTitle;
    const title =
      composeToolTitle({
        kind: toolKind,
        title: rawLabel,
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
        path: preview?.path ?? state.locationPath,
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
      }) || rawLabel;

    return [
      {
        type: "tool.updated",
        callId,
        title,
        kind: toolKind,
        status,
        detail: cap(state.output) || undefined,
        preview,
        ...acpAgentInfo(update, tool, toolKind, title),
      },
    ];
  }
}

/** One-shot helper for tests or stateless callers. */
export function eventsFromHermesAcpUpdate(params: unknown): HarnessEvent[] {
  return new HermesUpdateParser().parse(params);
}

type HermesDiffBlock = {
  path: string;
  oldText: string;
  newText: string;
};

function extractHermesDiff(content: unknown): HermesDiffBlock | null {
  if (Array.isArray(content)) {
    for (const part of content) {
      const found = extractHermesDiff(part);
      if (found) return found;
    }
    return null;
  }
  const rec = asRecord(content);
  if (!rec) return null;
  if (rec.type !== "diff") {
    return rec.content != null ? extractHermesDiff(rec.content) : null;
  }
  const path = typeof rec.path === "string" ? rec.path : "";
  const oldText = typeof rec.oldText === "string" ? rec.oldText : "";
  const newText = typeof rec.newText === "string" ? rec.newText : "";
  return path || newText ? { path, oldText, newText } : null;
}

function splitHermesTitle(title: string): { tool: string; preview: string } {
  const colon = title.indexOf(": ");
  if (colon < 0) return { tool: title.trim(), preview: "" };
  return {
    tool: title.slice(0, colon).trim(),
    preview: title.slice(colon + 2).trim(),
  };
}

function stripLineSuffix(text: string): string {
  return text.replace(/\s+L\d+(?:-\d+)?$/i, "").trim();
}

function fallbackHermesPreview(
  toolName: string | undefined,
  previewText: string | undefined,
  kind: string | undefined,
): ToolPreview | undefined {
  if (!toolName || !previewText) return undefined;
  if (toolName === "patch" || toolName === "write_file") {
    return {
      kind: "write",
      path: previewText,
      fileName: basename(previewText),
    };
  }
  if (toolName === "read_file") {
    const path = stripLineSuffix(previewText);
    return path ? { kind: "read", path, fileName: basename(path) } : undefined;
  }
  if (toolName === "search_files" || toolName === "web_search") {
    return { kind: "search", query: previewText };
  }
  if (kind === "edit") {
    return {
      kind: "write",
      path: previewText,
      fileName: basename(previewText),
    };
  }
  return undefined;
}

/** `terminal result\n- **output:** …` and trailing `- **exit_code:** …`. */
function terminalOutput(text: string): string | null {
  const prefix = "terminal result\n- **output:** ";
  if (!text.startsWith(prefix)) return null;
  const body = text.slice(prefix.length);
  const exitIdx = body.lastIndexOf("\n- **exit_code:**");
  return exitIdx >= 0 ? body.slice(0, exitIdx) : body;
}

/** `Searching for '<pattern>' (<target>) in <path>`: the pattern and the path. */
function searchedFiles(
  output: string,
  preview: string,
  location?: string,
): { pattern: string; within: string } {
  const opening = (output.split("\n")[0] ?? "").trim();
  if (opening.startsWith("Searching for '")) {
    const rest = opening.slice("Searching for '".length);
    const quoteIdx = rest.lastIndexOf("' (");
    if (quoteIdx >= 0) {
      const pattern = rest.slice(0, quoteIdx);
      const after = rest.slice(quoteIdx + "' (".length);
      const inIdx = after.indexOf(") in ");
      const within =
        inIdx >= 0 ? after.slice(inIdx + ") in ".length).trim() : "";
      return {
        pattern,
        within: within || location || ".",
      };
    }
  }
  return { pattern: preview, within: location || "." };
}

/** The action and the skill a skill call names, in any of the adapter's forms. */
function skillNote(
  output: string,
  preview: string,
): { action?: string; name: string } {
  const quoted = (text: string) => {
    const end = text.indexOf("'");
    return end >= 0 ? text.slice(0, end).trim() : undefined;
  };
  const ticked = (text: string) => text.trim().replace(/^`+|`+$/g, "").trim();
  let action: string | undefined;
  let name: string | undefined;
  for (const rawLine of output.split("\n")) {
    const line = rawLine.trim();
    if (line.startsWith("Running skill_manage action '")) {
      const rest = line.slice("Running skill_manage action '".length);
      action = quoted(rest);
      const onSkill = rest.indexOf("on skill '");
      if (onSkill >= 0) {
        name = quoted(rest.slice(onSkill + "on skill '".length));
      }
    } else if (line.startsWith("Loading skill '")) {
      name = quoted(line.slice("Loading skill '".length));
    } else if (line.startsWith("- **Action:**")) {
      action = ticked(line.slice("- **Action:**".length));
    } else if (line.startsWith("- **Skill:**")) {
      name = ticked(line.slice("- **Skill:**".length));
    } else if (line.startsWith("- **Name:**")) {
      name = ticked(line.slice("- **Name:**".length));
    }
  }
  return {
    action: action || undefined,
    name: name || preview || "skills",
  };
}

/** `Memory <action> (<target>)`, `✅ Memory <action> saved (<target>)` and `Preview:`. */
function memoryNote(
  output: string,
  preview: string,
): { action: string; target: string; said: string } {
  let action = "";
  let target = "";
  let said = "";
  for (const rawLine of output.split("\n")) {
    const line = rawLine.trim();
    const memIdx = line.indexOf("Memory ");
    if (memIdx >= 0 && memIdx <= 8) {
      const rest = line.slice(memIdx + "Memory ".length);
      action = rest.split(/\s+/)[0] ?? "";
      const open = rest.indexOf("(");
      if (open >= 0) {
        const afterOpen = rest.slice(open + 1);
        const close = afterOpen.indexOf(")");
        target = (close >= 0 ? afterOpen.slice(0, close) : afterOpen).trim();
      }
    } else if (line.startsWith("Preview:")) {
      said = line.slice("Preview:".length).trim();
    }
  }
  if (!said) {
    const colon = preview.indexOf(": ");
    said = (colon >= 0 ? preview.slice(colon + 2) : preview)
      .replace(/^"+|"+$/g, "")
      .trim();
  }
  return {
    action: action || "update",
    target: target || "memory",
    said,
  };
}

/** Parse Hermes todo list bullets into MonoCode task list items. */
function hermesTodoItems(output: string): TaskListItem[] {
  const marks: Array<[string, TaskListItem["status"]]> = [
    ["✅", "completed"],
    ["🔄", "in_progress"],
    ["⏳", "pending"],
    ["✗", "cancelled"],
    ["•", "pending"],
  ];
  const items: TaskListItem[] = [];
  for (const rawLine of output.split("\n")) {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith("- ")) continue;
    const item = trimmed.slice(2).trim();
    let status: TaskListItem["status"] | null = null;
    let text = "";
    for (const [mark, mapped] of marks) {
      if (item.startsWith(mark)) {
        status = mapped;
        text = item.slice(mark.length).trim();
        break;
      }
    }
    if (!status) {
      const colon = item.indexOf(": ");
      if (colon > 0) {
        const rawStatus = item.slice(0, colon);
        if (
          rawStatus === "completed" ||
          rawStatus === "in_progress" ||
          rawStatus === "pending" ||
          rawStatus === "cancelled"
        ) {
          status = normalizeTaskListStatus(rawStatus);
          text = item.slice(colon + 2).trim();
        }
      }
    }
    if (status && text) {
      items.push({ text, status });
    }
  }
  return items;
}

function extractFirstLocation(
  rec: Record<string, unknown>,
): { path?: string; line?: number } | null {
  const raw = rec.locations ?? rec.location;
  const first = Array.isArray(raw) ? asRecord(raw[0]) : asRecord(raw);
  if (!first) return null;
  const path = stringField(first, "path");
  const line = numberField(first, "line");
  if (!path && line == null) return null;
  return { path, line };
}

function planEvent(update: Record<string, unknown>): HarnessEvent | null {
  const entries = update.entries ?? update.plan;
  if (Array.isArray(entries)) {
    const items = entries.flatMap((item) => {
      const rec = asRecord(item);
      if (!rec) return [];
      const content = String(
        rec.content ?? rec.text ?? rec.title ?? "",
      ).trim();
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

function usageFromUpdate(update: Record<string, unknown>): HarnessEvent[] {
  const usage =
    asRecord(update.usage) ??
    asRecord(update.tokenUsage) ??
    asRecord(update.token_usage) ??
    (hasUsageFields(update) ? update : null);
  if (!usage) return [];
  const used =
    numberField(usage, "totalTokens") ??
    numberField(usage, "used") ??
    numberField(usage, "usedTokens") ??
    numberField(usage, "used_tokens") ??
    sumNumbers(usage, [
      "inputTokens",
      "outputTokens",
      "input_tokens",
      "output_tokens",
    ]);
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
  const inputTokens =
    numberField(usage, "inputTokens") ?? numberField(usage, "input_tokens");
  const outputTokens =
    numberField(usage, "outputTokens") ?? numberField(usage, "output_tokens");
  const cacheReadTokens =
    numberField(usage, "cacheReadTokens") ??
    numberField(usage, "cachedReadTokens") ??
    numberField(usage, "cache_read_tokens") ??
    numberField(usage, "cache_read_input_tokens");
  const cacheWriteTokens =
    numberField(usage, "cacheWriteTokens") ??
    numberField(usage, "cachedWriteTokens") ??
    numberField(usage, "cache_write_tokens") ??
    numberField(usage, "cache_creation_input_tokens");
  const cacheReported = cacheReadTokens != null || cacheWriteTokens != null;
  if (
    inputTokens != null ||
    outputTokens != null ||
    cacheReadTokens != null ||
    cacheWriteTokens != null
  ) {
    const cacheableInput =
      (inputTokens ?? 0) + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0);
    events.push({
      type: "turn.metrics",
      ...(inputTokens != null ? { inputTokens } : {}),
      ...(outputTokens != null ? { outputTokens } : {}),
      ...(cacheReadTokens != null ? { cacheReadTokens } : {}),
      ...(cacheWriteTokens != null ? { cacheWriteTokens } : {}),
      ...(cacheReported && cacheableInput > 0
        ? { cacheHitPercent: ((cacheReadTokens ?? 0) / cacheableInput) * 100 }
        : {}),
    });
  }
  return events;
}

function hasUsageFields(rec: Record<string, unknown>): boolean {
  return [
    "used",
    "usedTokens",
    "used_tokens",
    "totalTokens",
    "inputTokens",
    "input_tokens",
    "outputTokens",
    "output_tokens",
    "window",
    "size",
    "contextWindow",
    "context_window",
    "maxTokens",
    "max_tokens",
  ].some((field) => numberField(rec, field) != null);
}

/**
 * Hermes encodes picker ids as `provider:model` (`custom:<key>:model` for
 * user-defined endpoints) and labels rows `Provider: <name>` in their
 * description, with the inventory rows also named `<name> · <model>`.
 */
function hermesModelProvider(
  nativeId: string,
  name: string,
  description: unknown,
): AgentModel["provider"] {
  const parts = nativeId.split(":");
  if (parts.length < 2) return undefined;
  const id =
    parts[0] === "custom" && parts.length > 2
      ? `${parts[0]}:${parts[1]}`
      : parts[0];
  const described =
    typeof description === "string"
      ? /^Provider:\s*([^•]+)/.exec(description)?.[1]?.trim()
      : undefined;
  const prefixed = name.includes(" · ")
    ? name.slice(0, name.indexOf(" · ")).trim()
    : undefined;
  return {
    id,
    name:
      described ||
      prefixed ||
      upstreamProviderName(id.replace(/^custom:/, "")),
  };
}

/** Remove a matching provider label now shown by the picker's group heading. */
function stripProviderPrefix(name: string, provider: string): string {
  const prefix = `${provider} · `;
  return name.startsWith(prefix) ? name.slice(prefix.length).trim() : name;
}

function displayName(nativeId: string): string {
  const slug = nativeId.includes(":")
    ? nativeId.slice(nativeId.lastIndexOf(":") + 1)
    : nativeId;
  return slug
    .replace(/[-_]+/g, " ")
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

function collectContent(value: unknown, output: unknown[]): void {
  if (typeof value === "string") {
    output.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectContent(item, output);
    return;
  }
  const rec = asRecord(value);
  if (!rec) return;
  if (rec.text != null) collectContent(rec.text, output);
  if (rec.content != null) collectContent(rec.content, output);
}

function dispatchRecord(value: unknown): Record<string, unknown> | null {
  let rec = asRecord(value);
  if (!rec && typeof value === "string") {
    try {
      rec = asRecord(JSON.parse(value));
    } catch {
      return null;
    }
  }
  if (!rec) return null;
  return rec.status === "dispatched" && rec.mode === "background" ? rec : null;
}

function rawOutputText(output: unknown): string {
  if (typeof output === "string") return output;
  const text = textFromContent(output);
  if (text.trim()) return text;
  const concise = stringField(asRecord(output) ?? {}, "content_concise");
  return concise ?? "";
}

function textFromContent(content: unknown, separator = ""): string {
  if (typeof content === "string") return content;
  const rec = asRecord(content);
  if (rec && typeof rec.text === "string") return rec.text;
  if (rec && rec.content != null) {
    return textFromContent(rec.content, separator);
  }
  if (Array.isArray(content)) {
    return content
      .map((item) => textFromContent(item, separator))
      .filter(Boolean)
      .join(separator);
  }
  return "";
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
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(text)
  );
}

function cap(value: string, max = 8_000): string {
  const text = value.trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n…`;
}

function basename(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] || path;
}

function stringField(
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
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function sumNumbers(
  rec: Record<string, unknown>,
  keys: string[],
): number | undefined {
  let total = 0;
  let found = false;
  for (const key of keys) {
    const value = numberField(rec, key);
    if (value == null) continue;
    total += value;
    found = true;
  }
  return found ? total : undefined;
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
