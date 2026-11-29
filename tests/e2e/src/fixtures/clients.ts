import { resolve } from "node:path";
import { run, type ComposeClient } from "vitecompose/core";
import { BoardClient, type ExecRunner } from "../../../../src/lib/board.ts";
import type { RexExecRunner } from "../../../../src/lib/rex.ts";
import type { RuntimeKind, WorkerRuntime } from "../../../../src/lib/runtime.ts";
import { createWorkerRuntime } from "../../../../src/lib/runtimes/index.ts";
import type { SwarmE2eConfig } from "../../compose.setup.ts";

export type WorkerName = "worker-1" | "worker-2" | "worker-3";

/** Declarative E2E worker topology — mirrors `tests/e2e/docker-compose.yaml`. */
export const WORKER_RUNTIME_KIND: Record<WorkerName, RuntimeKind> = {
  "worker-1": "herdr",
  "worker-2": "herdr",
  "worker-3": "rex",
};

export const ALL_WORKERS: readonly WorkerName[] = Object.keys(WORKER_RUNTIME_KIND) as WorkerName[];

export const CONTAINER_BOARD_URL = "http://board:4100/api/board";

export const VB_BIN = resolve(import.meta.dirname, "../../node_modules/.bin/vb");

function buildExecError(
  label: string,
  status: number | null,
  stdout: string,
  stderr: string,
): Error {
  const detail = stderr.trim() || stdout.trim() || `exit ${status ?? "?"}`;
  return Object.assign(new Error(`${label} failed: ${detail}`), {
    code: status,
    status,
    stdout,
    stderr,
  });
}

/**
 * Adapts `compose.exec` into the `RexExecRunner` / `ExecRunner` interface accepted by
 * `HerdrClient`, `RexClient`, and `BoardClient`, preserving exit codes and stdout/stderr
 * so error classifiers (`RexNotFoundError`, `BoardCommandError`, etc.) behave identically.
 */
export function createComposeExecRunner(compose: ComposeClient, service: string): RexExecRunner {
  return async (cmd, args, opts) => {
    const res = await compose.exec(service, [cmd, ...args], {
      ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      ...(opts?.stdin !== undefined ? { input: opts.stdin } : {}),
    });
    if (res.status !== 0) {
      throw buildExecError(
        `${cmd} ${args.join(" ")} on ${service}`,
        res.status,
        res.stdout,
        res.stderr,
      );
    }
    return { stdout: res.stdout, stderr: res.stderr };
  };
}

/**
 * Runs host-side `vb` commands via `vitecompose`'s non-blocking `run()`, forwarding
 * `BOARD_URL`, `BOARD_TOKEN`, and the test's `AbortSignal`.
 */
export function createHostBoardRunner(
  config: SwarmE2eConfig,
  opts?: { signal?: AbortSignal },
): ExecRunner {
  return async (cmd, args, runOpts) => {
    const res = await run(cmd, args, {
      env: {
        ...(runOpts?.env ?? process.env),
        BOARD_URL: config.boardUrl,
        BOARD_TOKEN: config.boardToken,
      },
      timeoutMs: runOpts?.timeoutMs ?? 30_000,
      signal: opts?.signal,
    });
    if (res.status !== 0) {
      throw buildExecError(`${cmd} ${args.join(" ")}`, res.status, res.stdout, res.stderr);
    }
    return { stdout: res.stdout, stderr: res.stderr };
  };
}

export function createHostBoardClient(
  config: SwarmE2eConfig,
  opts?: {
    signal?: AbortSignal;
    runner?: ExecRunner;
    onWarn?: (message: string) => void;
  },
): BoardClient {
  return new BoardClient(
    {
      url: config.boardUrl,
      binary: VB_BIN,
      onWarn: opts?.onWarn,
    },
    opts?.runner ?? createHostBoardRunner(config, { signal: opts?.signal }),
  );
}

export function createWorkerBoardClient(
  compose: ComposeClient,
  worker: WorkerName,
  opts?: { binary?: "vb" | "vercel"; url?: string },
): BoardClient {
  return new BoardClient(
    {
      url: opts?.url ?? CONTAINER_BOARD_URL,
      binary: opts?.binary ?? "vb",
    },
    createComposeExecRunner(compose, worker),
  );
}

/** Instantiates the real `HerdrRuntime` or `RexRuntime` for each E2E worker container. */
export function createWorkerRuntimes(compose: ComposeClient): Record<WorkerName, WorkerRuntime> {
  const runtimes = {} as Record<WorkerName, WorkerRuntime>;
  for (const worker of ALL_WORKERS) {
    const kind = WORKER_RUNTIME_KIND[worker];
    runtimes[worker] = createWorkerRuntime(
      { runtime: kind === "rex" ? { kind: "rex" } : { kind: "herdr", target: "local" } },
      { runner: createComposeExecRunner(compose, worker) },
    );
  }
  return runtimes;
}
