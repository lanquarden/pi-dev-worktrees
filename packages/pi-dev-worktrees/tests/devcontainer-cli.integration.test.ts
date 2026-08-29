/**
 * devcontainer-cli.integration.test.ts — end-to-end tests invoking the devcontainers CLI
 * against tiny fixture devcontainer folders. Verifies build, run, exec, and --build-no-cache.
 *
 * Skips automatically if Docker or devcontainer CLI is unavailable, or SKIP_INTEGRATION=1.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { join, basename } from "node:path";
import { tmpdir, homedir } from "node:os";

import {
  generateOverrideJson,
} from "../src/devcontainer.js";

function dockerOk(): boolean {
  try { execSync("docker info", { stdio: "ignore", timeout: 5000 }); return true; } catch { return false; }
}
function devcontainerOk(): boolean {
  try { execSync("devcontainer --help", { stdio: "ignore", timeout: 5000 }); return true; } catch { return false; }
}
const skip = process.env.SKIP_INTEGRATION === "1" || !dockerOk() || !devcontainerOk();

function shq(s: string): string { return `'${s.replace(/'/g, "'\\''")}'`; }

function up(workspace: string, overridePath: string, extra: string[] = []): { outcome: string; containerId?: string; remoteWorkspaceFolder?: string } {
  const cmd = [
    "devcontainer", "up",
    "--workspace-folder", workspace,
    "--override-config", overridePath,
    ...extra,
  ];
  const out = execSync(cmd.map(shq).join(" "), { encoding: "utf8", timeout: 180_000 });
  const lines = out.trim().split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (line.startsWith("{")) {
      try { return JSON.parse(line) as { outcome: string; containerId?: string; remoteWorkspaceFolder?: string }; } catch {}
    }
  }
  throw new Error("devcontainer up did not print outcome JSON");
}

function execById(containerId: string, cmd: string): string {
  const out = execSync(`devcontainer exec --container-id ${shq(containerId)} -- sh -c ${shq(cmd)}`, { encoding: "utf8", timeout: 60_000 });
  return out.trim();
}

// Use a separately created temp working copy for each suite to avoid collisions.
//
// The docker daemon may run on a host that cannot see this process's /tmp
// (e.g. when the tests execute inside a devcontainer with the host socket
// mounted). fixtureRoot() probes candidate roots with a trivial bind mount and
// returns the first one the daemon can actually see. Set PI_WT_DC_FIXTURE_DIR
// to force a location.
let fixtureRootDir: string | null = null;

type ProbeResult = "visible" | "invisible" | "inconclusive";

/**
 * Ask the daemon whether it can bind-mount `dir` from this machine.
 * "invisible" means a definitive bind-mount rejection; "inconclusive" covers
 * transient daemon errors (busy, timeout, image pull still running), which
 * the caller retries.
 */
