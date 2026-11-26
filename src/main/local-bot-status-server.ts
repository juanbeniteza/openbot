import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { bloubAvatarProfile } from "@openbot/brand/bloub-avatar";
import type { AgentEvent, AgentRuntimeSnapshot, AgentSummary } from "@openbot/contracts/ipc";

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_DONE_HOLD_MS = 8_000;
const MAX_TASK_LENGTH = 80;

export type BotDisplayStatus = "working" | "waiting" | "done" | "error" | "idle";
export type BotWaitingReason = "approval" | "question" | "browser" | null;

export interface LocalBotStatusConfig {
  host: string;
  port: number;
  token: string | null;
  doneHoldMs: number;
}

export interface LocalBotStatusAgents {
  listAgents(): readonly Pick<AgentSummary, "id" | "name" | "avatarSeed" | "avatarHue" | "avatarColor" | "hiddenAt">[];
  getRuntimeSnapshot(): AgentRuntimeSnapshot;
  on(event: "event", listener: (event: AgentEvent) => void): unknown;
  off(event: "event", listener: (event: AgentEvent) => void): unknown;
}

export interface BotStatusEntry {
  id: string;
  name: string;
  shape: string;
  color: string;
  expression: string;
  status: BotDisplayStatus;
  waitingFor: BotWaitingReason;
  task: string | null;
}

export interface BotStatusPayload {
  updatedAt: string;
  mode: BotDisplayStatus;
  activeAgentId: string | null;
  bots: BotStatusEntry[];
}

export function takeLocalBotStatusConfig(env: NodeJS.ProcessEnv): LocalBotStatusConfig | null {
  const rawPort = env.OPENBOT_STATUS_PORT?.trim() ?? "";
  if (!/^[0-9]{4,5}$/u.test(rawPort)) return null;
  const port = Number(rawPort);
  if (port < 1024 || port > 65535) return null;

  const host = env.OPENBOT_STATUS_HOST?.trim() || DEFAULT_HOST;
  const token = env.OPENBOT_STATUS_TOKEN?.trim() || null;
  const rawHold = Number(env.OPENBOT_STATUS_DONE_HOLD_MS);
  const doneHoldMs = Number.isFinite(rawHold) && rawHold >= 0 ? rawHold : DEFAULT_DONE_HOLD_MS;

  return { host, port, token, doneHoldMs };
}

export interface LocalBotStatusServerOptions {
  config: LocalBotStatusConfig;
  agents: LocalBotStatusAgents;
  now?: () => number;
  logger?: { info(message: string): void; warn(message: string, error?: unknown): void };
}

