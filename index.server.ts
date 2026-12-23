import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createMiniSweProvider } from "./server/provider.ts";

export default function contribute(server: PluginServerContext) {
  server.registerProvider(createMiniSweProvider());
  return () => {};
}
