#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import process from "node:process";

if (process.env.FAKE_PIP_PID_FILE) writeFileSync(process.env.FAKE_PIP_PID_FILE, String(process.pid), "utf8");
if (process.env.FAKE_PIP_ARGS_FILE) writeFileSync(process.env.FAKE_PIP_ARGS_FILE, JSON.stringify(process.argv.slice(2)), "utf8");
process.stdout.write("fake pip stdout line\n");
process.stderr.write("fake pip stderr line\n");
const sleepMs = Number(process.env.FAKE_PIP_SLEEP_MS ?? "0");
if (sleepMs > 0) await new Promise((resolve) => setTimeout(resolve, sleepMs));
process.exit(Number(process.env.FAKE_PIP_EXIT_CODE ?? "0"));
