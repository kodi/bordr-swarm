import { injectStack, test as composeTest } from "vitecompose";
import { waitFor, type ComposeClient } from "vitecompose/core";
import {
  normalizeBoardTask,
  type BoardClient,
  type BoardMessage,
  type BoardTask,
  type BoardTaskState,
  type ExecRunner,
} from "../../../../src/lib/board.ts";
import { shortTaskId, workerBoardProfile } from "../../../../src/lib/routing.ts";
import type { LiveAgent, RuntimeTab, WorkerRuntime } from "../../../../src/lib/runtime.ts";
import {
  PersistedDispatcherStateSchema,
  SwarmConfigSchema,
  type PersistedDispatcherState,
} from "../../../../src/lib/schemas.ts";
import type { SwarmE2eConfig } from "../../compose.setup.ts";
import {
  ALL_WORKERS,
  CONTAINER_BOARD_URL,
  WORKER_RUNTIME_KIND,
  createHostBoardClient,
  createHostBoardRunner,
  createWorkerBoardClient,
  createWorkerRuntimes,
  type WorkerName,
} from "./clients.ts";

export {
  ALL_WORKERS,
  CONTAINER_BOARD_URL,
  WORKER_RUNTIME_KIND,
  shortTaskId,
  workerBoardProfile,
  type WorkerName,
};

const WORKER_SWARM_CONFIG_PATH = "/var/lib/swarm/config/swarm.json";

export type E2eTaskSnapshot = {
  id: string;
  channel: string;
  state: BoardTaskState;
  text: string;
  labels: Record<string, string>;
  assignee?: string;
  replies: BoardMessage[];
};

export type SwarmFixture = {
  config: SwarmE2eConfig;
  /** Host-side `BoardClient` wired to the test stack and test `AbortSignal`. */
  board: BoardClient;
  /** Create a custom host-side `BoardClient` (e.g. with a spying runner or `onWarn` hook). */
  createBoardClient: (opts?: {
    runner?: ExecRunner;
    onWarn?: (message: string) => void;
  }) => BoardClient;
  /** Container-side `BoardClient` executing `vb` or `vercel board` inside a worker container. */
  workerBoard: (worker: WorkerName, opts?: { binary?: "vb" | "vercel" }) => BoardClient;
  /** Real `HerdrRuntime` or `RexRuntime` wired to the given worker container. */
  workerRuntime: (worker: WorkerName) => WorkerRuntime;
  createTask: (
    channel: string,
    text: string,
    opts?: { labels?: readonly string[]; asProfile?: string },
  ) => Promise<BoardTask>;
  readTask: (taskId: string) => Promise<E2eTaskSnapshot>;
  waitForTaskState: (
    taskId: string,
    expected: BoardTaskState | readonly BoardTaskState[],
    opts?: { timeoutMs?: number },
  ) => Promise<E2eTaskSnapshot>;
  listWorkerTabs: (worker: WorkerName) => Promise<RuntimeTab[]>;
  closeWorkerTab: (
    worker: WorkerName,
    tab: string | Pick<RuntimeTab, "tabId" | "groupId">,
  ) => Promise<void>;
  listWorkerAgents: (worker: WorkerName) => Promise<LiveAgent[]>;
  readDispatcherState: (worker: WorkerName) => Promise<PersistedDispatcherState | null>;
  readDispatcherLog: (worker: WorkerName) => Promise<string>;
  setWorkerIntervals: (
    worker: WorkerName,
    opts: { pollSeconds: number; reconcileSeconds: number },
  ) => Promise<void>;
  stopDispatcher: (worker: WorkerName, opts?: { kill?: boolean }) => Promise<void>;
  startDispatcher: (worker: WorkerName) => Promise<void>;
  restartDispatcher: (worker: WorkerName, opts?: { kill?: boolean }) => Promise<void>;
  releaseGate: (worker: WorkerName, gatePath: string) => Promise<void>;
};

async function execWorkerChecked(
  compose: ComposeClient,
  worker: WorkerName,
  args: readonly string[],
  opts?: { input?: string },
): Promise<string> {
  const res = await compose.exec(worker, args, opts);
  if (res.status !== 0) {
    throw new Error(
      `${args.join(" ")} failed on ${worker}: stdout=${res.stdout} stderr=${res.stderr}`,
    );
  }
  return res.stdout;
}

async function resetSwarmEnvironment(
  compose: ComposeClient,
  config: SwarmE2eConfig,
): Promise<void> {
  // 1. Stop dispatchers, close any open Herdr/Rex tabs, wipe state/logs/gates, and reset scratch
  //    repos in parallel across all workers — avoiding full Docker container restarts per test.
  await Promise.all(
    ALL_WORKERS.map((worker) =>
      execWorkerChecked(compose, worker, ["dispatcher-ctl", "reset", "--no-start"]),
    ),
  );

  // 2. Wipe in-memory Board state while no dispatcher is polling or publishing.
  const res = await fetch(`${config.boardOrigin}/__test/reset`, { method: "POST" });
  if (!res.ok) {
    throw new Error(`Failed to reset board server: HTTP ${res.status}`);
  }

  // 3. Start all dispatchers freshly against the clean Board.
  await Promise.all(
    ALL_WORKERS.map((worker) => execWorkerChecked(compose, worker, ["dispatcher-ctl", "start"])),
  );
}

