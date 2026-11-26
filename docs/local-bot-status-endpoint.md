# Local Bot Status Endpoint (Draft for Hardware / ESP32 Displays)

Lightweight, read-only HTTP JSON endpoint exposing live OpenBot agent state (`working`, `waiting`, `done`, `error`, `idle`) together with each bot's Bloub avatar shape and hex color.

## Environment Variables

Disabled by default. Enable by setting:

- `OPENBOT_STATUS_PORT` — TCP port (`1024`–`65535`), e.g. `8787`
- `OPENBOT_STATUS_HOST` — Bind address (default `127.0.0.1`; set `0.0.0.0` for LAN/ESP32 access)
- `OPENBOT_STATUS_TOKEN` — Optional shared secret (checked via `Authorization: Bearer <token>` or `X-Status-Token: <token>`)
- `OPENBOT_STATUS_DONE_HOLD_MS` — How long a bot stays in `"done"` after completing a turn (default `8000` ms)

## Wiring in `src/main/index.ts`

Import at the top of `src/main/index.ts`:

```ts
import { LocalBotStatusServer, takeLocalBotStatusConfig } from "./local-bot-status-server";
```

Start right after `const { service, ... } = built;` (around line 1610):

```ts
const localBotStatusConfig = takeLocalBotStatusConfig(process.env);
if (localBotStatusConfig) {
  const localBotStatus = new LocalBotStatusServer({
    config: localBotStatusConfig,
    agents: service,
    logger,
  });
  void localBotStatus.start().catch((error) => logger.warn("Local bot status server failed to start:", toLogValue(error)));
  teardown.push(0, "local bot status server", () => localBotStatus.stop());
}
```

## Example Response (`GET /api/bot-status`)

```json
{
  "updatedAt": "2026-11-26T05:35:00.000Z",
  "mode": "working",
  "activeAgentId": "agent-1a6832df-73cd-4da5-8b86-25b8d11bf260",
  "bots": [
    {
      "id": "agent-1a6832df-73cd-4da5-8b86-25b8d11bf260",
      "name": "Chief",
      "shape": "squircle",
      "color": "#5d67ee",
      "expression": "happy",
      "status": "working",
      "waitingFor": null,
      "task": "Checking vault"
    }
  ]
}
```
