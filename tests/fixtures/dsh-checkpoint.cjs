#!/usr/bin/env node
const fs = require("node:fs");
const assert = require("node:assert/strict");
const prompt = fs.readFileSync(0, "utf8");
const emit = event => console.log(JSON.stringify(event));
const sessionId = "checkpoint-session";
if (process.argv.includes("--session-id")) {
  assert.equal(process.argv[process.argv.indexOf("--session-id") + 1], sessionId);
  assert.equal(fs.readFileSync("evidence", "utf8"), process.cwd());
  assert.match(prompt, /上次研究中断/);
  emit({ type: "final", sessionId, reason: { kind: "completed" }, text: "## 结论\n\n已恢复研究材料。" });
} else if (prompt.includes("pause-repair")) {
  fs.writeFileSync("evidence", process.cwd());
  emit({ type: "session", sessionId });
  emit({ type: "final", sessionId, reason: { kind: "completed" }, text: "## 机制：提交\n\n先校验版本再提交修改。" });
} else {
  fs.writeFileSync("evidence", process.cwd());
  emit({ type: "session", sessionId });
  let step = 0;
  setInterval(() => {
    if (prompt.includes("keep-progressing")) emit({ type: "text", text: `正文片段 ${++step}` });
  }, 250);
}
