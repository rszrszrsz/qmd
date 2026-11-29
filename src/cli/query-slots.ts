import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { openDatabase, isBusyError, type Database } from "../db.js";

export const querySlotDirectory = (): string => join(homedir(), ".cache", "qmd-query-slots");
export const querySlotPolicyPath = (): string => join(homedir(), ".config", "qmd", "query-slots");

function readOptionalFile(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8").trim();
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

export function resolveQuerySlotLimit(): number | undefined {
  const raw = process.env.QMD_QUERY_SLOTS ?? readOptionalFile(querySlotPolicyPath());
  if (raw === undefined) return undefined;
  const limit = Number(raw);
  if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(limit)) {
    throw new Error("QMD_QUERY_SLOTS (or ~/.config/qmd/query-slots) must be a positive integer");
  }
  return limit;
}

export type QuerySlot = { release(): void };

function tryAcquireSlot(path: string): QuerySlot | undefined {
  let db: Database | undefined;
  try {
    db = openDatabase(path, 0);
    db.exec("BEGIN IMMEDIATE");
    writeFileSync(path + ".pid", `${process.pid}\n`, { mode: 0o600 });
    const heldDb = db;
    let released = false;
    return {
      release() {
        if (released) return;
        released = true;
        heldDb.close();
      },
    };
  } catch (error) {
    db?.close();
    if (isBusyError(error)) return undefined;
    throw error;
  }
}

export async function acquireQuerySlot(command: string, signal: AbortSignal): Promise<QuerySlot | undefined> {
  if (!["query", "vsearch", "deep-search", "vector-search"].includes(command)) return undefined;
  const limit = resolveQuerySlotLimit();
  if (limit === undefined) return undefined;
  const directory = querySlotDirectory();
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  let reportedWaiting = false;
  while (true) {
    signal.throwIfAborted();
    const holders: string[] = [];
    for (let index = 0; index < limit; index++) {
      const path = join(directory, `${index}.sqlite`);
      const slot = tryAcquireSlot(path);
      if (slot) return slot;
      holders.push(readOptionalFile(path + ".pid") || "initializing");
    }
    if (!reportedWaiting) {
      process.stderr.write(`qmd: waiting for a query slot (limit ${limit}; recorded holder PIDs: ${holders.join(", ")})\n`);
      reportedWaiting = true;
    }
    try {
      await delay(100, undefined, { signal });
    } catch (error) {
      throw signal.reason ?? error;
    }
  }
}
