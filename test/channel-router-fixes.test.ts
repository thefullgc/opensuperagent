import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { temporaryApp } from "./helpers/harness.js";
import { ConsoleView } from "../src/api/console-view.js";
import { TelegramConnection } from "../src/channels/telegram-connection.js";

describe("channel ingress, multi-instance routing, cursor persistence and router context isolation", () => {
  it("admits discord and telegram triggers when enabled in settings.channels and ignores them when disabled", async () => {
    const h = temporaryApp();
    try {
      // Disabled by default: config.sources only has console
      const ignoredDiscord = h.app.submitExternal({
        source: "discord",
        externalId: "dc:disabled-1",
        threadId: "discord:111111",
        actorId: "u1",
        preview: "hello",
        payload: { text: "hello", instanceId: "dc_a" },
      });
      assert.equal(ignoredDiscord.trigger.status, "ignored");

      const ignoredTelegram = h.app.submitExternal({
        source: "telegram",
        externalId: "tg:disabled-1",
        threadId: "telegram:222222",
        actorId: "u2",
        preview: "hello",
        payload: { text: "hello", instanceId: "tg_a" },
      });
      assert.equal(ignoredTelegram.trigger.status, "ignored");

      h.app.settings.saveChannel({
        id: "dc_a",
        type: "discord",
        name: "Discord A",
        enabled: true,
        config: { token: "dc-token-a" },
      });
      h.app.settings.saveChannel({
        id: "tg_a",
        type: "telegram",
        name: "Telegram A",
        enabled: true,
        config: { token: "tg-token-a" },
      });

      const okDiscord = h.app.submitExternal({
        source: "discord",
        externalId: "dc:enabled-1",
        threadId: "discord:111111",
        actorId: "u1",
        preview: "hello discord",
        payload: { text: "hello discord", instanceId: "dc_a" },
      });
      assert.equal(okDiscord.trigger.status, "routed");
      assert.equal(okDiscord.decision?.kind, "router");

      const okTelegram = h.app.submitExternal({
        source: "telegram",
        externalId: "tg:enabled-1",
        threadId: "telegram:222222",
        actorId: "u2",
        preview: "hello telegram",
        payload: { text: "hello telegram", instanceId: "tg_a" },
      });
      assert.equal(okTelegram.trigger.status, "routed");
      assert.equal(okTelegram.decision?.kind, "router");
    } finally {
      await h.close();
    }
  });

  it("pins outbound discord and telegram replies to the inbound channel instance even with overlapping empty allowlists", async () => {
    const h = temporaryApp();
    const originalFetch = globalThis.fetch;
    const calls: { url: string; auth?: string; body?: string }[] = [];
    try {
      h.app.settings.saveChannel({
        id: "dc_first",
        type: "discord",
        name: "Discord First",
        enabled: true,
        config: { token: "discord-token-first" },
      });
      h.app.settings.saveChannel({
        id: "dc_second",
        type: "discord",
        name: "Discord Second",
        enabled: true,
        config: { token: "discord-token-second" },
      });
      h.app.settings.saveChannel({
        id: "tg_first",
        type: "telegram",
        name: "Telegram First",
        enabled: true,
        config: { token: "tg-token-first" },
      });
      h.app.settings.saveChannel({
        id: "tg_second",
        type: "telegram",
        name: "Telegram Second",
        enabled: true,
        config: { token: "tg-token-second" },
      });

      // Messages arrive on the SECOND bot instance for each platform.
      h.app.submitExternal({
        source: "discord",
        externalId: "dc:msg-2",
        threadId: "discord:999001",
        actorId: "u1",
        preview: "hi second discord bot",
        payload: { text: "hi second discord bot", instanceId: "dc_second" },
      });
      h.app.submitExternal({
        source: "telegram",
        externalId: "tg:msg-2",
        threadId: "telegram:-100555",
        actorId: "u2",
        preview: "hi second telegram bot",
        payload: { text: "hi second telegram bot", instanceId: "tg_second" },
      });

      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const headers = (init?.headers ?? {}) as Record<string, string>;
        calls.push({
          url,
          auth: headers.Authorization,
          body: typeof init?.body === "string" ? init.body : undefined,
        });
        if (url.includes("discord.com")) {
          return new Response(JSON.stringify({ id: "dc_reply_1" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({ ok: true, result: { message_id: 777 } }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      }) as typeof fetch;

      h.app.delivery.enqueue({
        channel: "discord",
        target: "discord:999001",
        content: "reply from second discord",
        idempotencyKey: "k-dc-2",
      });
      h.app.delivery.enqueue({
        channel: "telegram",
        target: "telegram:-100555",
        content: "reply from second telegram",
        idempotencyKey: "k-tg-2",
      });
      const sent = await h.app.delivery.flushPending();
      assert.equal(sent, 2);

      const dcCall = calls.find((c) => c.url.includes("discord.com"));
      const tgCall = calls.find((c) => c.url.includes("api.telegram.org"));
      assert.equal(dcCall?.auth, "Bot discord-token-second");
      assert.ok(tgCall?.url.includes("/bottg-token-second/sendMessage"));
    } finally {
      globalThis.fetch = originalFetch;
      await h.close();
    }
  });

  it("persists telegram polling cursor across restarts and cleans up deleted channels", async () => {
    const h = temporaryApp();
    try {
      h.app.settings.saveChannel({
        id: "tg_cursor",
        type: "telegram",
        name: "TG Cursor",
        enabled: true,
        config: { token: "tg-cursor-token" },
      });

      // Seed a saved cursor and verify a fresh TelegramConnection loads it.
      h.app.store.db
        .prepare(
          "INSERT INTO telegram_poll_cursors (instance_id, next_offset, updated_at) VALUES (?, ?, ?)",
        )
        .run("tg_cursor", 4201, new Date().toISOString());

      const conn = new TelegramConnection(
        "tg_cursor",
        h.app.settings,
        () => {},
        h.app.events,
        h.app.store,
      );
      // Access cursor load via private method check on start/stop without network.
      assert.equal(
        (conn as unknown as { loadCursor(): number }).loadCursor(),
        4201,
      );
      (conn as unknown as { saveCursor(n: number): void }).saveCursor(4250);
      // Saving a smaller offset must never regress the durable cursor.
      (conn as unknown as { saveCursor(n: number): void }).saveCursor(4100);
      assert.equal(
        (conn as unknown as { loadCursor(): number }).loadCursor(),
        4250,
      );

      // Deleting the channel and reconciling prunes its cursor row.
      h.app.settings.deleteChannel("tg_cursor");
      h.app.channelManager.reconcile();
      const row = h.app.store.db
        .prepare(
          "SELECT next_offset FROM telegram_poll_cursors WHERE instance_id = ?",
        )
        .get("tg_cursor");
      assert.equal(row, undefined);
    } finally {
      await h.close();
    }
  });

  it("isolates Router conversation history by channel/thread and includes prior external thread turns", async () => {
    const prompts: string[] = [];
    const h = temporaryApp((factory) => async (input) => {
      const handle = await factory(input);
      return {
        ...handle,
        prompt: async (text) => {
          if (input.session.owner === "router") prompts.push(text);
          await handle.prompt(text);
        },
      };
    });
    try {
      h.app.settings.saveChannel({
        id: "dc_ctx",
        type: "discord",
        name: "Discord Ctx",
        enabled: true,
        config: { token: "dc-ctx-token" },
      });

      // Seed a private console conversation (trigger + router reply).
      const consoleTrigger = h.app.store.triggers.insert({
        source: "console",
        externalId: "console:secret-1",
        threadId: "console:router",
        actorId: "owner",
        payloadRef: "blob-secret",
        preview: "TOP_SECRET_CONSOLE_ROADMAP",
        status: "routed",
      });
      h.app.store.deliveries.insert({
        channel: "console",
        target: "console:router",
        content: "SECRET_CONSOLE_REPLY",
        idempotencyKey: `reply:${consoleTrigger.id}`,
      });

      // Seed an earlier turn on discord thread 777 and another on discord thread 888.
      const prior777 = h.app.store.triggers.insert({
        source: "discord",
        externalId: "dc:prior-777",
        threadId: "discord:777",
        actorId: "alice",
        payloadRef: "blob-777",
        preview: "PRIOR_THREAD_777_QUESTION",
        status: "routed",
      });
      h.app.store.deliveries.insert({
        channel: "discord",
        target: "discord:777",
        content: "PRIOR_THREAD_777_REPLY",
        idempotencyKey: `reply:${prior777.id}`,
      });
      h.app.store.triggers.insert({
        source: "discord",
        externalId: "dc:prior-888",
        threadId: "discord:888",
        actorId: "bob",
        payloadRef: "blob-888",
        preview: "OTHER_THREAD_888_MESSAGE",
        status: "routed",
      });

      // New follow-up on discord:777 arrives at Router.
      h.app.submitExternal({
        source: "discord",
        externalId: "dc:followup-777",
        threadId: "discord:777",
        actorId: "alice",
        preview: "FOLLOWUP_ON_777",
        payload: { text: "FOLLOWUP_ON_777", instanceId: "dc_ctx" },
      });

      await h.app.routerLoop.tick();
      assert.equal(prompts.length, 1);
      const prompt = prompts[0]!;
      assert.ok(prompt.includes("PRIOR_THREAD_777_QUESTION"));
      assert.ok(prompt.includes("PRIOR_THREAD_777_REPLY"));
      assert.ok(
        !prompt.includes("TOP_SECRET_CONSOLE_ROADMAP"),
        "Console messages must not leak into external channel Router prompts",
      );
      assert.ok(
        !prompt.includes("SECRET_CONSOLE_REPLY"),
        "Console replies must not leak into external channel Router prompts",
      );
      assert.ok(
        !prompt.includes("OTHER_THREAD_888_MESSAGE"),
        "Unrelated Discord thread messages must not leak into discord:777",
      );
    } finally {
      await h.close();
    }
  });

  it("accumulates run token usage and reports routerActive accurately in ConsoleView.chat()", async () => {
    const h = temporaryApp();
    try {
      const session = h.app.sessions.ensureSession("router");
      const run = h.app.store.runs.create(session.id);
      h.app.store.runs.transition(run.id, "pending", "submitted");

      const view = new ConsoleView(h.app);
      assert.equal(view.chat().routerActive, true);

      h.app.store.runs.addUsage(run.id, 120, 45);
      h.app.store.runs.addUsage(run.id, 80, 55);
      h.app.store.runs.transition(run.id, "submitted", "completed");

      assert.equal(view.chat().routerActive, false);
      const stored = h.app.store.runs.get(run.id)!;
      assert.equal(stored.inputTokens, 200);
      assert.equal(stored.outputTokens, 100);

      const listed = view.runs("router");
      assert.equal(listed[0]?.inputTokens, 200);
      assert.equal(listed[0]?.outputTokens, 100);
    } finally {
      await h.close();
    }
  });
});
