import { isAbsolute, resolve } from "node:path";
import type { ProviderContent } from "@getpaseo/plugin/server/provider";
import { BridgeError } from "./errors.ts";

export const ALLOWED_IMAGE_MIME = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

export interface PreparedPrompt {
  /** Model-facing text, including rendered attachments; never the repository map. */
  modelText: string;
  /** Human-visible timeline row text; never base64. */
  rowText: string;
  images: Array<{ mimeType: string; data: string }>;
}

function invalid(message: string): BridgeError {
  return new BridgeError(message, "INVALID_ATTACHMENT");
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalid(`Malformed ${label} attachment`);
  return value as Record<string, unknown>;
}

function str(value: unknown, label: string, optional = false): string | undefined {
  if (typeof value === "string") return value;
  if (optional && (value === undefined || value === null)) return undefined;
  throw invalid(`Malformed ${label} attachment: expected a string`);
}

function num(value: unknown, label: string): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  throw invalid(`Malformed ${label} attachment: expected a number`);
}

function bodyOf(value: unknown, label: string): string {
  if (value === undefined || value === null) return "(no body)";
  if (typeof value !== "string") throw invalid(`Malformed ${label} attachment: body must be a string`);
  return value;
}

function validateBase64(data: string): boolean {
  if (data.length === 0 || data.length % 4 !== 0) return false;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return false;
  try {
    return Buffer.from(data, "base64").length > 0;
  } catch {
    return false;
  }
}

function renderReview(part: Record<string, unknown>): string {
  const cwd = str(part.cwd, "review") as string;
  const mode = str(part.mode, "review") as string;
  if (!["uncommitted", "base", "all"].includes(mode)) throw invalid("Malformed review attachment: invalid mode");
  const baseRef = part.baseRef === undefined || part.baseRef === null ? "current" : str(part.baseRef, "review");
  if (!Array.isArray(part.comments)) throw invalid("Malformed review attachment: comments must be an array");
  const lines = [`## Code review (${mode}, base: ${baseRef})`];
  void cwd;
  for (const rawComment of part.comments) {
    const comment = record(rawComment, "review comment");
    const filePath = str(comment.filePath, "review comment") as string;
    const side = str(comment.side, "review comment") as string;
    if (side !== "old" && side !== "new") throw invalid("Malformed review comment: invalid side");
    const lineNumber = num(comment.lineNumber, "review comment");
    const body = str(comment.body, "review comment") as string;
    const context = record(comment.context, "review context");
    const hunkHeader = str(context.hunkHeader, "review context") as string;
    if (!Array.isArray(context.lines)) throw invalid("Malformed review context: lines must be an array");
    lines.push(`- ${filePath}:${lineNumber} (${side})`);
    lines.push(`  Comment: ${body}`);
    lines.push("  Context:");
    lines.push(`    ${hunkHeader}`);
    for (const rawLine of context.lines) {
      const line = record(rawLine, "review context line");
      const type = str(line.type, "review context line");
      const content = str(line.content, "review context line") as string;
      const prefix = type === "add" ? "+" : type === "remove" ? "-" : type === "context" ? " " : undefined;
      if (prefix === undefined) throw invalid("Malformed review context line: invalid type");
      lines.push(`    ${prefix}${content}`);
    }
  }
  return lines.join("\n");
}

/** Render one non-image content part to deterministic prompt text. */
export function renderContentPart(part: ProviderContent, cwd?: string): string | null {
  const recordPart = record(part, "content");
  const type = recordPart.type;
  if (type === "image") return null;
  if (type === "text") return str(recordPart.text, "text") as string;
  if (type === "forge_change_request" || type === "github_pr") {
    const number = num(recordPart.number, String(type));
    const title = str(recordPart.title, String(type)) as string;
    const url = str(recordPart.url, String(type)) as string;
    const base = str(recordPart.baseRefName, String(type), true);
    const head = str(recordPart.headRefName, String(type), true);
    const lines = [`## Pull request #${number}: ${title}`, `URL: ${url}`];
    if (base !== undefined && base !== null && base !== "") lines.push(`Base: ${base}`);
    if (head !== undefined && head !== null && head !== "") lines.push(`Head: ${head}`);
    lines.push("", bodyOf(recordPart.body, String(type)));
    return lines.join("\n");
  }
  if (type === "forge_issue" || type === "github_issue") {
    const number = num(recordPart.number, String(type));
    const title = str(recordPart.title, String(type)) as string;
    const url = str(recordPart.url, String(type)) as string;
    return `## Issue #${number}: ${title}\nURL: ${url}\n\n${bodyOf(recordPart.body, String(type))}`;
  }
  if (type === "review") return renderReview(recordPart);
  if (type === "uploaded_file") {
    const fileName = str(recordPart.fileName, "uploaded_file") as string;
    const mimeType = str(recordPart.mimeType, "uploaded_file") as string;
    const size = num(recordPart.size, "uploaded_file");
    const rawPath = str(recordPart.path, "uploaded_file") as string;
    const path = isAbsolute(rawPath) || cwd === undefined ? rawPath : resolve(cwd, rawPath);
    return `[uploaded file] ${fileName} (${mimeType}, ${size} bytes) at ${path}`;
  }
  throw invalid("Unsupported attachment type");
}

export function validateImagePart(part: Record<string, unknown>): { mimeType: string; data: string } {
  const mimeType = part.mimeType;
  const data = part.data;
  if (typeof mimeType !== "string" || !ALLOWED_IMAGE_MIME.has(mimeType)) {
    throw invalid("Unsupported or missing image mime type");
  }
  if (typeof data !== "string" || !validateBase64(data)) {
    throw invalid("Malformed image part: data must be non-empty base64");
  }
  if (data.length > 4_000_000) {
    throw invalid("Image part is too large (maximum 4,000,000 base64 characters)");
  }
  return { mimeType, data };
}

/** Validate and render a Paseo prompt's ordered content into model text and image parts. */
export function preparePrompt(content: readonly ProviderContent[], cwd?: string): PreparedPrompt {
  if (!Array.isArray(content)) throw invalid("Prompt content must be an array");
  const segments: string[] = [];
  const images: Array<{ mimeType: string; data: string }> = [];
  for (const part of content) {
    const recordPart = record(part, "content");
    if (recordPart.type === "image") {
      images.push(validateImagePart(recordPart));
      continue;
    }
    const rendered = renderContentPart(part, cwd);
    if (rendered === null) continue;
    if (rendered.trim() !== "") segments.push(rendered);
  }
  if (segments.length === 0 && images.length === 0) {
    throw new BridgeError("The prompt has no text, attachment, or image content", "EMPTY_PROMPT");
  }
  const human = segments.join("\n\n");
  const placeholder = human === "" ? "(image)" : human;
  const modelText = placeholder;
  let rowText = placeholder;
  for (const image of images) rowText += `\n[image: ${image.mimeType}]`;
  return { modelText, rowText, images };
}

export function isEmptyPrompt(value: PreparedPrompt): boolean {
  return value.modelText.trim() === "" && value.images.length === 0;
}
