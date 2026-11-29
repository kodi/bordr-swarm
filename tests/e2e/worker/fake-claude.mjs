#!/usr/bin/env node
/**
 * Hermetic, provider-free fake `claude` CLI for real Herdr + Vercel Board E2E tests.
 *
 * - Announces Claude readiness markers + reports `idle` via Herdr's `pane.report_agent` Unix socket
 *   so real `herdr agent start --kind claude` succeeds deterministically.
 * - Reads the prompt delivered by `herdr agent prompt` over the PTY, reports `working`, reads the
 *   real task thread from the self-hosted Board using the real Board CLI (`vercel board` or `vb`),
 *   executes scripted directives found in the task text, and reports `idle`.
 *
 * Supported task directives:
 *   [sleep:<ms>]                  Wait `<ms>` milliseconds before completing (for crash/restart tests).
 *   [wait-file:<path>]            Wait until `<path>` exists before completing (deterministic gate).
 *   [commit:<filename>]           Create `<filename>` in the repo checkout and git commit it.
 *   [block:<reason>]              Block the task (`tasks block`) with `<reason>` and stay open.
 *   [fail-exit]                   Exit non-zero without completing (tests unexpected exit handling).
 *   [review-ready]                Reply with `STATUS: READY_FOR_REVIEW` instead of completing.
 *   [review-sleep:<ms>]           When running as reviewer (`BOARD_PROFILE=reviewer-*`), sleep `<ms>` before verdict.
 *   [review-wait-file:<path>]     When running as reviewer, wait until `<path>` exists before verdict.
 *   [review-verdict:<VERDICT>]    Reviewer verdict (`APPROVE` or `REQUEST_CHANGES`, defaults to `APPROVE`).
 */
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// Set /proc/<pid>/comm to "claude" so Herdr's process detector recognizes the pane as Claude Code.
process.title = "claude";

const BOARD_BIN = process.env.BOARD_CLI_BIN || "vercel";
const IS_VERCEL = BOARD_BIN === "vercel" || BOARD_BIN.endsWith("/vercel");

function runBoard(subArgs, { withProfile = false } = {}) {
  const args = IS_VERCEL ? ["board", ...subArgs] : [...subArgs];
  if (withProfile && process.env.BOARD_PROFILE) {
    args.push("--as", process.env.BOARD_PROFILE);
  }
  if (process.env.BOARD_URL) {
    args.push("--url", process.env.BOARD_URL);
  }
  return execFileSync(BOARD_BIN, args, {
    encoding: "utf8",
    env: process.env,
    timeout: 30_000,
  });
}

function reportRexState(state, kind) {
  if (process.env.HERDR_PANE_ID) return;
  const parts = [`state=${state}`, "app=claude-code"];
  if (kind) parts.push(`kind=${kind}`);
  process.stdout.write(`\x1b]7501;${parts.join(":")}\x1b\\`);
}

function reportAgentState(state, kind) {
  reportRexState(state, kind);
  return reportHerdrState(state);
}

function reportHerdrState(state) {
  const paneId = process.env.HERDR_PANE_ID;
  const socketPath = process.env.HERDR_SOCKET_PATH;
  if (!paneId || !socketPath) return Promise.resolve();

  const payload = `${JSON.stringify({
    id: `fake-claude:${process.pid}:${Date.now()}:${state}`,
    method: "pane.report_agent",
    params: {
      pane_id: paneId,
      source: "herdr:claude",
      agent: "claude",
      seq: Date.now() * 1000,
      state,
    },
  })}\n`;

  return new Promise((resolve) => {
    const sock = createConnection(socketPath);
    sock.setTimeout(2_000);
    sock.on("connect", () => sock.write(payload));
    sock.on("data", () => {
      sock.end();
      resolve();
    });
    sock.on("error", () => resolve());
    sock.on("timeout", () => {
      sock.destroy();
      resolve();
    });
  });
}

function normalizePrompt(raw) {
  return raw
    .replaceAll("\x1b[200~", "")
    .replaceAll("\x1b[201~", "")
    .replaceAll("\r\n", "\n")
    .replaceAll("\r", "\n")
    .trim();
}

function readPromptFromStdin(idleMs = 150) {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) {
      process.stdin.setRawMode(true);
    }
    process.stdin.resume();

    let buf = "";
    let timer = null;

    const finish = () => {
      if (timer) clearTimeout(timer);
      process.stdin.off("data", onData);
      if (process.stdin.isTTY) {
        process.stdin.setRawMode(false);
      }
      resolve(normalizePrompt(buf));
    };

    const onData = (chunk) => {
      buf += chunk.toString("utf8");
      if (timer) clearTimeout(timer);
      // Only settle once we received non-whitespace payload bytes.
      if (normalizePrompt(buf).length > 0) {
        timer = setTimeout(finish, idleMs);
      }
    };

    process.stdin.on("data", onData);
  });
}

