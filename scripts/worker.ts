import { createWorkerLoop } from "../src/lib/worker/runner";

const worker = createWorkerLoop();
console.log(`Knowledge Sea worker started (owner=${worker.owner}, concurrency=${worker.concurrency})`);
const shutdown = () => {
  void worker.stop().then(() => process.exit(0));
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
