import { resolve } from "node:path";
import { injectStack, test as composeTest } from "vitecompose";
import { runChecked, waitFor, type ComposeClient } from "vitecompose/core";
import type { SwarmE2eConfig } from "../../compose.setup.ts";

export type WorkerName = "worker-1" | "worker-2" | "worker-3";

const ALL_WORKERS: readonly WorkerName[] = ["worker-1", "worker-2", "worker-3"];
const REX_WORKERS = new Set<WorkerName>(["worker-3"]);

export type E2eTaskSnapshot = {
  id: string;
  channel: string;
  state: string;
  text: string;
  assignee?: string;
  replies: Array<{ id: string; text: string; profile?: string | null }>;
};

export type SwarmFixture = {
  config: SwarmE2eConfig;
  vbBin: string;
  vb: (
    args: readonly string[],
    opts?: { asProfile?: string; timeoutMs?: number },
  ) => Promise<string>;
  vbJson: <T = Record<string, unknown>>(
    args: readonly string[],
    opts?: { asProfile?: string; timeoutMs?: number },
  ) => Promise<T>;
  createTask: (
    channel: string,
    text: string,
    opts?: { labels?: readonly string[]; asProfile?: string },
  ) => Promise<{ id: string }>;
  readTask: (taskId: string) => Promise<E2eTaskSnapshot>;
  waitForTaskState: (
    taskId: string,
    expected: string | readonly string[],
    opts?: { timeoutMs?: number },
  ) => Promise<E2eTaskSnapshot>;
  listWorkerTabs: (worker: WorkerName) => Promise<Array<{ tab_id: string; label: string }>>;
  closeWorkerTab: (worker: WorkerName, tabId: string) => Promise<void>;
  listWorkerAgents: (
    worker: WorkerName,
  ) => Promise<Array<{ name?: string; agent_status: string; tab_id?: string }>>;
  readDispatcherState: (worker: WorkerName) => Promise<Record<string, unknown> | null>;
  readDispatcherLog: (worker: WorkerName) => Promise<string>;
  stopDispatcher: (worker: WorkerName, opts?: { kill?: boolean }) => Promise<void>;
  startDispatcher: (worker: WorkerName) => Promise<void>;
  restartDispatcher: (worker: WorkerName, opts?: { kill?: boolean }) => Promise<void>;
  releaseGate: (worker: WorkerName, gatePath: string) => Promise<void>;
};

const VB_BIN = resolve(import.meta.dirname, "../../node_modules/.bin/vb");

