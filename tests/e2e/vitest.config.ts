import { ComposeReporter } from "vitecompose/node";
import { defineConfig } from "vitest/config";

const rawPool = Number.parseInt(process.env.VITECOMPOSE_POOL ?? "3", 10);
const maxWorkers = Number.isInteger(rawPool) && rawPool >= 1 ? rawPool : 3;

export default defineConfig({
  test: {
    include: ["src/tests/**/*.test.ts"],
    globalSetup: ["./compose.setup.ts"],
    reporters: [new ComposeReporter()],
    fileParallelism: maxWorkers > 1,
    maxWorkers,
    sequence: { concurrent: false },
    retry: 0,
    testTimeout: 120_000,
    teardownTimeout: 60_000,
  },
});
