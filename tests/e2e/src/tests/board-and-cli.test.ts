import { waitFor } from "vitecompose/core";
import { expect } from "vitest";
import type { ExecRunner } from "../../../../src/lib/board.ts";
import { readAllMachineRegistryEntries } from "../../../../src/lib/registry.ts";
import { ALL_WORKERS, test } from "../fixtures/swarm-test.ts";

test("both `vb` and `vercel board` authenticate and run against the self-hosted container board without vercel login", async ({
  swarm,
}) => {
  // 1. Host-side `vb` against ephemeral host port via BoardClient
  const hostWhoami = await swarm.board.whoami();
  expect(String(hostWhoami.handle ?? "")).toContain("owner");

  // 2. Container-side `vercel board` against http://board:4100/api/board with NO ~/.config/com.vercel.cli login
  const vercelBoard = swarm.workerBoard("worker-1", { binary: "vercel" });
  const containerWhoami = await vercelBoard.whoami();
  expect(String(containerWhoami.handle ?? "")).toContain("owner");

  // 3. Verify `vercel board` can post and host `vb` can read back via Zod-validated BoardClient
  const postedId = await vercelBoard.postMessage("smoke", "hello from vercel cli", {
    asProfile: "cli-smoke",
  });
  expect(postedId).toBeTruthy();

  const readBack = await swarm.board.readThread(postedId);
  expect(readBack.message.text).toBe("hello from vercel cli");
});

test("workers automatically publish their capabilities to #swarm/registry on boot", async ({
  swarm,
}) => {
  // Wait for all workers to publish Zod-validated MachineRegistryEntry cards to #swarm/registry.
  const entries = await waitFor(
    () => readAllMachineRegistryEntries(swarm.board, "swarm/registry"),
    (list) => ALL_WORKERS.every((w) => list.some((entry) => entry.machine === w)),
    {
      timeoutMs: 30_000,
      intervalMs: 500,
      describe: "all workers publishing valid registry cards to #swarm/registry",
      summarize: (list) => list.map((e) => ({ machine: e.machine, runtime: e.runtime })),
    },
  );

  const byMachine = new Map(entries.map((entry) => [entry.machine, entry]));

  expect(byMachine.get("worker-1")?.projects.some((p) => p.slug === "demo-app")).toBe(true);
  expect(byMachine.get("worker-1")?.runtime).toBe("herdr");

  expect(byMachine.get("worker-2")?.projects.some((p) => p.slug === "demo-app")).toBe(true);
  expect(byMachine.get("worker-2")?.runtime).toBe("herdr");

  expect(byMachine.get("worker-3")?.projects.some((p) => p.slug === "demo-app")).toBe(true);
  expect(byMachine.get("worker-3")?.runtime).toBe("rex");
});

test("BoardClient.listTasks paginates across multiple pages with --after against real @vercel/board", async ({
  swarm,
}) => {
  // Use an unregistered project channel so workers do not claim these tasks while we paginate.
  const createdIds: string[] = [];
  for (let i = 1; i <= 12; i += 1) {
    const { id } = await swarm.createTask(
      "projects/pagination-test",
      `Paginated task #${String(i).padStart(2, "0")}`,
    );
    createdIds.push(id);
  }

  const pageArgs: string[][] = [];
  const warnings: string[] = [];
  const spyingRunner: ExecRunner = async (cmd, args, opts) => {
    pageArgs.push(args);
    return swarm.board.runner(cmd, args, opts);
  };

  const client = swarm.createBoardClient({
    runner: spyingRunner,
    onWarn: (msg) => warnings.push(msg),
  });

  // Page size 5 over 12 tasks => 5 + 5 + 2 (short final page must terminate cleanly even if cursor is non-null).
  const listed = await client.listTasks("projects/pagination-test", { state: "open", limit: 5 });

  expect(warnings).toEqual([]);
  expect(pageArgs.length).toBe(3);
  expect(pageArgs[0]).not.toContain("--after");
  expect(pageArgs[1]).toContain("--after");
  expect(pageArgs[2]).toContain("--after");

  const listedIds = listed.map((t) => t.id);
  expect(new Set(listedIds).size).toBe(12);
  for (const id of createdIds) {
    expect(listedIds).toContain(id);
  }

  // Also test exact multiple of page size (4 + 4 + 4 + 0 empty final page).
  pageArgs.length = 0;
  const listedExact = await client.listTasks("projects/pagination-test", {
    state: "open",
    limit: 4,
  });
  expect(warnings).toEqual([]);
  expect(pageArgs.length).toBe(4);
  expect(listedExact.length).toBe(12);
});
