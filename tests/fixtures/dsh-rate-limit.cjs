#!/usr/bin/env node
const fs = require("node:fs");
fs.readFileSync(0, "utf8");
if (process.argv.includes("danger-full-access")) {
  console.log(JSON.stringify({ type: "tool_call", tool: "shell", callId: "publish" }));
}
console.log(JSON.stringify({
  type: "final", reason: { kind: "error", error: { code: "RATE_LIMIT", retryAfterMs: 47000 } },
}));
process.exitCode = 1;