export function shortTaskId(taskId: string): string {
  const msgUuid = /^msg_([a-zA-Z0-9]{8})/.exec(taskId);
  if (msgUuid?.[1]) return msgUuid[1];
  return taskId.replace(/^#/, "").slice(0, 12);
}

function parseTaskSnapshot(raw: Record<string, unknown>): E2eTaskSnapshot {
  const msg = (raw.message ?? raw) as Record<string, unknown>;
  const taskMeta = (msg.task ?? {}) as Record<string, unknown>;
  const claim = (taskMeta.claim ?? {}) as Record<string, unknown>;
  const rawReplies = Array.isArray(raw.replies)
    ? (raw.replies as Array<Record<string, unknown>>)
    : [];

  const assignee =
    typeof claim.profile === "string"
      ? claim.profile
      : typeof claim.actor === "string"
        ? claim.actor
        : typeof claim.by === "string"
          ? claim.by
          : undefined;

  return {
    id: String(msg.id ?? ""),
    channel: String(msg.channel ?? ""),
    state: String(taskMeta.state ?? "unknown").toLowerCase(),
    text: String(msg.text ?? ""),
    assignee,
    replies: rawReplies.map((r) => {
      const by = (r.by ?? {}) as Record<string, unknown>;
      return {
        id: String(r.id ?? ""),
        text: String(r.text ?? ""),
        profile: typeof by.profile === "string" ? by.profile : null,
      };
    }),
  };
}

async function execWorkerChecked(
  compose: ComposeClient,
  worker: WorkerName,
  args: readonly string[],
): Promise<void> {
  const res = await compose.exec(worker, args);
  if (res.status !== 0) {
    throw new Error(
      `${args.join(" ")} failed on ${worker}: stdout=${res.stdout} stderr=${res.stderr}`,
    );
  }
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
      services: ["board", "worker-1", "worker-2", "worker-3"],
      tailLines: 120,
    });

    await resetSwarmEnvironment(fileCompose, config);

    const runVb = async (
      args: readonly string[],
      opts?: { asProfile?: string; timeoutMs?: number; unsignaled?: boolean },
    ): Promise<string> => {
      const fullArgs = [...args, "--url", config.boardUrl];
      if (opts?.asProfile) {
        fullArgs.push("--as", opts.asProfile);
      }
      const result = await runChecked(VB_BIN, fullArgs, {
        env: { ...process.env, BOARD_URL: config.boardUrl, BOARD_TOKEN: config.boardToken },
        timeoutMs: opts?.timeoutMs ?? 30_000,
        signal: opts?.unsignaled ? undefined : signal,
      });
      return result.stdout;
    };

    const vbJson = async <T = Record<string, unknown>>(
      args: readonly string[],
      opts?: { asProfile?: string; timeoutMs?: number; unsignaled?: boolean },
    ): Promise<T> => {
      const stdout = await runVb([...args, "--json"], opts);
      return JSON.parse(stdout.trim()) as T;
    };

    evidence.add("board tasks snapshot", async () => {
      try {
        return await runVb(["tasks", "projects/", "--state", "all", "--json"], {
          unsignaled: true,
        });
      } catch (error) {
        return `could not list tasks: ${String(error)}`;
      }
    });

    const readTask = async (taskId: string): Promise<E2eTaskSnapshot> => {
      const raw = await vbJson<Record<string, unknown>>(["read", taskId]);
      return parseTaskSnapshot(raw);
    };

    const runDispatcherCtl = async (worker: WorkerName, args: readonly string[]): Promise<void> => {
      const res = await compose.exec(worker, ["dispatcher-ctl", ...args]);
      if (res.status !== 0) {
        throw new Error(
          `dispatcher-ctl ${args.join(" ")} failed on ${worker}: stdout=${res.stdout} stderr=${res.stderr}`,
        );
      }
    };

    const swarm: SwarmFixture = {
      config,
      vbBin: VB_BIN,
      vb: (args, opts) => runVb(args, opts),
      vbJson: (args, opts) => vbJson(args, opts),
      createTask: async (channel, text, opts) => {
        const args = ["tasks", "create", channel, text];
        for (const label of opts?.labels ?? []) {
          args.push("--label", label);
        }
        const raw = await vbJson<Record<string, unknown>>(args, { asProfile: opts?.asProfile });
        const msg = (raw.task ?? raw.message ?? raw) as Record<string, unknown>;
        const id = String(msg.id ?? "");
        if (!id) {
          throw new Error(`Unexpected tasks create response: ${JSON.stringify(raw)}`);
        }
        return { id };
      },
      readTask,
      waitForTaskState: async (taskId, expected, opts) => {
        const allowed = new Set(Array.isArray(expected) ? expected : [expected]);
        const terminal = new Set(["completed", "failed", "canceled"]);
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
      listWorkerTabs: async (worker) => {
        if (REX_WORKERS.has(worker)) {
          const lsRes = await compose.exec(worker, ["rex", "ls", "--json"]);
          if (lsRes.status !== 0) {
            throw new Error(`rex ls failed on ${worker}: ${lsRes.stderr}`);
          }
          const sessions =
            (
              JSON.parse(lsRes.stdout) as {
                sessions?: Array<{ session_id: string; label: string }>;
              }
            ).sessions ?? [];
          const tabs: Array<{ tab_id: string; label: string }> = [];
          for (const s of sessions) {
            const winRes = await compose.exec(worker, [
              "rex",
              "window",
              "ls",
              "-s",
              s.session_id,
              "--json",
            ]);
            if (winRes.status !== 0) continue;
            const wins =
              (
                JSON.parse(winRes.stdout) as {
                  windows?: Array<{ window_id: string; label: string }>;
                }
              ).windows ?? [];
            for (const w of wins) {
              tabs.push({ tab_id: w.window_id, label: w.label });
            }
          }
          return tabs;
        }
        const res = await compose.exec(worker, ["herdr", "tab", "list"]);
        if (res.status !== 0) {
          throw new Error(`herdr tab list failed on ${worker}: ${res.stderr}`);
        }
        const parsed = JSON.parse(res.stdout) as {
          result?: { tabs?: Array<{ tab_id: string; label: string }> };
        };
        return parsed.result?.tabs ?? [];
      },
      closeWorkerTab: async (worker, tabId) => {
        if (REX_WORKERS.has(worker)) {
          const res = await compose.exec(worker, ["rex", "window", "close", tabId]);
          if (res.status !== 0) {
            throw new Error(`rex window close ${tabId} failed on ${worker}: ${res.stderr}`);
          }
          return;
        }
        const res = await compose.exec(worker, ["herdr", "tab", "close", tabId]);
        if (res.status !== 0) {
          throw new Error(`herdr tab close ${tabId} failed on ${worker}: ${res.stderr}`);
        }
      },
      listWorkerAgents: async (worker) => {
        const res = await compose.exec(worker, ["herdr", "agent", "list"]);
        if (res.status !== 0) {
          throw new Error(`herdr agent list failed on ${worker}: ${res.stderr}`);
        }
        const parsed = JSON.parse(res.stdout) as {
          result?: { agents?: Array<{ name?: string; agent_status: string; tab_id?: string }> };
        };
        return parsed.result?.agents ?? [];
      },
      readDispatcherState: async (worker) => {
        const res = await compose.exec(worker, [
          "sh",
          "-c",
          `cat /var/lib/swarm/dispatcher-${worker}.json 2>/dev/null || true`,
        ]);
        const trimmed = res.stdout.trim();
        return trimmed ? (JSON.parse(trimmed) as Record<string, unknown>) : null;
      },
      readDispatcherLog: async (worker) => {
        const res = await compose.exec(worker, [
          "sh",
          "-c",
          "cat /tmp/dispatcher.log 2>/dev/null || true",
        ]);
        return res.stdout;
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
