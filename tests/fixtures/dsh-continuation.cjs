#!/usr/bin/env node
const fs = require("node:fs");
const assert = require("node:assert/strict");
const args = process.argv;
assert.equal(args[args.indexOf("--permission-mode") + 1], "workspace-write");
assert.match(require("node:path").basename(process.cwd()), /^ks-dsh-/);
const patch = fs.readFileSync(args[args.indexOf("--patch") + 1], "utf8");
const prompt = fs.readFileSync(0, "utf8");
const partial = "---\nslug: test\n---\n\n## 已完成\n\n保留\n\n## 中断\n\n```ts\n## 伪标题\n截断";
function send(event, code = 1) {
  console.log(JSON.stringify(event));
  process.exitCode = code;
}
if (patch.includes("maxTokens: 65536")) {
  assert(!fs.existsSync("started"));
  fs.writeFileSync("started", "");
  send({ type: "error", message: "max_tokens must be <= 32768" });
} else {
  assert.match(patch, /maxTokens: 32768/);
  const round = Number(args.find(a => a.startsWith("long-"))?.slice(5) ?? 0);
  if (prompt.includes(partial) || (round && round < 4)) {
    if (!round) assert(!args.includes("--session-id"));
    send({ type: "final", sessionId: `long-${round + 1}`, reason: { kind: "max-tokens" }, text: `## 中断\n\n第${round + 1}段` });
  } else if (round === 4) {
    send({ type: "final", reason: { kind: "completed" }, text: "## 中断\n\n完整\n\n## 参考来源\n\n- 资料" }, 0);
  } else if (!args.includes("--session-id")) {
    assert(fs.existsSync("started"));
    assert(!fs.existsSync("interrupted"));
    fs.writeFileSync("interrupted", "");
    send({ type: "final", sessionId: "session-test", reason: { kind: "max-tokens" }, text: partial });
  } else {
    assert.equal(args[args.indexOf("--session-id") + 1], "session-test");
    assert.match(prompt, /## 中断/);
    if (fs.existsSync("interrupted")) {
      fs.unlinkSync("interrupted");
      send({ type: "final", reason: { kind: "completed" }, text: "## 错误小节" }, 0);
    } else {
      send({ type: "error", message: 'session "session-test" does not exist' });
    }
  }
}
