import { describe, expect, test } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const holderPath = join(dirname(fileURLToPath(import.meta.url)), "_helpers", "query-slot-holder.ts");
const tsxPath = join(process.cwd(), "node_modules", "tsx", "dist", "loader.mjs");
type Running = { child: ChildProcess; stdout: string; stderr: string; done: Promise<number | null> };
type Event = { type: string; pid: number };

async function until(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("Subprocess did not reach the expected slot state");
    await delay(10);
  }
}

function launch(home: string, limit: string | undefined, args: string[] = [], extraEnv: NodeJS.ProcessEnv = {}): Running {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, ...extraEnv };
  delete env.QMD_QUERY_SLOTS;
  if (limit !== undefined) env.QMD_QUERY_SLOTS = limit;
  const runnerArgs = "Bun" in globalThis ? [holderPath, ...args] : ["--import", tsxPath, holderPath, ...args];
  const child = spawn(process.execPath, runnerArgs, { env, stdio: ["ignore", "pipe", "pipe"] });
  const running: Running = { child, stdout: "", stderr: "", done: new Promise((resolve, reject) => {
    child.once("close", resolve);
    child.once("error", reject);
  }) };
  child.stdout!.on("data", (data: Buffer) => { running.stdout += data.toString(); });
  child.stderr!.on("data", (data: Buffer) => { running.stderr += data.toString(); });
  return running;
}

async function isolated(run: (home: string, children: Running[]) => Promise<void>): Promise<void> {
  const home = await mkdtemp(join(tmpdir(), "qmd-query-slots-"));
  const children: Running[] = [];
  try {
    await run(home, children);
  } finally {
    for (const child of children) child.child.kill("SIGKILL");
    await Promise.all(children.map((child) => child.done));
    await rm(home, { recursive: true, force: true });
  }
}

function maximumActive(home: string, children: Running[]): number {
  const pids = new Set(children.map((child) => child.child.pid));
  const events = readFileSync(join(home, "slot-events.jsonl"), "utf8").trim().split("\n")
    .map((line) => JSON.parse(line) as Event)
    .filter((event) => pids.has(event.pid) && (event.type === "enter" || event.type === "leave"));
  let active = 0;
  let maximum = 0;
  for (const event of events) {
    active += event.type === "enter" ? 1 : -1;
    maximum = Math.max(maximum, active);
    expect(active).toBeGreaterThanOrEqual(0);
  }
  expect(active).toBe(0);
  return maximum;
}

describe("machine-wide CLI query slots", () => {
  for (const limit of [1, 2]) {
    test(`simultaneous first acquisition never exceeds ${limit}`, async () => isolated(async (home, children) => {
      const barrier = join(home, "start");
      for (let index = 0; index < 6; index++) children.push(launch(home, String(limit), ["query", "150", barrier]));
      await until(() => children.every((child) => child.stdout.includes('"ready"')));
      writeFileSync(barrier, "go");
      expect(await Promise.all(children.map((child) => child.done))).toEqual(Array(6).fill(0));
      expect(maximumActive(home, children)).toBe(limit);
      expect(children.some((child) => child.stderr.includes("waiting for a query slot"))).toBe(true);
    }));
  }

  test("many waiters recover atomically after killing the actual owner", async () => isolated(async (home, children) => {
    const owner = launch(home, "1", ["query", "30000"]);
    children.push(owner);
    await until(() => owner.stdout.includes('"enter"'));
    expect(JSON.parse(owner.stdout.split("\n")[0]!).pid).toBe(owner.child.pid);
    const waiters = Array.from({ length: 6 }, () => launch(home, "1", ["vsearch", "100"]));
    children.push(...waiters);
    await until(() => waiters.every((child) => child.stderr.includes("waiting for a query slot")));
    owner.child.kill("SIGKILL");
    await owner.done;
    expect(await Promise.all(waiters.map((child) => child.done))).toEqual(Array(6).fill(0));
    expect(maximumActive(home, waiters)).toBe(1);
  }));

  for (const [signal, expectedCode] of [["SIGTERM", 143], ["SIGINT", 130]] as const) {
    test(`a waiting process cancels on ${signal} without entering or unlocking its live owner`, async () => isolated(async (home, children) => {
      const owner = launch(home, "1", ["query", "30000"]);
      children.push(owner);
      await until(() => owner.stdout.includes('"enter"'));
      const canceled = launch(home, "1");
      children.push(canceled);
      await until(() => canceled.stderr.includes("waiting for a query slot"));
      canceled.child.kill(signal);
      expect(await canceled.done).toBe(expectedCode);
      expect(canceled.stdout).not.toContain('"enter"');
      const next = launch(home, "1");
      children.push(next);
      await until(() => next.stderr.includes("waiting for a query slot"));
      expect(next.stdout).not.toContain('"enter"');
      owner.child.kill("SIGTERM");
      await owner.done;
      expect(await next.done).toBe(0);
    }));
  }

  test("different INDEX_PATH, XDG cache and project directories share the same slots", async () => isolated(async (home, children) => {
    const barrier = join(home, "start");
    for (const name of ["one", "two", "three"]) {
      children.push(launch(home, "1", ["query", "150", barrier], {
        INDEX_PATH: join(home, name, "index.sqlite"), XDG_CACHE_HOME: join(home, name, "cache"), QMD_CONFIG_DIR: join(home, name, ".qmd"),
      }));
    }
    await until(() => children.every((child) => child.stdout.includes('"ready"')));
    writeFileSync(barrier, "go");
    expect(await Promise.all(children.map((child) => child.done))).toEqual([0, 0, 0]);
    expect(maximumActive(home, children)).toBe(1);
  }));

  test("no policy is unlimited, local policy persists, and env overrides it", async () => isolated(async (home, children) => {
    const probe = async (limit?: string): Promise<number | null> => {
      const child = launch(home, limit, ["policy"]);
      children.push(child);
      expect(await child.done).toBe(0);
      return JSON.parse(child.stdout).limit;
    };
    expect(await probe()).toBeNull();
    mkdirSync(join(home, ".config", "qmd"), { recursive: true });
    writeFileSync(join(home, ".config", "qmd", "query-slots"), "1\n");
    expect(await probe()).toBe(1);
    expect(await probe("2")).toBe(2);
  }));

  test("invalid policy fails explicitly while lightweight commands never acquire", async () => isolated(async (home, children) => {
    for (const limit of ["", "0", "1.5", "2e0", "9007199254740992"]) {
      const child = launch(home, limit, ["query"]);
      children.push(child);
      expect(await child.done).toBe(1);
      expect(child.stderr).toContain("must be a positive integer");
    }
    for (const command of ["search", "get", "status", "ls", "embed", "doctor", "mcp"]) {
      const child = launch(home, "invalid", [command, "0"]);
      children.push(child);
      expect(await child.done).toBe(0);
    }
    expect(existsSync(join(home, ".cache", "qmd-query-slots"))).toBe(false);
  }));
});
