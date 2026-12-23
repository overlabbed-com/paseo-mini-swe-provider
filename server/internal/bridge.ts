import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import { BRIDGE_MODULES, BRIDGE_SOURCE } from "./bridge-source.ts";
import { BridgeError } from "./errors.ts";
import { collectSecretValues, redactText } from "./options.ts";
import { parseBridgeFrame, type BridgeFrame } from "./frames.ts";

export { BridgeError };
export type { BridgeFrame };

export interface BridgeLaunch {
  /** Python interpreter that can import minisweagent. */
  python: string;
  env: Readonly<Record<string, string>>;
  cwd: string;
  wrap?: readonly [string, ...string[]];
}

let materialised: Promise<string> | undefined;
const MAX_BRIDGE_LINE = 64 * 1024 * 1024;
const MAX_STDERR_BUFFER = 1024 * 1024;

async function materialise(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "mini-swe-provider-"));
  await chmod(directory, 0o700);
  const files: Record<string, string> = {
    "mini_bridge.py": BRIDGE_SOURCE,
    ...BRIDGE_MODULES,
  };
  for (const [name, content] of Object.entries(files)) {
    const file = join(directory, name);
    await writeFile(file, content, { encoding: "utf8", mode: 0o600 });
    await chmod(file, 0o600);
  }
  return join(directory, "mini_bridge.py");
}

export async function resolveBridgeScript(): Promise<string> {
  const override = process.env.MINI_SWE_BRIDGE;
  if (override !== undefined && override !== "") {
    try {
      await import("node:fs/promises").then(({ access }) => access(override));
    } catch {
      throw new BridgeError(`MINI_SWE_BRIDGE does not exist: ${override}`, "BRIDGE_OPEN_FAILED");
    }
    return override;
  }
  if (materialised === undefined) materialised = materialise();
  try {
    return await materialised;
  } catch (error) {
    materialised = undefined;
    throw error;
  }
}

export class BridgeProcess {
  private readonly child: ChildProcessWithoutNullStreams;
  private buffer = "";
  private stderrBuffer = "";
  private stderrSuppressed = false;
  private readonly frameListeners = new Set<(frame: unknown) => void>();
  private readonly exitListeners = new Set<(code: number | null) => void>();
  private readonly exitedPromise: Promise<number | null>;
  private exited = false;
  private closePromise: Promise<void> | undefined;
  private readonly secrets: string[];
  readonly script: string;

