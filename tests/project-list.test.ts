import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../scripts/project.ts", import.meta.url));
const swarmConfig = fileURLToPath(new URL("../config/swarm.example.json", import.meta.url));

test("project:ls groups fields, abbreviates only home paths, and supports plain output", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "swarm-project-list-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const projectsConfig = join(dir, "projects.json");
  const home = "/home/example";
  const longPath = `projects/${"long-directory/".repeat(10)}my-app`;
  const project = {
    defaultMachine: "worker-machine",
    baseBranch: "main",
    repo: "example/my-app",
    reviewer: { enabled: false },
  };
  writeFileSync(
    projectsConfig,
    JSON.stringify({
      projects: {
        "my-app": { ...project, paths: { "worker-machine": `${home}/${longPath}` } },
        "at-home": { ...project, paths: { "worker-machine": home } },
        "outside-home": { ...project, paths: { "worker-machine": `${home}-other/my-app` } },
        "other-worker": { ...project, paths: { "rex-worker-machine": "/srv/my-app" } },
      },
    }),
  );
  const env = {
    ...process.env,
    HOME: home,
    SWARM_MACHINE: "worker-machine",
    SWARM_CONFIG_PATH: swarmConfig,
    PROJECTS_CONFIG_PATH: projectsConfig,
    FORCE_COLOR: undefined,
    NO_COLOR: "1",
  };
  const list = (forceColor?: string): string =>
    execFileSync(process.execPath, [script, "ls"], {
      encoding: "utf8",
      env: { ...env, FORCE_COLOR: forceColor },
    });

  const output = list();
  assert.match(output, /^Projects on worker-machine \(3\)\n\nmy-app\n/);
  assert.ok(output.includes(`  Path:     ~/${longPath}\n`));
  assert.match(output, /\n  Base: +main\n  Repo: +example\/my-app\n  Reviewer: off\n/);
  assert.match(output, /\nat-home\n  Path: +~\n/);
  assert.ok(output.includes(`  Path:     ${home}-other/my-app\n`));
  assert.ok(!output.includes("other-worker"));
  assert.ok(!output.includes("\u001b"));
  assert.ok(list("1").includes("\u001b[1m\u001b[36mmy-app"));
});
