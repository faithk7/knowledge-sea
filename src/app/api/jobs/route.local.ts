import { QueueStore } from "../../../lib/store/queue";

export async function GET() {
  const queue = new QueueStore();
  return Response.json({ jobs: queue.listJobs() });
}