function probeDir(dir: string): ProbeResult {
  const probe = join(dir, `.probe-${process.pid}-${Date.now()}`);
  mkdirSync(probe);
  try {
    execSync(
      `docker run --rm --mount source=${shq(probe)},target=/probe,type=bind alpine:3.19 true`,
      { stdio: "pipe", timeout: 180_000 },
    );
    return "visible";
  } catch (err) {
    const detail = String((err as { stderr?: string })?.stderr ?? "") + "\n" + String(err);
    if (detail.includes("bind source path does not exist") || detail.includes("invalid mount config")) {
      return "invisible";
    }
    return "inconclusive";
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}

function fixtureRoot(): string {
  if (process.env.PI_WT_DC_FIXTURE_DIR) return process.env.PI_WT_DC_FIXTURE_DIR;
  if (!dockerOk()) return tmpdir(); // suite will be skipped anyway
  if (fixtureRootDir) return fixtureRootDir;
  // Candidate 1: the process temp dir (normal dev machines and CI).
  // Candidate 2: $HOME/.pi (devcontainers that share the daemon's $HOME).
  // Candidate 3: repo-relative (sandboxes where only the repo checkout is
  // visible to the daemon, e.g. dind) — resolved from this file's location.
  const candidates = [
    tmpdir(),
    join(homedir(), ".pi", "dc-fixtures"),
    join(new URL("..", import.meta.url).pathname, ".pi", "dc-fixtures"),
  ];
  let tentative: string | null = null;
  for (const c of candidates) {
    mkdirSync(c, { recursive: true });
    let result: ProbeResult = "inconclusive";
    for (let attempt = 0; attempt < 3; attempt++) {
      result = probeDir(c);
      if (result !== "inconclusive") break;
      try { execSync("sleep 2", { stdio: "ignore" }); } catch { /* ignore */ }
    }
    if (result === "visible") { fixtureRootDir = c; return c; }
    if (result === "inconclusive" && !tentative) tentative = c;
  }
  // No candidate was definitively visible — keep the first one probed so
  // failures carry the usual, diagnosable bind-mount error.
  fixtureRootDir = tentative ?? tmpdir();
  return fixtureRootDir;
}

function makeScratch(): string {
  const dir = mkdtempSync(join(fixtureRoot(), "pi-wt-dc-fixture-"));
  mkdirSync(join(dir, ".pi"));
  return dir;
}

// Copies a fixture (tests/fixtures/<name>) into the scratch workspace
function scaffoldFixture(scratch: string, name: string): string {
  const srcBase = new URL(`./fixtures/${name}/`, import.meta.url).pathname;
  // Copy contents of the fixture directory into scratch root
  execSync(`cp -R ${shq(srcBase + ".")} ${shq(scratch)}`);
  return scratch;
}

// Note: Each describe.skipIf guards on global skip, and per-test use remove-existing to avoid reuse

describe.skipIf(skip)("devcontainer CLI fixture: image", () => {
  const ws = makeScratch();
  scaffoldFixture(ws, "image");
  let containerId: string | undefined;

  afterAll(() => { if (containerId) { try { execSync(`docker stop ${shq(containerId)}`); } catch {} } rmSync(ws, { recursive: true, force: true }); });

  it("builds and runs from image, and mount is transparent", () => {
    generateOverrideJson(ws);
    const override = join(ws, ".pi", "devcontainer.override.json");
    // Sanity: override should include base image
    const parsed = JSON.parse(readFileSync(override, "utf8"));
    expect(parsed.image || parsed.build || parsed.dockerFile || parsed.dockerComposeFile).toBeTruthy();

    const res = up(ws, override, ["--remove-existing-container"]);
    expect(res.outcome).toBe("success");
    expect(res.containerId).toBeTruthy();
    containerId = res.containerId;

    // create a file on host and read in container at same path
    const p = join(ws, "hello.txt");
    writeFileSync(p, "hi\n");
    const got = execById(containerId!, `cat ${shq(p)}`);
    expect(got).toBe("hi");
  });
});

describe.skipIf(skip)("devcontainer CLI fixture: dockerfile", () => {
  const ws = makeScratch();
  scaffoldFixture(ws, "dockerfile");
  let containerId: string | undefined;

  afterAll(() => { if (containerId) { try { execSync(`docker stop ${shq(containerId)}`); } catch {} } rmSync(ws, { recursive: true, force: true }); });

  it("builds from Dockerfile and sets a marker layer", () => {
    generateOverrideJson(ws);
    const override = join(ws, ".pi", "devcontainer.override.json");
    const res = up(ws, override, ["--remove-existing-container"]);
    expect(res.outcome).toBe("success");
    containerId = res.containerId;

    const marker = execById(containerId!, "cat /marker || true");
    // Marker exists only when Dockerfile RUN executed
    expect(marker).toContain("built-from-dockerfile");
  });
});

describe.skipIf(skip)("devcontainer CLI fixture: --build-no-cache forces rebuild", () => {
  const ws = makeScratch();
  scaffoldFixture(ws, "build-nocache");
  let containerId: string | undefined;

  afterAll(() => { if (containerId) { try { execSync(`docker stop ${shq(containerId)}`); } catch {} } rmSync(ws, { recursive: true, force: true }); });

  it("rebuilds image with --build-no-cache, changing ARG marker", () => {
    generateOverrideJson(ws);
    const override = join(ws, ".pi", "devcontainer.override.json");

    // First build without no-cache; marker should be "default"
    let res = up(ws, override, ["--remove-existing-container"]);
    expect(res.outcome).toBe("success");
    containerId = res.containerId;
    let marker = execById(containerId!, "cat /marker || true");
    expect(marker).toContain("marker=default");

    // Stop container, change build arg via override (simulate new build marker)
    try { execSync(`docker stop ${shq(containerId!)}`); } catch {}

    // Update devcontainer.json build args to a new value
    const dcPath = join(ws, ".devcontainer", "devcontainer.json");
    const cfg = JSON.parse(readFileSync(dcPath, "utf8"));
    cfg.build.args.BUILD_NO_CACHE_MARK = `changed-${Date.now()}`;
    writeFileSync(dcPath, JSON.stringify(cfg));

    // Re-generate override to capture any changes, then rebuild with --build-no-cache
    generateOverrideJson(ws, dcPath, true);
    res = up(ws, override, ["--remove-existing-container", "--build-no-cache"]);
    expect(res.outcome).toBe("success");
    containerId = res.containerId;

    marker = execById(containerId!, "cat /marker || true");
    expect(marker).toContain("changed-");
  });
});

// ── compose fixture (issue #20) ─────────────────────────────────────────────

// Reproduces issue #20: a compose service that mounts the workspace at a
// path different from the host. The generated override must preserve the
// declared workspaceFolder (the container-side CWD for lifecycle commands)
// instead of injecting the host path, which made postCreateCommand fail with
// "chdir to cwd (...host path...) failed: no such file or directory".
describe.skipIf(skip)("devcontainer CLI fixture: compose", () => {
  const ws = makeScratch();
  const base = basename(ws);
  mkdirSync(join(ws, ".devcontainer"));
  writeFileSync(
    join(ws, ".devcontainer", "devcontainer.json"),
    JSON.stringify({
      name: "fixture-compose",
      dockerComposeFile: "docker-compose.yml",
      service: "devcontainer",
      workspaceFolder: `/workspaces/${base}`,
      postCreateCommand: "pwd > .pi/postcreate-cwd.txt",
    }, null, 2),
  );
  writeFileSync(
    join(ws, ".devcontainer", "docker-compose.yml"),
    [
      "services:",
      "  devcontainer:",
      "    image: alpine:3.19",
      "    volumes:",
      `      - ..:/workspaces/${base}:cached`,
      "    command: sleep infinity",
      "",
    ].join("\n"),
  );
  let containerId: string | undefined;

  afterAll(() => { if (containerId) { try { execSync(`docker stop ${shq(containerId)}`); } catch {} } rmSync(ws, { recursive: true, force: true }); });

  it("keeps the declared workspaceFolder and runs lifecycle commands from the container path", () => {
    generateOverrideJson(ws);
    const override = join(ws, ".pi", "devcontainer.override.json");
    const parsed = JSON.parse(readFileSync(override, "utf8"));
    expect(parsed.dockerComposeFile).toBe("docker-compose.yml");
    expect(parsed.workspaceFolder).toBe(`/workspaces/${base}`);
    expect(parsed).not.toHaveProperty("workspaceMount");

    const res = up(ws, override, ["--remove-existing-container"]);
    expect(res.outcome).toBe("success");
    expect(res.containerId).toBeTruthy();
    expect(res.remoteWorkspaceFolder).toBe(`/workspaces/${base}`);
    containerId = res.containerId;

    // postCreateCommand must have run with the container-side workspace as CWD
    // (the file is addressed by its container path — for compose that differs
    // from the host path).
    expect(execById(containerId!, `cat /workspaces/${base}/.pi/postcreate-cwd.txt`)).toBe(`/workspaces/${base}`);
    // The extension wraps routed commands in `cd <remoteWorkspaceFolder> && cmd`
    // (see bash-intercept.ts); verify that target — the container-side
    // workspace — exists. (Bare `devcontainer exec` uses the container home
    // directory as its CWD, so it is not asserted here.)
    expect(execById(containerId!, `cd /workspaces/${base} && pwd`)).toBe(`/workspaces/${base}`);
  });
});