export class LocalBotStatusServer {
  readonly #config: LocalBotStatusConfig;
  readonly #agents: LocalBotStatusAgents;
  readonly #now: () => number;
  readonly #logger: LocalBotStatusServerOptions["logger"];
  readonly #doneUntil = new Map<string, number>();
  readonly #onAgentEvent = (event: AgentEvent): void => {
    if (event.type === "turn-completed" && event.status === "completed") {
      this.#doneUntil.set(event.agentId, this.#now() + this.#config.doneHoldMs);
    } else if (event.type === "turn-started") {
      this.#doneUntil.delete(event.agentId);
    }
  };
  #server: Server | null = null;

  constructor(options: LocalBotStatusServerOptions) {
    this.#config = options.config;
    this.#agents = options.agents;
    this.#now = options.now ?? Date.now;
    this.#logger = options.logger;
  }

  buildPayload(): BotStatusPayload {
    const now = this.#now();
    const snapshot = this.#agents.getRuntimeSnapshot();
    const activeTurnIds = new Set(snapshot.activeTurns.map((turn) => turn.agentId));
    const approvalIds = new Set(snapshot.pendingApprovals.map((item) => item.agentId));
    const promptIds = new Set(snapshot.pendingPrompts.map((item) => item.agentId));
    const takeoverIds = new Set(snapshot.pendingBrowserTakeovers.map((item) => item.agentId));
    const failedIds = new Set(snapshot.failedTurns.map((turn) => turn.agentId));

    const runningTaskByAgent = new Map<string, string>();
    for (const item of snapshot.work) {
      if ((item.status === "running" || item.status === "starting") && !runningTaskByAgent.has(item.agentId)) {
        const text = item.text.trim();
        if (text) runningTaskByAgent.set(item.agentId, text.slice(0, MAX_TASK_LENGTH));
      }
    }

    const bots: BotStatusEntry[] = this.#agents
      .listAgents()
      .filter((agent) => agent.hiddenAt === undefined)
      .map((agent) => {
        const avatar = bloubAvatarProfile(agent.avatarSeed, agent.avatarHue, agent.avatarColor ?? null);
        const waitingFor: BotWaitingReason = approvalIds.has(agent.id)
          ? "approval"
          : promptIds.has(agent.id)
            ? "question"
            : takeoverIds.has(agent.id)
              ? "browser"
              : null;

        let status: BotDisplayStatus = "idle";
        if (waitingFor !== null) {
          status = "waiting";
        } else if (activeTurnIds.has(agent.id) || runningTaskByAgent.has(agent.id)) {
          status = "working";
        } else if (failedIds.has(agent.id)) {
          status = "error";
        } else {
          const until = this.#doneUntil.get(agent.id);
          if (until !== undefined && until > now) {
            status = "done";
          } else if (until !== undefined) {
            this.#doneUntil.delete(agent.id);
          }
        }

        return {
          id: agent.id,
          name: agent.name,
          shape: avatar.shape,
          color: avatar.color,
          expression: avatar.expression,
          status,
          waitingFor,
          task: status === "working" ? (runningTaskByAgent.get(agent.id) ?? null) : null,
        };
      });

    const primary =
      bots.find((bot) => bot.status === "waiting") ??
      bots.find((bot) => bot.status === "working") ??
      bots.find((bot) => bot.status === "error") ??
      bots.find((bot) => bot.status === "done") ??
      null;

    return {
      updatedAt: new Date(now).toISOString(),
      mode: primary?.status ?? "idle",
      activeAgentId: primary?.id ?? null,
      bots,
    };
  }

  async start(): Promise<void> {
    if (this.#server) return;
    this.#agents.on("event", this.#onAgentEvent);
    const server = createServer((req, res) => this.#handle(req, res));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.#config.port, this.#config.host, () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    this.#server = server;
    this.#logger?.info(
      `Local bot status server listening on http://${this.#config.host}:${this.#config.port}/api/bot-status`,
    );
  }

  async stop(): Promise<void> {
    this.#agents.off("event", this.#onAgentEvent);
    const server = this.#server;
    this.#server = null;
    if (!server) return;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  #handle(req: IncomingMessage, res: ServerResponse): void {
    const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    if (req.method !== "GET") {
      sendJson(res, 405, { error: "method_not_allowed" });
      return;
    }
    if (pathname === "/health") {
      sendJson(res, 200, { ok: true });
      return;
    }
    if (pathname !== "/api/bot-status") {
      sendJson(res, 404, { error: "not_found" });
      return;
    }
    if (!this.#isAuthorized(req)) {
      sendJson(res, 401, { error: "unauthorized" });
      return;
    }
    sendJson(res, 200, this.buildPayload());
  }

  #isAuthorized(req: IncomingMessage): boolean {
    if (!this.#config.token) return true;
    const expected = Buffer.from(this.#config.token, "utf8");
    const bearer = req.headers.authorization?.startsWith("Bearer ")
      ? req.headers.authorization.slice("Bearer ".length).trim()
      : null;
    const headerToken = typeof req.headers["x-status-token"] === "string" ? req.headers["x-status-token"].trim() : null;
    const supplied = bearer ?? headerToken;
    if (!supplied) return false;
    const actual = Buffer.from(supplied, "utf8");
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}
