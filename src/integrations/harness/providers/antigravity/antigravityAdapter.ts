import {
  bindAntigravitySession,
  cancelAntigravityTurn,
  forgetAntigravitySession,
  respondAntigravityApproval,
  sendAntigravityTurn,
  steerAntigravityTurn,
  stopAntigravitySession,
} from "./antigravity";
import { refreshAntigravityCatalog } from "./antigravityCatalog";
import { generateAntigravitySessionTitle } from "./antigravityTitle";
import {
  runAntigravityTextPrompt,
  stopAntigravityTextPrompt,
} from "./antigravityText";
import { registerHarness, type HarnessAdapter } from "../../core/registry";

export const antigravityAdapter: HarnessAdapter = {
  id: "antigravity",
  live: true,
  canSteer: false,
  sendTurn: sendAntigravityTurn,
  steerTurn: steerAntigravityTurn,
  cancelTurn: cancelAntigravityTurn,
  respondApproval: respondAntigravityApproval,
  stopSession: stopAntigravitySession,
  forgetSession: forgetAntigravitySession,
  bindSession: bindAntigravitySession,
  refreshCatalog: refreshAntigravityCatalog,
  generateTitle: generateAntigravitySessionTitle,
  runTextPrompt: runAntigravityTextPrompt,
  stopTextPrompt: stopAntigravityTextPrompt,
};

let registered = false;

export function ensureAntigravityRegistered(): void {
  if (registered) return;
  registerHarness(antigravityAdapter);
  registered = true;
}
