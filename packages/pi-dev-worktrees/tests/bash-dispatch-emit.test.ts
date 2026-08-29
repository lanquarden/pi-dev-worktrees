/**
 * Tests for bash-dispatch emit behaviour: tool_execution_start captures the
 * original LLM command; tool_call emits pi.events.emit("pi-dev-worktrees:bash-dispatch")
 * with the flat dispatch payload.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

// ── Mocks ────────────────────────────────────────────────────────────────────

vi.mock("../src/devcontainer.js", () => ({
  probeContainer: vi.fn().mockReturnValue(false),
  tailContainerLog: vi.fn(),
  readStartupOutcome: vi.fn().mockReturnValue({ outcome: null }),
  findDevcontainerConfig: vi.fn().mockReturnValue(null),
  findContainerIdByLabel: vi.fn(),
  isComposeDevcontainerConfig: vi.fn().mockReturnValue(false),
  readDevcontainerAutostart: vi.fn().mockReturnValue({ status: "missing" }),
  readDevcontainerConfigFile: vi.fn().mockReturnValue({ ok: true, config: {} }),
  claimContainerStartup: vi.fn().mockReturnValue(true),
  releaseContainerStartup: vi.fn(),
  generateOverrideJson: vi.fn(),
  startContainer: vi.fn(),
  stopContainer: vi.fn(),
  clearStartupLog: vi.fn(),
  containerLogPath: vi.fn().mockReturnValue("/tmp/dc.log"),
}));

vi.mock("../src/dashboard-ui.js", () => ({
  registerDashboardUi: vi.fn(),
  setDashboardProjectRoot: vi.fn(),
  invalidateDashboardUi: vi.fn(),
}));

vi.mock("../src/dashboard-events.js", () => ({
  emitWorkspaceCreated: vi.fn(),
  emitWorkspaceSwitched: vi.fn(),
  emitWorkspaceOff: vi.fn(),
  emitWorkspaceRemoved: vi.fn(),
  emitDevcontainerStarting: vi.fn(),
  emitDevcontainerReady: vi.fn(),
  emitDevcontainerStopped: vi.fn(),
  emitStateUpdate: vi.fn(),
}));

vi.mock("../src/session.js", () => ({
  state: {},
  loadState: vi.fn().mockReturnValue({}),
  saveState: vi.fn(),
}));

vi.mock("../src/worktrees.js", () => ({
  ensureWtpYml: vi.fn().mockReturnValue(false),
  createOrTargetWorktree: vi.fn(),
  readWtpYml: vi.fn().mockReturnValue(null),
  writeWtpYml: vi.fn(),
  listHooks: vi.fn().mockReturnValue([]),
  addCommandHook: vi.fn(),
  removeHook: vi.fn(),
  formatHook: vi.fn(),
  listWtpWorktrees: vi.fn().mockReturnValue([]),
  shellEscapeArg: (s: string) => `'${s.replace(/'/g, "'\\''")}'`,
}));

vi.mock("../src/config.js", () => ({
  loadPluginConfig: vi.fn().mockReturnValue({}),
  areWorktreesEnabled: vi.fn().mockReturnValue(true),
  isDevcontainerEnabled: vi.fn().mockReturnValue(true),
  resolveWorktreeRoot: vi.fn().mockReturnValue(".pi/worktrees"),
  resolvePostCreateHooks: vi.fn().mockReturnValue([]),
  rtkLoadOrderAdvisoryMode: vi.fn().mockReturnValue("once"),
}));

vi.mock("../src/rtk-compat.js", () => ({
  detectRtkConflicts: vi.fn().mockResolvedValue(undefined),
  probeContainerRtk: vi.fn().mockResolvedValue(false),
}));

vi.mock("node:child_process", () => ({
  execSync: vi.fn().mockImplementation((cmd: string) => {
    if (cmd.includes("rev-parse")) return "/project";
    if (cmd.includes("remote get-url")) return "";
    if (cmd.includes("wtp")) throw new Error("not found");
    return "";
  }),
}));

vi.mock("node:fs", () => ({
  existsSync: vi.fn().mockReturnValue(false),
  readdirSync: vi.fn().mockReturnValue([]),
  statSync: vi.fn(),
}));

vi.mock("@earendil-works/pi-coding-agent", () => ({
  createLocalBashOperations: vi.fn().mockReturnValue({}),
}));

// ── Types ─────────────────────────────────────────────────────────────────────

type HandlerFn = (...args: any[]) => any;

interface MockPi {
  on: ReturnType<typeof vi.fn>;
  getCommands: ReturnType<typeof vi.fn>;
  getContext: ReturnType<typeof vi.fn>;
  registerCommand: ReturnType<typeof vi.fn>;
  registerTool: ReturnType<typeof vi.fn>;
  ui: {
    notify: ReturnType<typeof vi.fn>;
    setStatus: ReturnType<typeof vi.fn>;
  };
  events: {
    emit: ReturnType<typeof vi.fn>;
    on: ReturnType<typeof vi.fn>;
  };
  // Map of event name → registered handlers
  _handlers: Map<string, HandlerFn[]>;
  // Helper to invoke all handlers for an event
  _emit: (event: string, ...args: any[]) => Promise<void>;
}

function createMockPi(): MockPi {
  const handlers = new Map<string, HandlerFn[]>();

  const mock: MockPi = {
    _handlers: handlers,
    on: vi.fn((event: string, handler: HandlerFn) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    }),
    getCommands: vi.fn().mockReturnValue([]),
    getContext: vi.fn().mockReturnValue(null),
    registerCommand: vi.fn(),
    registerTool: vi.fn(),
    ui: {
      notify: vi.fn(),
      setStatus: vi.fn(),
    },
    events: {
      emit: vi.fn(),
      on: vi.fn(),
    },
    _emit: async (event: string, ...args: any[]) => {
      for (const handler of handlers.get(event) ?? []) {
        await handler(...args);
      }
    },
  };

  return mock;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function makeMockCtx(notifySpy: ReturnType<typeof vi.fn>) {
  return {
    cwd: "/project",
    mode: "rpc",
    hasUI: true,
    ui: {
      notify: notifySpy,
      setStatus: vi.fn(),
    },
    store: {
      get: vi.fn(),
      set: vi.fn(),
    },
  };
}

// ── Setup ─────────────────────────────────────────────────────────────────────

let pi: MockPi;

beforeEach(async () => {
  vi.clearAllMocks();
  pi = createMockPi();

  // Import and register handlers (fresh module per test is handled by vi.mock hoisting)
  const { default: register } = await import("../src/index.js");
  register(pi as any);

  // Fire session_start
  await pi._emit("session_start", {}, makeMockCtx(vi.fn()));
});

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("bash-dispatch emit", () => {
  it("emits bash-dispatch with rtkRewritten=true for RTK rewrite + container routing", async () => {
    const ctx = makeMockCtx(vi.fn());

    // Simulate tool_execution_start (LLM's original command)
    await pi._emit("tool_execution_start", {
      toolName: "bash",
      toolCallId: "tc-1",
      args: { command: "grep foo" },
    });

    // Simulate tool_call (RTK has already rewritten command)
    await pi._emit(
      "tool_call",
      {
        toolName: "bash",
        toolCallId: "tc-1",
        input: { command: "grep foo . | rtk compress" },
      },
      ctx,
    );

    expect(pi.events.emit).toHaveBeenCalledWith("pi-dev-worktrees:bash-dispatch", expect.objectContaining({
      toolCallId: "tc-1",
      llmCommand: "grep foo",
      rtkRewritten: true,
      rtkCommand: "grep foo . | rtk compress",
      routing: "host",
    }));
  });

  it("emits bash-dispatch with rtkRewritten=false when no RTK rewrite, host routing", async () => {
    const ctx = makeMockCtx(vi.fn());

    await pi._emit("tool_execution_start", {
      toolName: "bash",
      toolCallId: "tc-2",
      args: { command: "ls -la" },
    });

    await pi._emit(
      "tool_call",
      {
        toolName: "bash",
        toolCallId: "tc-2",
        input: { command: "ls -la" },
      },
      ctx,
    );

    expect(pi.events.emit).toHaveBeenCalledWith("pi-dev-worktrees:bash-dispatch", expect.objectContaining({
      toolCallId: "tc-2",
      llmCommand: "ls -la",
      rtkRewritten: false,
      rtkCommand: undefined,
      routing: "host",
    }));
  });

  it("emits bash-dispatch with routing=host for HOST: prefix escape hatch", async () => {
    const ctx = makeMockCtx(vi.fn());

    await pi._emit("tool_execution_start", {
      toolName: "bash",
      toolCallId: "tc-3",
      args: { command: "HOST:ls" },
    });

    await pi._emit(
      "tool_call",
      {
        toolName: "bash",
        toolCallId: "tc-3",
        input: { command: "HOST:ls" },
      },
      ctx,
    );

    expect(pi.events.emit).toHaveBeenCalledWith("pi-dev-worktrees:bash-dispatch", expect.objectContaining({
      routing: "host",
      rtkRewritten: false,
    }));
  });

  it("does NOT emit for non-bash tool calls", async () => {
    const ctx = makeMockCtx(vi.fn());

    await pi._emit("tool_execution_start", {
      toolName: "read_file",
      toolCallId: "tc-4",
      args: { path: "/some/file" },
    });

    await pi._emit(
      "tool_call",
      {
        toolName: "read_file",
        toolCallId: "tc-4",
        input: { path: "/some/file" },
      },
      ctx,
    );

    expect(pi.events.emit).not.toHaveBeenCalled();
  });

  it("clears pendingLlmCommands after tool_call completes", async () => {
    const ctx = makeMockCtx(vi.fn());

    await pi._emit("tool_execution_start", {
      toolName: "bash",
      toolCallId: "tc-5",
      args: { command: "echo hello" },
    });

    // First call consumes the pending entry
    await pi._emit(
      "tool_call",
      {
        toolName: "bash",
        toolCallId: "tc-5",
        input: { command: "echo hello" },
      },
      ctx,
    );

    pi.events.emit.mockClear();

    // Second call with same toolCallId — no pending entry, falls back to rtkCommand
    await pi._emit(
      "tool_call",
      {
        toolName: "bash",
        toolCallId: "tc-5",
        input: { command: "echo hello" },
      },
      ctx,
    );

    // Should still be called (with fallback), and rtkRewritten=false since llmCommand==rtkCommand
    expect(pi.events.emit).toHaveBeenCalledWith("pi-dev-worktrees:bash-dispatch", expect.objectContaining({
      rtkRewritten: false,
      llmCommand: "echo hello",
    }));
  });

  it("falls back to rtkCommand as llmCommand when no tool_execution_start fired", async () => {
    const ctx = makeMockCtx(vi.fn());

    // No tool_execution_start — simulate missing entry
    await pi._emit(
      "tool_call",
      {
        toolName: "bash",
        toolCallId: "tc-6",
        input: { command: "ls -la" },
      },
      ctx,
    );

    expect(pi.events.emit).toHaveBeenCalledWith("pi-dev-worktrees:bash-dispatch", expect.objectContaining({
      rtkRewritten: false,
      llmCommand: "ls -la",
    }));
  });

  it("does NOT store entry for non-bash tool in tool_execution_start", async () => {
    // tool_execution_start for non-bash should not store anything
    await pi._emit("tool_execution_start", {
      toolName: "write_file",
      toolCallId: "tc-7",
      args: { command: "something" },
    });

    const ctx = makeMockCtx(vi.fn());

    // If we then fire a bash tool_call with same id, it should fall back
    await pi._emit(
      "tool_call",
      {
        toolName: "bash",
        toolCallId: "tc-7",
        input: { command: "ls" },
      },
      ctx,
    );

    expect(pi.events.emit).toHaveBeenCalledWith("pi-dev-worktrees:bash-dispatch", expect.objectContaining({
      llmCommand: "ls",
      rtkRewritten: false,
    }));
  });

  it("uses llmCommand (not rtkCommand) in container when rtk not available in container", async () => {
    const { state } = await import("../src/session.js");
    const { readStartupOutcome, probeContainer } = await import("../src/devcontainer.js");
    const { probeContainerRtk } = await import("../src/rtk-compat.js");

    // Set devcontainer in starting state so the first tool_call triggers the
    // startup→ready transition and fires probeContainerRtk.
    (state as any).devcontainer = {
      enabled: true,
      starting: true,
      workspace: "/project",
      startedAt: Date.now(),
    };

    // Startup log reports success so the handler marks it ready immediately.
    vi.mocked(readStartupOutcome).mockReturnValue({
      outcome: "success",
      containerId: "abc123def456",
      remoteWorkspaceFolder: "/workspace",
      message: undefined,
    });

    // RTK is NOT available in the container.
    vi.mocked(probeContainerRtk).mockResolvedValue(false);
    vi.mocked(probeContainer).mockReturnValue(true);

    // Simulate pi-rtk-optimizer being loaded so the probe runs.
    pi.getCommands.mockReturnValue([{ name: "rtk" }]);

    const ctx = makeMockCtx(vi.fn());

    // First tool_call: triggers transition + fires async probeContainerRtk.
    await pi._emit("tool_execution_start", {
      toolName: "bash",
      toolCallId: "tc-probe",
      args: { command: "echo probe" },
    });
    await pi._emit(
      "tool_call",
      { toolName: "bash", toolCallId: "tc-probe", input: { command: "echo probe" } },
      ctx,
    );

    // Wait for probeContainerRtk to resolve and set containerRtkAvailable=false.
    await new Promise((r) => setTimeout(r, 50));

    pi.events.emit.mockClear();

    // Now fire an RTK-rewritten command. The original LLM command was "npm test";
    // RTK rewrote it to "npm test | rtk compress".
    await pi._emit("tool_execution_start", {
      toolName: "bash",
      toolCallId: "tc-rtk-fallback",
      args: { command: "npm test" },
    });

    const interceptInput = { command: "npm test | rtk compress" };
    await pi._emit(
      "tool_call",
      { toolName: "bash", toolCallId: "tc-rtk-fallback", input: interceptInput },
      ctx,
    );

    // Dispatch metadata should still record the RTK rewrite for the UI.
    expect(pi.events.emit).toHaveBeenCalledWith(
      "pi-dev-worktrees:bash-dispatch",
      expect.objectContaining({
        toolCallId: "tc-rtk-fallback",
        llmCommand: "npm test",
        rtkRewritten: true,
        rtkCommand: "npm test | rtk compress",
        rtk: "fallback",
        routing: "container",
      }),
    );

    // The mutated command must use the original llmCommand — no "rtk compress"
    // must appear in the final devcontainer exec wrapper.
    expect(interceptInput.command).toContain("npm test");
    expect(interceptInput.command).not.toContain("rtk compress");

    // Restore state so subsequent tests start clean.
    delete (state as any).devcontainer;
  });

  it("correlates out-of-order parallel bash results by toolCallId", async () => {
    const { state } = await import("../src/session.js");
    const { readStartupOutcome } = await import("../src/devcontainer.js");
    (state as any).devcontainer = { enabled: true, workspace: "/project", starting: false };
    vi.mocked(readStartupOutcome).mockReturnValue({
      outcome: "success",
      containerId: "abc123def456",
      remoteWorkspaceFolder: "/project",
    });
    const ctx = makeMockCtx(vi.fn());

    for (const [id, command] of [["parallel-a", "npm test"], ["parallel-b", "git status"]] as const) {
      await pi._emit("tool_execution_start", { toolName: "bash", toolCallId: id, args: { command } });
      await pi._emit("tool_call", { toolName: "bash", toolCallId: id, input: { command } }, ctx);
    }

    const resultHandler = pi._handlers.get("tool_result")![0];
    const host = await resultHandler({
      toolName: "bash", toolCallId: "parallel-b", content: [{ type: "text", text: "clean" }],
    });
    const container = await resultHandler({
      toolName: "bash", toolCallId: "parallel-a", content: [{ type: "text", text: "passed" }],
    });
    expect(host.content[0].text).toBe("[host]\nclean");
    expect(container.content[0].text).toBe("[container]\npassed");
    delete (state as any).devcontainer;
  });

  it("includes hasDevcontainer=false when no devcontainer in state", async () => {
    const ctx = makeMockCtx(vi.fn());

    await pi._emit("tool_execution_start", {
      toolName: "bash",
      toolCallId: "tc-8",
      args: { command: "pwd" },
    });

    await pi._emit(
      "tool_call",
      { toolName: "bash", toolCallId: "tc-8", input: { command: "pwd" } },
      ctx,
    );

    expect(pi.events.emit).toHaveBeenCalledWith("pi-dev-worktrees:bash-dispatch", expect.objectContaining({
      hasDevcontainer: false,
    }));
  });
});
