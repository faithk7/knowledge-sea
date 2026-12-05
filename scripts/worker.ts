import { createWorkerLoop } from "../src/lib/worker/runner";

const worker = createWorkerLoop();
console.log(`Knowledge Sea worker started (${worker.owner})`);
process.on("SIGINT", () => { worker.stop(); process.exit(0); });
process.on("SIGTERM", () => { worker.stop(); process.exit(0); });
