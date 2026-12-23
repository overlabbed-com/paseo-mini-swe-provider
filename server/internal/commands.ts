import type { ProviderCommand } from "@getpaseo/plugin/server/provider";

/** Provider-owned slash commands published through session.commands. */
export const COMMANDS: ProviderCommand[] = [
  {
    name: "compact",
    description: "Force one manual compaction of the conversation context.",
    kind: "command",
  },
  {
    name: "status",
    description: "Show the committed model, mode, options, calls, cost and context counters.",
    kind: "command",
  },
];

export function commandName(raw: string): string {
  return raw.trim().replace(/^\/+/u, "");
}
