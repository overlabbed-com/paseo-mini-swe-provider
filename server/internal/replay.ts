import type { ProviderEvent, ProviderTimelineItem } from "@getpaseo/plugin/server/provider";
import type { StoredSession, TurnRecord } from "./store.ts";
import { compactionItem, submissionItem, toolItem } from "./timeline.ts";

export type ReplayEntry =
  | { kind: "item"; item: ProviderTimelineItem }
  | { kind: "turn"; turnId: string; state: TurnRecord["state"]; metrics?: TurnRecord["metrics"] };

interface PendingAction {
  callId: string;
  command: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textOfContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (isRecord(part) && typeof part.text === "string") parts.push(part.text);
  }
  return parts.join("\n");
}

function assistantText(message: Record<string, unknown>): string {
  const direct = textOfContent(message.content);
  if (direct !== "") return direct;
  if (Array.isArray(message.output)) {
    const parts: string[] = [];
    for (const item of message.output) {
      if (isRecord(item) && item.type === "message") {
        const text = textOfContent(item.content);
        if (text !== "") parts.push(text);
      }
    }
    return parts.join("\n");
  }
  return "";
}

function assistantReasoning(message: Record<string, unknown>): string {
  const raw = message.reasoning_content ?? message.reasoning;
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw)) {
    return raw
      .map((part) => (isRecord(part) && typeof part.text === "string" ? part.text : ""))
      .filter((part) => part !== "")
      .join("\n");
  }
  if (Array.isArray(message.output)) {
    const parts: string[] = [];
    for (const item of message.output) {
      if (!isRecord(item) || item.type !== "reasoning") continue;
      if (typeof item.text === "string") parts.push(item.text);
      if (Array.isArray(item.summary)) {
        for (const entry of item.summary) {
          if (isRecord(entry) && typeof entry.text === "string") parts.push(entry.text);
        }
      }
    }
    return parts.join("\n");
  }
  return "";
}

function parseCommandFromArguments(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const parsed = JSON.parse(value) as unknown;
    if (isRecord(parsed) && typeof parsed.command === "string") return parsed.command;
  } catch {
    // ignore bad tool arguments during best-effort replay
  }
  return undefined;
}

function actionsOf(message: Record<string, unknown>): Array<{ callId?: string; command: string }> {
  const extra = isRecord(message.extra) ? message.extra : {};
  const rawActions = Array.isArray(extra.actions) ? extra.actions : [];
  const actions: Array<{ callId?: string; command: string }> = [];
  for (const action of rawActions) {
    if (!isRecord(action)) continue;
    const command = typeof action.command === "string" ? action.command : "";
    const callId =
      typeof action.tool_call_id === "string"
        ? action.tool_call_id
        : typeof action.call_id === "string"
          ? action.call_id
          : undefined;
    actions.push({ ...(callId === undefined ? {} : { callId }), command });
  }
  if (actions.length > 0) return actions;
  if (Array.isArray(message.tool_calls)) {
    for (const call of message.tool_calls) {
      if (!isRecord(call)) continue;
      const fn = isRecord(call.function) ? call.function : {};
      const command = parseCommandFromArguments(fn.arguments) ?? "";
      const callId = typeof call.id === "string" ? call.id : undefined;
      actions.push({ ...(callId === undefined ? {} : { callId }), command });
    }
  }
  if (Array.isArray(message.output)) {
    for (const item of message.output) {
      if (!isRecord(item) || item.type !== "function_call") continue;
      const callId =
        typeof item.call_id === "string" ? item.call_id : typeof item.id === "string" ? item.id : undefined;
      actions.push({ ...(callId === undefined ? {} : { callId }), command: parseCommandFromArguments(item.arguments) ?? "" });
    }
  }
  return actions;
}

