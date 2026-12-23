#!/usr/bin/env node
// Records the wrapped argv then runs the command with inherited stdio.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import process from "node:process";

const argv = process.argv.slice(2);
if (process.env.FAKE_WRAP_RECORD) writeFileSync(process.env.FAKE_WRAP_RECORD, JSON.stringify(argv), "utf8");
const child = spawn(argv[0], argv.slice(1), { stdio: "inherit", env: process.env });
child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 0);
});