export const test = composeTest.extend(
  "swarm",
  async ({ compose, fileCompose, evidence, signal }) => {
    const config = injectStack("swarmE2e");
    evidence.markSensitive(config.boardToken);
    evidence.watchServices({
      services: ["board", ...ALL_WORKERS],
      tailLines: 120,
    });

    await resetSwarmEnvironment(fileCompose, config);

    const hostRunner = createHostBoardRunner(config, { signal });
    const board = createHostBoardClient(config, { runner: hostRunner });
    const unsignaledBoard = createHostBoardClient(config);
    const runtimes = createWorkerRuntimes(compose);

    evidence.add("board tasks snapshot", async () => {
      try {
        const tasks = await unsignaledBoard.listTasks("projects/", { state: "all" });
        return JSON.stringify(tasks, null, 2);
      } catch (error) {
        return `could not list tasks: ${String(error)}`;
      }
    });

    const readTask = async (taskId: string): Promise<E2eTaskSnapshot> => {
      const thread = await board.readThread(taskId);
      const task = normalizeBoardTask(thread.message);
      if (!task) {
        throw new Error(
          `readThread(${taskId}) returned message without task metadata: ${JSON.stringify(thread.message)}`,
        );
      }
      return {
        id: task.id,
        channel: task.channel,
        state: task.state,
        text: task.text,
        labels: task.labels,
        assignee: task.assignee,
        replies: thread.replies,
      };
    };

    const runDispatcherCtl = async (worker: WorkerName, args: readonly string[]): Promise<void> => {
      await execWorkerChecked(compose, worker, ["dispatcher-ctl", ...args]);
    };

    const swarm: SwarmFixture = {
      config,
      board,
      createBoardClient: (opts) =>
        createHostBoardClient(config, {
          signal,
          runner: opts?.runner ?? hostRunner,
          onWarn: opts?.onWarn,
        }),
      workerBoard: (worker, opts) => createWorkerBoardClient(compose, worker, opts),
      workerRuntime: (worker) => runtimes[worker],
      createTask: (channel, text, opts) => board.createTask(channel, text, opts),
      readTask,
      waitForTaskState: async (taskId, expected, opts) => {
        const allowed = new Set<BoardTaskState>(Array.isArray(expected) ? expected : [expected]);
        const terminal = new Set<BoardTaskState>(["completed", "failed", "canceled"]);
        return waitFor(
          () => readTask(taskId),
          (task) => {
            if (allowed.has(task.state)) return true;
            if (terminal.has(task.state)) {
              throw new Error(
                `Task ${taskId} reached unexpected terminal state "${task.state}" while waiting for [${[...allowed].join(", ")}]`,
              );
            }
            return false;
          },
          {
            timeoutMs: opts?.timeoutMs ?? 60_000,
            intervalMs: 250,
            signal,
            describe: `task ${taskId} to reach state [${[...allowed].join(", ")}]`,
            summarize: (task) => ({
              id: task.id,
              state: task.state,
              assignee: task.assignee,
              replies: task.replies.length,
            }),
          },
        );
      },
      listWorkerTabs: (worker) => runtimes[worker].listTabs(),
      closeWorkerTab: (worker, tab) =>
        runtimes[worker].close(typeof tab === "string" ? { tabId: tab } : tab),
      listWorkerAgents: (worker) => runtimes[worker].listLiveAgents(),
      readDispatcherState: async (worker) => {
        const res = await compose.exec(worker, [
          "sh",
          "-c",
          `cat /var/lib/swarm/dispatcher-${worker}.json 2>/dev/null || true`,
        ]);
        const trimmed = res.stdout.trim();
        if (!trimmed) return null;
        return PersistedDispatcherStateSchema.parse(JSON.parse(trimmed));
      },
      readDispatcherLog: async (worker) => {
        const res = await compose.exec(worker, [
          "sh",
          "-c",
          "cat /tmp/dispatcher.log 2>/dev/null || true",
        ]);
        return res.stdout;
      },
      setWorkerIntervals: async (worker, opts) => {
        const raw = await execWorkerChecked(compose, worker, ["cat", WORKER_SWARM_CONFIG_PATH]);
        const parsed = SwarmConfigSchema.parse(JSON.parse(raw));
        const updated = SwarmConfigSchema.parse({
          ...parsed,
          workerDefaults: {
            ...parsed.workerDefaults,
            pollIntervalSeconds: opts.pollSeconds,
            reconcileIntervalSeconds: opts.reconcileSeconds,
          },
        });
        await execWorkerChecked(
          compose,
          worker,
          ["sh", "-c", `cat > ${WORKER_SWARM_CONFIG_PATH}`],
          { input: `${JSON.stringify(updated, null, 2)}\n` },
        );
      },
      stopDispatcher: async (worker, opts) => {
        await runDispatcherCtl(worker, opts?.kill ? ["stop", "--kill"] : ["stop"]);
      },
      startDispatcher: async (worker) => {
        await runDispatcherCtl(worker, ["start"]);
      },
      restartDispatcher: async (worker, opts) => {
        await runDispatcherCtl(worker, opts?.kill ? ["restart", "--kill"] : ["restart"]);
      },
      releaseGate: async (worker, gatePath) => {
        await execWorkerChecked(compose, worker, ["touch", gatePath]);
      },
    };

    return swarm;
  },
);
