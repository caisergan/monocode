import type { BuiltinSkill } from "../../skills/model/skills";

export const SWARM_COMMAND: BuiltinSkill = {
  kind: "builtin",
  name: "swarm",
  invocation: "swarm",
  description:
    "Coordinate parallel Antigravity workers with a shared board (Preview · Quota heavy).",
  scope: "builtin",
  source: "monocode",
};

/** Consume `/swarm` when it is used as the leading composer command. */
export function consumeSwarmCommand(text: string): {
  text: string;
  swarm: boolean;
} {
  const match = text.match(/^\s*\/swarm(?=\s|$)\s*/i);
  if (!match) return { text, swarm: false };
  return { text: text.slice(match[0].length), swarm: true };
}
