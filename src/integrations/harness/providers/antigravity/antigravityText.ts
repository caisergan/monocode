import { nativeModelId } from "../../../../features/sessions/model/models";
import { abortTextPromptRace } from "../../core/abortTextPrompt";
import { AcpClient } from "../../core/acp";
import {
  execChild,
  killChild,
  resolveAntigravityBinary,
  spawnChild,
  unwatchChild,
  watchChild,
} from "../../core/child";
import type { TextPromptInput } from "../../core/registry";
import { joinStreamText } from "../../core/streamText";
import {
  antigravityTextModelChoice,
  asRecord,
  eventsFromAcpUpdate,
  extractModelConfigId,
  nearestAntigravityEffort,
  permissionOptionId,
  permissionRequestFromAcp,
  readConfigOptions,
  resolveSettingConfigId,
  sessionIdFromResult,
  type SessionConfigOption,
} from "./antigravityProtocol";

const TEXT_CHILD_PREFIX = "monocode-antigravity-text-";
const INIT_TIMEOUT_MS = 12_000;
const SESSION_TIMEOUT_MS = 45_000;
const CONTROL_TIMEOUT_MS = 15_000;
const PROMPT_TIMEOUT_MS = 45_000;
const MAX_OUTPUT_BYTES = 64 * 1024;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CLIENT_CAPABILITIES = {
  fs: { readTextFile: false, writeTextFile: false },
  terminal: false,
  session: { configOptions: { boolean: {} } },
};

type SessionSetupResult = {
  sessionId?: string;
  session_id?: string;
  id?: string;
  configOptions?: unknown;
};

const activeChildren = new Set<string>();
let turns: Promise<void> = Promise.resolve();

/**
 * Isolated, read-only Antigravity ACP turn for titles and side questions.
 * Spawns a fresh throwaway `agy acp` session in plan mode with low effort,
 * refuses all tools, and deletes the temporary conversation once it exits.
 */