function observationData(message: Record<string, unknown>): {
  output: string;
  returncode: number | null;
  exceptionInfo?: string;
  notExecuted?: "denied" | "canceled" | "skipped";
} {
  const extra = isRecord(message.extra) ? message.extra : {};
  let output = typeof extra.raw_output === "string" ? extra.raw_output : undefined;
  let returncode = typeof extra.returncode === "number" ? extra.returncode : null;
  if (output === undefined) {
    const rawContent =
      typeof message.output === "string"
        ? message.output
        : typeof message.content === "string"
          ? message.content
          : textOfContent(message.content);
    try {
      const parsed = JSON.parse(rawContent) as unknown;
      if (isRecord(parsed) && typeof parsed.output === "string") {
        output = parsed.output;
        if (typeof parsed.returncode === "number") returncode = parsed.returncode;
      } else {
        output = rawContent;
      }
    } catch {
      output = rawContent;
    }
  }
  const exceptionInfo = typeof extra.exception_info === "string" ? extra.exception_info : undefined;
  const notExecuted =
    extra.denied === true
      ? "denied"
      : extra.canceled === true
        ? "canceled"
        : extra.skipped === true
          ? "skipped"
          : undefined;
  return {
    output: output ?? "",
    returncode,
    ...(exceptionInfo === undefined ? {} : { exceptionInfo }),
    ...(notExecuted === undefined ? {} : { notExecuted }),
  };
}

function isObservation(message: Record<string, unknown>): boolean {
  if (message.role === "tool" || message.type === "function_call_output") return true;
  if (message.role === "user" || typeof message.type === "string") {
    const extra = isRecord(message.extra) ? message.extra : {};
    if (typeof extra.raw_output === "string" || typeof extra.returncode === "number") return true;
  }
  return false;
}

function imageMarkers(content: unknown): string {
  if (!Array.isArray(content)) return "";
  const markers: string[] = [];
  for (const part of content) {
    if (isRecord(part) && part.type === "image_url") {
      const url = isRecord(part.image_url) ? part.image_url.url : undefined;
      if (typeof url === "string") {
        const match = /^data:([^;,]+);/u.exec(url);
        markers.push(`\n[image: ${match?.[1] ?? "image"}]`);
      }
    }
  }
  return markers.join("");
}

