import { appendFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { acquireQuerySlot, resolveQuerySlotLimit, querySlotDirectory } from "../../src/cli/query-slots.ts";

const [command = "query", duration = "200", barrier] = process.argv.slice(2);
const controller = new AbortController();
let exitSignal: "SIGINT" | "SIGTERM" | undefined;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    exitSignal = signal;
    controller.abort(new Error(`Shutdown requested by ${signal}`));
  });
}
function event(type: string): void {
  const row = JSON.stringify({ type, pid: process.pid });
  appendFileSync(join(homedir(), "slot-events.jsonl"), row + "\n");
  console.log(row);
}

try {
  if (command === "policy") {
    console.log(JSON.stringify({ limit: resolveQuerySlotLimit() ?? null, directory: querySlotDirectory() }));
  } else {
    event("ready");
    while (barrier && !existsSync(barrier)) await delay(10);
    const slot = await acquireQuerySlot(command, controller.signal);
    event("enter");
    try {
      await delay(Number(duration), undefined, { signal: controller.signal });
    } finally {
      event("leave");
      slot?.release();
    }
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = exitSignal === "SIGINT" ? 130 : controller.signal.aborted ? 143 : 1;
}
