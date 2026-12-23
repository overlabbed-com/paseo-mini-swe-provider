/** Every Paseo capability this provider intentionally advertises. */
export const SUPPORTED_CAPABILITIES = [
  "prompt.message",
  "prompt.command",
  "prompt.image",
  "prompt.steer",
  "session.can_stop_runtime",
  "session.archive",
  "session.configure",
  "session.launch_wrap",
  "session.list",
  "session.metrics",
  "session.persistence",
  "session.revert.conversation",
  "session.unarchive",
  "permission",
  "request.cancel",
  "timeline.plugin",
] as const;

export type SupportedCapability = (typeof SUPPORTED_CAPABILITIES)[number];
export const TIMELINE_KINDS = [
  "user_message",
  "assistant_message",
  "reasoning",
  "tool_call",
  "error",
  "notification",
  "compaction",
  "plugin",
] as const;

/** Paseo capabilities mini-swe-agent cannot honestly back, with the reason shown in docs. */
export const UNSUPPORTED_CAPABILITIES: ReadonlyArray<{ capability: string; reason: string }> = [
  {
    capability: "prompt.output_schema",
    reason: "mini-swe-agent has no structured-output validator; a prompt carrying outputSchema fails with UNSUPPORTED_PROMPT.",
  },
  {
    capability: "session.revert.files",
    reason: "mini-swe-agent has no workspace snapshot mechanism; only conversation rewind is offered.",
  },
  {
    capability: "session.revert.both",
    reason: "file snapshots do not exist, so combined conversation and file rewind would be dishonest.",
  },
  {
    capability: "session.subsession",
    reason: "mini-swe-agent has no subagents or child sessions.",
  },
  {
    capability: "permission.tool_policy",
    reason: "the policy surface is MCP-only and mini-swe-agent has no MCP client.",
  },
];