function normalizeTurn(
  record: StoredSession,
  turn: TurnRecord,
  nextUserIndex: number,
  callCounter: { value: number },
): ReplayEntry[] {
  const entries: ReplayEntry[] = [];
  entries.push({
    kind: "item",
    item: {
      type: "user_message",
      id: `user:${turn.turnId}`,
      text: turn.userText,
      ...(turn.clientMessageId === undefined ? {} : { clientMessageId: turn.clientMessageId }),
      revertToken: { msgIndex: turn.userIndex },
    },
  });
  const pending: PendingAction[] = [];
  const end = Math.min(nextUserIndex, record.mini.messages.length);
  for (let msgIndex = turn.userIndex; msgIndex < end; msgIndex += 1) {
    const message = record.mini.messages[msgIndex];
    if (!isRecord(message)) continue;
    if (msgIndex === turn.userIndex) continue; // the user row above carries the stored human text
    const extra = isRecord(message.extra) ? message.extra : {};

    if (isRecord(extra.compaction)) {
      const preTokens = typeof extra.compaction.preTokens === "number" ? extra.compaction.preTokens : undefined;
      entries.push({
        kind: "item",
        item: compactionItem(`replay:${turn.turnId}:${msgIndex}`, "completed", "auto", preTokens),
      });
      continue;
    }

    if (message.role === "exit") {
      const exitStatus = typeof extra.exit_status === "string" ? extra.exit_status : typeof message.content === "string" ? message.content : "";
      const submission =
        typeof extra.submission === "string" ? extra.submission : typeof message.content === "string" ? message.content : "";
      entries.push({
        kind: "item",
        item: submissionItem(turn.turnId, submission, exitStatus),
      });
      continue;
    }

    const interruptType = typeof extra.interrupt_type === "string" ? extra.interrupt_type : undefined;
    if (message.role === "user" && (interruptType === "UserRejection" || interruptType === "FormatError")) {
      const messageText = textOfContent(message.content) || "The model did not produce a valid bash action.";
      if (interruptType === "FormatError") {
        entries.push({
          kind: "item",
          item: { type: "error", id: `error:replay:${turn.turnId}:${msgIndex}`, message: messageText },
        });
      } else {
        entries.push({
          kind: "item",
          item: { type: "notification", id: `notification:replay:${turn.turnId}:${msgIndex}`, level: "info", message: messageText },
        });
      }
      continue;
    }

    if (message.role === "user" && extra.steer) {
      const text = textOfContent(message.content) || (imageMarkers(message.content) ? "(image)" : "");
      entries.push({
        kind: "item",
        item: {
          type: "user_message",
          id: `user:steer:${turn.turnId}:${msgIndex}`,
          text: `${text}${imageMarkers(message.content)}`,
        },
      });
      continue;
    }

    if (isObservation(message)) {
      const callIdFromMessage =
        typeof message.tool_call_id === "string"
          ? message.tool_call_id
          : typeof message.call_id === "string"
            ? message.call_id
            : undefined;
      let index = 0;
      if (callIdFromMessage !== undefined) {
        const found = pending.findIndex((action) => action.callId === callIdFromMessage);
        if (found >= 0) index = found;
      }
      const action = pending.splice(index, 1)[0];
      const callId = callIdFromMessage ?? action?.callId ?? `replay-${turn.turnId}-${msgIndex}`;
      const data = observationData(message);
      const status = data.notExecuted !== undefined ? "canceled" : data.returncode === 0 ? "completed" : "failed";
      entries.push({
        kind: "item",
        item: toolItem({
          callId,
          command: action?.command ?? "",
          cwd: record.cwd,
          status,
          output: data.output,
          exitCode: status === "canceled" ? null : data.returncode,
          ...(status === "failed" ? { error: data.exceptionInfo ?? "command failed" } : {}),
        }),
      });
      continue;
    }

    const isResponseObject = message.object === "response";
    if (message.role === "assistant" || isResponseObject) {
      const reasoning = assistantReasoning(message);
      const text = assistantText(message);
      if (reasoning !== "") {
        entries.push({
          kind: "item",
          item: { type: "reasoning", id: `reasoning:${turn.turnId}:${msgIndex}`, text: reasoning },
        });
      }
      if (text !== "") {
        entries.push({
          kind: "item",
          item: { type: "assistant_message", id: `assistant:${turn.turnId}:${msgIndex}`, text },
        });
      }
      for (const action of actionsOf(message)) {
        const callId = action.callId ?? `call-${(callCounter.value += 1)}`;
        pending.push({ callId, command: action.command });
      }
    }
  }
  entries.push({
    kind: "turn",
    turnId: turn.turnId,
    state: turn.state,
    ...(turn.metrics.length > 0 ? { metrics: turn.metrics } : {}),
  });
  return entries;
}

/** Deterministically derive replay rows and terminal turn events from stored persistence. */
export function deriveReplay(record: StoredSession): ReplayEntry[] {
  const entries: ReplayEntry[] = [];
  const callCounter = { value: 0 };
  record.turns.forEach((turn, index) => {
    const nextUserIndex = record.turns[index + 1]?.userIndex ?? record.mini.messages.length;
    entries.push(...normalizeTurn(record, turn, nextUserIndex, callCounter));
  });
  return entries;
}

export function replayItems(record: StoredSession): ProviderTimelineItem[] {
  return deriveReplay(record)
    .filter((entry): entry is Extract<ReplayEntry, { kind: "item" }> => entry.kind === "item")
    .map((entry) => entry.item);
}

export function replayEvents(record: StoredSession): ProviderEvent[] {
  const events: ProviderEvent[] = [];
  for (const entry of deriveReplay(record)) {
    if (entry.kind === "item") {
      events.push({ type: "timeline.item", sessionId: record.sessionId, item: entry.item });
    } else {
      events.push({
        type: "session.turn",
        sessionId: record.sessionId,
        turnId: entry.turnId,
        state: entry.state,
        ...(entry.metrics === undefined ? {} : { metrics: entry.metrics }),
      });
    }
  }
  return events;
}
