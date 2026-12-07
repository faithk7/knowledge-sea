import { spawn, type ChildProcess } from "node:child_process";

let shuttingDown = false;
const detached = process.platform !== "win32";
const procs = [
  // Homebrew's pnpm shim is a shebang-less shell script; direct exec raises ENOEXEC.
  spawn("pnpm dev:web", { stdio: "inherit", detached, shell: true }),
  spawn("pnpm worker", { stdio: "inherit", detached, shell: true }),
];

function killTree(proc: ChildProcess, signal: NodeJS.Signals): void {
  if (!proc.pid) return;
  try {
    if (detached) process.kill(-proc.pid, signal);
    else proc.kill(signal);
  } catch {}
}

const shutdown = (exitCode = 0) => {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const p of procs) killTree(p, "SIGTERM");
  const force = setTimeout(() => {
    for (const p of procs) killTree(p, "SIGKILL");
    process.exit(exitCode);
  }, 2000);
  force.unref();
  Promise.all(
    procs.map((p) => (p.exitCode !== null ? Promise.resolve() : new Promise<void>((r) => p.once("exit", () => r())))),
  ).then(() => {
    clearTimeout(force);
    process.exit(exitCode);
  });
};

process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));
for (const p of procs) p.on("exit", (code) => {
  if (!shuttingDown && code !== 0) shutdown(code ?? 1);
});
