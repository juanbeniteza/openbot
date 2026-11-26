import type { AgentEvent, AgentRuntimeSnapshot } from "@openbot/contracts/ipc";
import { describe, expect, it } from "vitest";
import { type LocalBotStatusAgents, LocalBotStatusServer, takeLocalBotStatusConfig } from "./local-bot-status-server";

function emptySnapshot(): AgentRuntimeSnapshot {
  return {
    agents: [],
    activeTurns: [],
    work: [],
    latestMessages: [],
    attentionComplete: true,
    pendingPrompts: [],
    pendingApprovals: [],
    pendingBrowserTakeovers: [],
    failedTurns: [],
  };
}

describe("LocalBotStatusServer", () => {
  it("parses environment config only when OPENBOT_STATUS_PORT is a valid unprivileged port", () => {
    expect(takeLocalBotStatusConfig({})).toBeNull();
    expect(takeLocalBotStatusConfig({ OPENBOT_STATUS_PORT: "80" })).toBeNull();
    expect(
      takeLocalBotStatusConfig({
        OPENBOT_STATUS_PORT: "8787",
        OPENBOT_STATUS_HOST: "0.0.0.0",
        OPENBOT_STATUS_TOKEN: "secret-token",
      }),
    ).toEqual({
      host: "0.0.0.0",
      port: 8787,
      token: "secret-token",
      doneHoldMs: 8_000,
    });
  });

  it("reports working, waiting, done, and idle states with Bloub avatar shape and color", async () => {
    let now = 1_000;
    let snapshot = emptySnapshot();
    const listeners = new Set<(event: AgentEvent) => void>();

    const agents: LocalBotStatusAgents = {
      listAgents: () => [
        {
          id: "agent-chief",
          name: "Chief",
          avatarSeed: "agent-chief",
          avatarHue: 215,
          avatarColor: null,
        },
        {
          id: "agent-helm",
          name: "Helm",
          avatarSeed: "agent-helm",
          avatarHue: 150,
          avatarColor: null,
        },
      ],
      getRuntimeSnapshot: () => snapshot,
      on: (_event, listener) => listeners.add(listener),
      off: (_event, listener) => listeners.delete(listener),
    };

    const server = new LocalBotStatusServer({
      config: { host: "127.0.0.1", port: 18787, token: null, doneHoldMs: 5_000 },
      agents,
      now: () => now,
    });

    // All idle
    const idle = server.buildPayload();
    expect(idle.mode).toBe("idle");
    expect(idle.activeAgentId).toBeNull();
    expect(idle.bots).toHaveLength(2);
    expect(idle.bots[0]?.color).toMatch(/^#[0-9a-f]{6}$/i);
    expect(idle.bots[0]?.shape.length).toBeGreaterThan(0);

    // Working
    snapshot = {
      ...emptySnapshot(),
      activeTurns: [{ agentId: "agent-chief", threadId: "t1", turnId: "turn-1" }],
      work: [
        { id: "w1", agentId: "agent-chief", turnId: "turn-1", status: "running", text: "Checking vault", error: null },
      ],
    };
    const working = server.buildPayload();
    expect(working.mode).toBe("working");
    expect(working.activeAgentId).toBe("agent-chief");
    expect(working.bots[0]?.status).toBe("working");
    expect(working.bots[0]?.task).toBe("Checking vault");

    // Completed -> brief done state before returning to idle
    await server.start();
    try {
      snapshot = emptySnapshot();
      for (const listener of listeners) {
        listener({
          type: "turn-completed",
          agentId: "agent-chief",
          threadId: "t1",
          turnId: "turn-1",
          status: "completed",
        });
      }
      const done = server.buildPayload();
      expect(done.mode).toBe("done");
      expect(done.bots[0]?.status).toBe("done");

      now += 6_000;
      const backToIdle = server.buildPayload();
      expect(backToIdle.mode).toBe("idle");
      expect(backToIdle.bots[0]?.status).toBe("idle");
    } finally {
      await server.stop();
    }
  });
});