function extractTaskId(prompt) {
  const match =
    prompt.match(/vercel board read\s+([A-Za-z0-9_-]+)/) ??
    prompt.match(/task\s+#?([A-Za-z0-9_-]+)/i) ??
    prompt.match(/msg_[A-Za-z0-9_-]+/);
  return match ? (match[1] ?? match[0]) : null;
}

async function waitForFile(filePath, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(filePath)) {
    if (Date.now() >= deadline) {
      throw new Error(`fake-claude: timed out waiting for gate file ${filePath}`);
    }
    await delay(50);
  }
}

async function handleTurn(prompt) {
  await reportAgentState("working");
  process.stdout.write("\x1b]0;⠂ Working\x07\n");

  const taskId = extractTaskId(prompt);
  if (!taskId) {
    process.stdout.write("fake-claude: could not find task ID in prompt\n");
    await reportAgentState("idle");
    return;
  }

  let taskText = "";
  try {
    const raw = runBoard(["read", taskId, "--json"]);
    const parsed = JSON.parse(raw);
    taskText = String(parsed?.message?.text ?? "");
  } catch (err) {
    process.stderr.write(
      `fake-claude: board read failed: ${err instanceof Error ? err.message : String(err)}\n`,
    );
  }

  const boardProfile = process.env.BOARD_PROFILE ?? "";
  const isReviewer = boardProfile.startsWith("reviewer-");

  if (isReviewer) {
    const reviewWaitMatch = taskText.match(/\[review-wait-file:([^\]]+)\]/);
    if (reviewWaitMatch) {
      await waitForFile(reviewWaitMatch[1].trim());
    }
    const reviewSleepMatch = taskText.match(/\[review-sleep:(\d+)\]/);
    if (reviewSleepMatch) {
      await delay(Number.parseInt(reviewSleepMatch[1], 10));
    }
    const verdictMatch = taskText.match(/\[review-verdict:(APPROVE|REQUEST_CHANGES)\]/i);
    const verdict = verdictMatch ? verdictMatch[1].toUpperCase() : "APPROVE";
    runBoard(
      [
        "reply",
        taskId,
        `fake-claude reviewer (${boardProfile}) reviewed task ${taskId}.\nVERDICT: ${verdict}`,
      ],
      { withProfile: true },
    );
    await reportAgentState("idle");
    process.stdout.write(
      "\x1b]0;✳ Claude Code\x07\n──────────────────────────────────────────────────────\n❯ \n──────────────────────────────────────────────────────\n",
    );
    return;
  }

  const waitMatch = taskText.match(/\[wait-file:([^\]]+)\]/);
  if (waitMatch) {
    await waitForFile(waitMatch[1].trim());
  }

  const sleepMatch = taskText.match(/\[sleep:(\d+)\]/);
  if (sleepMatch) {
    await delay(Number.parseInt(sleepMatch[1], 10));
  }

  if (taskText.includes("[fail-exit]")) {
    process.stdout.write("fake-claude: simulated fatal crash on task\n");
    process.exit(1);
  }

  const blockMatch = taskText.match(/\[block:([^\]]+)\]/);
  if (blockMatch) {
    runBoard(["tasks", "block", taskId, blockMatch[1].trim(), "--kind", "needs_input"], {
      withProfile: true,
    });
    await reportAgentState("idle");
    process.stdout.write("\x1b]0;✳ Claude Code\x07\n❯ \n");
    return;
  }

  const commitMatch = taskText.match(/\[commit:([^\]]+)\]/);
  if (commitMatch) {
    const filename = commitMatch[1].trim();
    writeFileSync(join(process.cwd(), filename), `created by ${boardProfile || "fake-claude"}\n`);
    execFileSync("git", ["add", filename], { stdio: "ignore" });
    execFileSync("git", ["commit", "-m", `task ${taskId}: add ${filename}`], { stdio: "ignore" });
  }

  const machine = process.env.SWARM_MACHINE ?? "worker";
  runBoard(["reply", taskId, `fake-claude (${boardProfile || machine}) processed task ${taskId}`], {
    withProfile: true,
  });

  if (taskText.includes("[review-ready]")) {
    runBoard(["reply", taskId, "Changes ready.\nSTATUS: READY_FOR_REVIEW"], { withProfile: true });
  } else {
    runBoard(["tasks", "complete", taskId, `Completed by fake-claude on ${machine}`], {
      withProfile: true,
    });
  }

  await reportAgentState("idle");
  process.stdout.write(
    "\x1b]0;✳ Claude Code\x07\n──────────────────────────────────────────────────────\n❯ \n──────────────────────────────────────────────────────\n",
  );
}

// Announce Claude UI prompt + idle state (Herdr socket + Rex OSC 7501).
process.stdout.write(
  "\x1b]0;✳ Claude Code\x07\n──────────────────────────────────────────────────────\n❯ \n──────────────────────────────────────────────────────\n",
);
await reportAgentState("idle");

// Multi-turn loop: stay interactive until the dispatcher closes the tab.
while (true) {
  const prompt = await readPromptFromStdin();
  if (!prompt) break;
  await handleTurn(prompt);
}
