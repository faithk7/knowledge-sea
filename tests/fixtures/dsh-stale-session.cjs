#!/usr/bin/env node
process.stdin.resume();
process.stdin.on("end", () => {
  const stale = process.argv.includes("--session-id");
  require("node:fs").writeFileSync(stale ? "stale" : "fresh", "");
  console.log(JSON.stringify({ type: "error", message: stale ? 'session "dead" does not exist' : "fatal-after-clear" }));
  process.exitCode = 1;
});
