import type { ProviderError } from "@getpaseo/plugin/server/provider";

/** Error with a stable machine-readable code used across the host and its tests. */
export class BridgeError extends Error {
  readonly code: string;
  readonly diagnostic?: string;

  constructor(
    message: string,
    code: string,
    diagnostic?: string,
  ) {
    super(message);
    this.name = "BridgeError";
    this.code = code;
    this.diagnostic = diagnostic;
  }
}

export function asProviderError(error: unknown): ProviderError {
  if (error instanceof BridgeError) {
    return {
      message: error.message,
      code: error.code,
      ...(error.diagnostic === undefined ? {} : { diagnostic: error.diagnostic }),
    };
  }
  if (error instanceof Error) {
    return { message: error.message, code: "INTERNAL_ERROR" };
  }
  return { message: String(error), code: "INTERNAL_ERROR" };
}