  private constructor(child: ChildProcessWithoutNullStreams, script: string, secrets: string[]) {
    this.child = child;
    this.script = script;
    this.secrets = secrets;
    this.exitedPromise = new Promise((resolveExit) => {
      child.once("close", (code) => {
        this.flushStderr();
        this.exited = true;
        resolveExit(code);
        for (const listener of this.exitListeners) listener(code);
      });
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.receive(chunk));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      let text = String(chunk);
      if (this.stderrSuppressed) {
        const newline = text.indexOf("\n");
        if (newline < 0) return;
        text = text.slice(newline + 1);
        this.stderrSuppressed = false;
        this.stderrBuffer = "";
      }
      this.stderrBuffer += text;
      let newline = this.stderrBuffer.indexOf("\n");
      while (newline >= 0) {
        const line = this.stderrBuffer.slice(0, newline).replace(/\r$/u, "");
        this.stderrBuffer = this.stderrBuffer.slice(newline + 1);
        if (line !== "") console.log(`[mini-swe] ${redactText(line, this.secrets)}`);
        newline = this.stderrBuffer.indexOf("\n");
      }
      if (this.stderrBuffer.length > MAX_STDERR_BUFFER) {
        console.log(`[mini-swe] stderr line exceeded ${MAX_STDERR_BUFFER} characters; remainder suppressed`);
        this.stderrBuffer = "";
        this.stderrSuppressed = true;
      }
    });
    child.once("error", (error) => {
      console.error(`[mini-swe] bridge process error: ${redactText(error.message, this.secrets)}`);
    });
  }

  static async start(launch: BridgeLaunch): Promise<BridgeProcess> {
    const script = await resolveBridgeScript();
    const child = spawnProcess(launch.python, [script], {
      ...(launch.wrap === undefined ? {} : { wrap: launch.wrap }),
      env: { ...launch.env },
      cwd: launch.cwd,
      stdio: "pipe",
    }) as ChildProcessWithoutNullStreams;
    return new BridgeProcess(child, script, collectSecretValues(launch.env));
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  private flushStderr(): void {
    if (this.stderrSuppressed) {
      this.stderrSuppressed = false;
      this.stderrBuffer = "";
      return;
    }
    if (this.stderrBuffer.trim() === "") {
      this.stderrBuffer = "";
      return;
    }
    console.log(`[mini-swe] ${redactText(this.stderrBuffer.trimEnd(), this.secrets)}`);
    this.stderrBuffer = "";
  }

  onFrame(listener: (frame: unknown) => void): () => void {
    this.frameListeners.add(listener);
    return () => {
      this.frameListeners.delete(listener);
    };
  }

  onExit(listener: (code: number | null) => void): () => void {
    this.exitListeners.add(listener);
    return () => {
      this.exitListeners.delete(listener);
    };
  }

  send(frame: Record<string, unknown>): void {
    if (this.exited || this.child.stdin.destroyed) return;
    try {
      this.child.stdin.write(`${JSON.stringify(frame)}\n`);
    } catch {
      // The exit listener reports the process failure; a closed pipe is not an extra error.
    }
  }

  async close(): Promise<void> {
    if (this.closePromise !== undefined) return this.closePromise;
    this.closePromise = (async () => {
      if (this.exited) return;
      try {
        this.child.stdin.write(`${JSON.stringify({ t: "shutdown" })}\n`);
        this.child.stdin.end();
      } catch {
        // fall through to terminate
      }
      const graceful = await Promise.race([
        this.exitedPromise.then(() => true),
        new Promise<false>((resolveDelay) => setTimeout(() => resolveDelay(false), 2_000)),
      ]);
      if (!graceful) {
        await terminateProcess(this.child).catch(() => {});
        await Promise.race([
          this.exitedPromise,
          new Promise<void>((resolveDelay) => setTimeout(resolveDelay, 1_000)),
        ]);
      }
    })();
    return this.closePromise;
  }

  /** Lines that are not JSON are logged and dropped; they never kill the session. */
  private receive(chunk: string): void {
    this.buffer += chunk;
    for (;;) {
      const index = this.buffer.indexOf("\n");
      if (index < 0) {
        if (this.buffer.length > MAX_BRIDGE_LINE) {
          this.reportOversizedFrame();
          this.buffer = "";
        }
        return;
      }
      if (index > MAX_BRIDGE_LINE) {
        this.reportOversizedFrame();
        this.buffer = this.buffer.slice(index + 1);
        continue;
      }
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (line !== "") {
        let frame: unknown;
        try {
          frame = JSON.parse(line);
        } catch {
          console.warn(`[mini-swe] unparseable bridge line: ${redactText(line, this.secrets).slice(0, 200)}`);
          frame = undefined;
        }
        if (frame !== undefined && typeof frame === "object" && frame !== null) {
          for (const listener of this.frameListeners) listener(frame);
        }
      }
    }
  }

  private reportOversizedFrame(): void {
    console.warn(`[mini-swe] bridge frame exceeded ${MAX_BRIDGE_LINE} bytes; dropping frame and reporting an explicit error`);
    for (const listener of this.frameListeners) {
      listener({
        t: "error",
        code: "BRIDGE_FRAME_TOO_LARGE",
        message: `The bridge frame exceeded ${MAX_BRIDGE_LINE} bytes and was dropped; the turn cannot be trusted.`,
      });
    }
  }
}

export function parseFrameOrNull(raw: unknown): BridgeFrame | null {
  return parseBridgeFrame(raw);
}
