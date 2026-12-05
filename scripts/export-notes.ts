import { writeFileSync } from "node:fs";
import { stringify as stringifyYaml } from "yaml";
import { StateStore } from "../src/lib/store/state";

const state = new StateStore();
const notes = state.listNotes();
const replies = state.listReplies(notes.map((n) => n.id));
const rows = notes.map((note) => ({
  ...note,
  replies: replies.filter((r) => r.noteId === note.id).map(({ noteId: _noteId, sourcesJson, ...reply }) => ({ ...reply, sources: sourcesJson ? JSON.parse(sourcesJson) : [] })),
}));
const file = process.argv[2] ?? "notes-export.json";
if (file.endsWith(".md")) {
  const md = rows.map((note) => [
    `## ${note.kind === "question" ? "问题" : "笔记"}：${note.body}`,
    `- 文章：${note.slug}`,
    `- 状态：${note.status}`,
    `- 创建：${note.createdAt}`,
    note.quoteExact ? `> ${note.quoteExact}` : "",
    ...note.replies.map((r) => `\n**${r.author === "user" ? "用户" : "AI"}**（${r.createdAt}）\n\n${r.body}`),
  ].filter(Boolean).join("\n\n")).join("\n\n---\n\n");
  writeFileSync(file, `# Knowledge Sea 笔记导出\n\n${md}\n`);
} else if (file.endsWith(".yml") || file.endsWith(".yaml")) {
  writeFileSync(file, stringifyYaml({ exportedAt: new Date().toISOString(), notes: rows }));
} else {
  writeFileSync(file, JSON.stringify({ exportedAt: new Date().toISOString(), notes: rows }, null, 2));
}
console.log(`已导出 ${notes.length} 条笔记到 ${file}`);