export function runAntigravityTextPrompt(
  input: TextPromptInput,
): Promise<string> {
  const run = turns.catch(() => undefined).then(() => promptOnce(input));
  turns = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export async function stopAntigravityTextPrompt(): Promise<void> {
  await Promise.all(
    [...activeChildren].map(async (childId) => {
      activeChildren.delete(childId);
      unwatchChild(childId);
      await killChild(childId).catch(() => undefined);
    }),
  );
}

async function promptOnce(input: TextPromptInput): Promise<string> {
  input.signal?.throwIfAborted();
  const childId = `${TEXT_CHILD_PREFIX}${crypto.randomUUID()}`;
  activeChildren.add(childId);
  let output = "";
  let collecting = false;
  let binaryPath: string | undefined;
  let sessionId: string | undefined;

  const acp = new AcpClient(childId, {
    onNotification: (method, params) => {
      if (method !== "session/update" || !collecting) return;
      for (const event of eventsFromAcpUpdate(params)) {
        if (event.type === "message.delta") {
          const previous = output;
          const next = joinStreamText(previous, event.text);
          if (next.length > MAX_OUTPUT_BYTES) {
            collecting = false;
            acp.close(new Error("Background text response exceeded its limit"));
            return;
          }
          output = next;
          const delta = output.slice(previous.length);
          if (delta) input.onEvent?.({ type: "message.delta", text: delta });
        } else if (event.type === "tool.updated") {
          collecting = false;
          acp.close(
            new Error(
              "Background text request attempted to use tools or request input",
            ),
          );
          return;
        }
      }
    },
    onRequest: (id, method, params) => {
      const response =
        method === "session/request_permission"
          ? (() => {
              const request = permissionRequestFromAcp(params);
              const optionId = permissionOptionId(
                "deny",
                request.optionIds,
                request.optionKinds,
              );
              return acp.respond(id, {
                outcome: optionId
                  ? { outcome: "selected", optionId }
                  : { outcome: "cancelled" },
              });
            })()
          : acp.respondError(id, {
              code: -32601,
              message: `Method not found: ${method}`,
            });
      void response.catch(() => undefined);
    },
  });

  watchChild(
    childId,
    (line) => acp.pushLine(line),
    () => acp.close(new Error("Antigravity text prompt exited")),
  );

  const abort = abortTextPromptRace(input.signal, () =>
    sessionId
      ? acp.notify("session/cancel", { sessionId }).catch(() => undefined)
      : undefined,
  );

  try {
    const run = async (): Promise<string> => {
      const resolved = await resolveAntigravityBinary();
      binaryPath = resolved.path;
      input.signal?.throwIfAborted();
      await spawnChild(
        childId,
        resolved.path,
        resolved.args,
        input.cwd,
        undefined,
        "antigravity",
      );
      input.signal?.throwIfAborted();
      await acp.request(
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: CLIENT_CAPABILITIES,
          clientInfo: { name: "monocode-text", version: "0.1.0" },
        },
        INIT_TIMEOUT_MS,
      );
      const created = await acp.request<SessionSetupResult>(
        "session/new",
        { cwd: input.cwd, mcpServers: [] },
        SESSION_TIMEOUT_MS,
      );
      sessionId = sessionIdFromResult(created);
      if (!sessionId) throw new Error("Antigravity did not return a session id");

      let configOptions = readConfigOptions(created?.configOptions);
      const modelConfigId = extractModelConfigId(configOptions);
      const modelOption = configOptions.find(
        (option) => option.id === modelConfigId,
      );
      const requestedModel = input.model ? nativeModelId(input.model).trim() : "";
      const chosenModel = antigravityTextModelChoice(requestedModel, modelOption);
      if (modelOption && !chosenModel) {
        throw new Error("Antigravity offered no Gemini model for this session.");
      }
      if (
        modelOption &&
        chosenModel &&
        String(modelOption.currentValue ?? "") !== chosenModel
      ) {
        const switched = await acp.request<SessionSetupResult>(
          "session/set_config_option",
          { sessionId, configId: modelConfigId, value: chosenModel },
          CONTROL_TIMEOUT_MS,
        );
        if (Array.isArray(switched?.configOptions)) {
          configOptions = readConfigOptions(switched.configOptions);
        }
      }

      await applyLowEffort(
        acp,
        sessionId,
        configOptions,
        input.modelSettings?.effort ?? "low",
      );

      await acp.request(
        "session/set_mode",
        { sessionId, modeId: "plan" },
        CONTROL_TIMEOUT_MS,
      );

      collecting = true;
      const result = await acp.request(
        "session/prompt",
        { sessionId, prompt: [{ type: "text", text: input.prompt }] },
        input.timeoutMs ?? PROMPT_TIMEOUT_MS,
      );
      collecting = false;
      const stopReason = asRecord(result)?.stopReason;
      if (
        stopReason != null &&
        stopReason !== "end_turn" &&
        stopReason !== "cancelled"
      ) {
        throw new Error(`Antigravity ended the turn (${String(stopReason)}).`);
      }
      return output;
    };

    return await Promise.race([
      run(),
      ...(abort.promise ? [abort.promise] : []),
    ]);
  } finally {
    collecting = false;
    abort.detach();
    activeChildren.delete(childId);
    acp.close();
    unwatchChild(childId);
    await killChild(childId).catch(() => undefined);
    if (sessionId && binaryPath && UUID_RE.test(sessionId)) {
      await execChild(
        binaryPath,
        ["conversations", "clean", "--yes", sessionId],
        input.cwd,
        "antigravity",
      ).catch((error) =>
        console.debug("[monocode] Antigravity text session cleanup", error),
      );
    }
  }
}

async function applyLowEffort(
  acp: AcpClient,
  sessionId: string,
  configOptions: SessionConfigOption[],
  requested: string,
): Promise<void> {
  const effortId = resolveSettingConfigId(configOptions, "effort");
  if (!effortId) return;
  const option = configOptions.find((item) => item.id === effortId);
  if (!option || option.type === "boolean") return;
  const value = option.choices?.length
    ? nearestAntigravityEffort(requested, option.choices)
    : requested;
  if (!value || String(option.currentValue ?? "") === value) return;
  await acp
    .request(
      "session/set_config_option",
      { sessionId, configId: effortId, value },
      CONTROL_TIMEOUT_MS,
    )
    .catch(() => undefined);
}
