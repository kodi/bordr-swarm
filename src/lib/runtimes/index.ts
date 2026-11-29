import { resolveMachineRuntime, type MachineConfig } from "../config.ts";
import { HerdrClient } from "../herdr.ts";
import { RexClient, type RexExecRunner } from "../rex.ts";
import type { WorkerRuntime } from "../runtime.ts";
import { HerdrRuntime } from "./herdr-runtime.ts";
import { RexRuntime, type RexRuntimeOptions } from "./rex-runtime.ts";

export { HerdrRuntime, RexRuntime, type RexRuntimeOptions };

export interface CreateWorkerRuntimeOptions {
  /** Custom command runner for Herdr/Rex CLI invocations (e.g. Docker container exec in E2E). */
  runner?: RexExecRunner;
  rex?: RexRuntimeOptions;
}

export function createWorkerRuntime(
  machineCfg: Partial<Pick<MachineConfig, "runtime" | "herdrTarget">>,
  opts?: CreateWorkerRuntimeOptions,
): WorkerRuntime {
  const rt = resolveMachineRuntime(machineCfg);
  if (rt.kind === "rex") {
    return new RexRuntime(new RexClient({ binary: rt.binary }, opts?.runner), opts?.rex);
  }
  return new HerdrRuntime(new HerdrClient({ target: rt.target }, opts?.runner));
}
