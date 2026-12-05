import { DeepSeekHarnessAdapter } from "./deepseek";
import type { HarnessAdapter } from "./types";

const adapters = new Map<string, HarnessAdapter>([[new DeepSeekHarnessAdapter().id, new DeepSeekHarnessAdapter()]]);

export function getHarnessAdapter(id: string): HarnessAdapter {
  const adapter = adapters.get(id);
  if (!adapter) throw new Error(`未知 Harness adapter：${id}`);
  return adapter;
}

export function registerHarnessAdapter(adapter: HarnessAdapter): void {
  adapters.set(adapter.id, adapter);
}
