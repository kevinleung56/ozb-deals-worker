import { describe, expect, it } from "vitest";
import { handleTelegramUpdate, HELP_TEXT, isOwnerUpdate, type BotContext } from "../src/bot";
import { productKey } from "../src/pricing";
import { Repo } from "../src/repo";
import type { TelegramClient } from "../src/telegram";
import {
  callbackUpdate,
  commandUpdate,
  EMPTY_PROFILE,
  FakeTelegram,
  makeConfig,
  MemoryD1,
} from "./helpers";

const NOW = 1_800_000_000;

async function seedAlert(
  repo: Repo,
  nodeId: number,
  title: string,
  now = NOW,
  category = "electronics",
) {
  await repo.upsertLiveDeal(
    {
      nodeId,
      title,
      permalink: `https://www.ozbargain.com.au/node/${nodeId}`,
      dealType: "Deal",
      action: "Post",
      postedTs: now - 60,
      author: "",
    },
    now - 60,
  );
  await repo.saveClassification(
    nodeId,
    {
      verdict: "alert",
      confidence: 0.92,
      matchScore: 4,
      category,
      model: "test-model",
      latencyMs: 100,
      inputTokens: 100,
      outputTokens: 20,
      raw: {},
    },
    now - 50,
  );
}

async function setup(configOverrides: Parameters<typeof makeConfig>[0] = {}) {
  const db = new MemoryD1();
  const repo = new Repo(db.asD1());
  const telegram = new FakeTelegram();
  const config = makeConfig(configOverrides);
  const ctxFor = (now = NOW): BotContext => ({
    repo,
    telegram: telegram as unknown as TelegramClient,
    config,
    now,
    log: () => undefined,
  });
  return { db, repo, telegram, config, ctxFor };
}

describe("isOwnerUpdate", () => {
  it("requires the owner from id and private chat id", () => {
    expect(isOwnerUpdate(callbackUpdate("fb:like:1"), "12345")).toBe(true);
    expect(isOwnerUpdate(callbackUpdate("fb:like:1", { fromId: 9 }), "12345")).toBe(false);
    expect(isOwnerUpdate(callbackUpdate("fb:like:1", { chatId: 9 }), "12345")).toBe(false);
    expect(isOwnerUpdate(commandUpdate("/help"), "12345")).toBe(true);
    expect(isOwnerUpdate(commandUpdate("/help", { chatId: -100 }), "12345")).toBe(false);
    expect(isOwnerUpdate(commandUpdate("/help"), "")).toBe(false);
    expect(isOwnerUpdate({}, "12345")).toBe(false);
  });
});

describe("feedback buttons", () => {
  it("records a like, answers the callback, edits the message and feeds learning", async () => {
    const { repo, telegram, ctxFor } = await setup();
    await seedAlert(repo, 1001, "Samsung 990 Pro 2TB SSD $149 @ Amazon AU");

    const result = await handleTelegramUpdate(callbackUpdate("fb:like:1001"), ctxFor());
    expect(result).toBe("feedback:like:1001");
    expect(telegram.answers).toEqual([{ id: "cb-1", text: "Saved: more like this 👍" }]);
    expect(telegram.edits).toHaveLength(1);
    expect(telegram.edits[0]).toMatchObject({ chatId: "12345", messageId: 77 });
    expect(telegram.edits[0].ctx.nodeId).toBe(1001);
    expect(telegram.edits[0].footer).toContain("Recorded: more deals like this");
    expect(telegram.edits[0].footer).toContain("/undo to change");
    expect(telegram.edits[0].replyMarkup).toEqual({
      inline_keyboard: [[{ text: "↩︎ Undo", callback_data: "undo:1001" }]],
    });
    expect((await repo.getFeedback(1001))?.signal).toBe("like");

    const learned = await repo.getLearnedContext(NOW);
    expect(learned.likedExamples).toEqual(["Samsung 990 Pro 2TB SSD $149 @ Amazon AU"]);
    expect(learned.dislikedExamples).toEqual([]);
  });

  it("keeps discovery and community context when a feedback tap edits the alert", async () => {
    const { repo, telegram, ctxFor } = await setup();
    await seedAlert(repo, 1020, "Retro arcade cabinet $499 @ JB Hi-Fi");
    const discovery = {
      trigger: "upvotes" as const,
      controversial: true,
      votesUp: 24,
      votesDown: 11,
      commentCount: 8,
      ageSeconds: 600,
    };
    await repo.queueDiscoveryNotification(
      1020,
      NOW - 5,
      JSON.stringify({
        community: {
          votesUp: 24,
          votesDown: 11,
          commentCount: 8,
          expiresAt: null,
          fetchedAt: NOW - 5,
        },
        discovery,
      }),
    );

    await handleTelegramUpdate(callbackUpdate("fb:like:1020"), ctxFor());
    expect(telegram.edits).toHaveLength(1);
    expect(telegram.edits[0].ctx.discovery).toEqual(discovery);
    expect(telegram.edits[0].ctx.community?.votesUp).toBe(24);
  });

  it("records a dislike and upserts when the same deal is tapped again", async () => {
    const { db, repo, telegram, ctxFor } = await setup();
    await seedAlert(repo, 1002, "Sony A7C II Camera $2,388 @ Harvey Norman");

    await handleTelegramUpdate(callbackUpdate("fb:nope:1002", { callbackId: "cb-1" }), ctxFor());
    await handleTelegramUpdate(
      callbackUpdate("fb:like:1002", { callbackId: "cb-2" }),
      ctxFor(NOW + 5),
    );

    const rows = await db
      .prepare("SELECT node_id, signal, created_at FROM feedback")
      .all<Record<string, unknown>>();
    expect(rows.results).toEqual([{ node_id: 1002, signal: "like", created_at: NOW + 5 }]);
    expect(telegram.answers.map((a) => a.text)).toEqual([
      "Saved: not for me 👎",
      "Saved: more like this 👍",
    ]);
    const learned = await repo.getLearnedContext(NOW + 10);
    expect(learned.likedExamples).toEqual(["Sony A7C II Camera $2,388 @ Harvey Norman"]);
    expect(learned.dislikedExamples).toEqual([]);
  });

  it("records a mute button tap and adds the store to the mute list", async () => {
    const { repo, telegram, ctxFor } = await setup();
    await seedAlert(repo, 1003, "Dyson V15 Vacuum $899 @ Harvey Norman");

    const result = await handleTelegramUpdate(callbackUpdate("fb:mute:1003"), ctxFor());
    expect(result).toBe("feedback:mute:1003");
    expect(telegram.answers[0].text).toBe("Muting Harvey Norman 🔕");
    expect(telegram.edits[0].footer).toContain("Recorded: muting Harvey Norman");
    expect(await repo.isMuted("Harvey Norman")).toBe(true);
    expect((await repo.listMutes()).map((m) => m.merchant)).toEqual(["Harvey Norman"]);
    expect((await repo.getFeedback(1003))?.signal).toBe("mute");
    expect((await repo.getLearnedContext(NOW)).dislikedExamples).toEqual([
      "Dyson V15 Vacuum $899 @ Harvey Norman",
    ]);
  });

  it("rejects bad callback data, missing deals and mute-without-store", async () => {
    const { repo, telegram, ctxFor } = await setup();
    await seedAlert(repo, 1004, "Free sample with no store");

    expect(await handleTelegramUpdate(callbackUpdate("garbage"), ctxFor())).toBe(
      "callback:unknown",
    );
    expect(await handleTelegramUpdate(callbackUpdate("fb:like:999999"), ctxFor())).toBe(
      "callback:missing_deal",
    );
    expect(await handleTelegramUpdate(callbackUpdate("fb:mute:1004"), ctxFor())).toBe(
      "callback:no_merchant",
    );

    expect(telegram.answers.map((a) => a.text)).toEqual([
      "Unsupported action",
      "Deal not found",
      "No store to mute for this deal",
    ]);
    expect(telegram.edits).toHaveLength(0);
    expect(await repo.getFeedback(1004)).toBeNull();
    expect(await repo.listMutes()).toEqual([]);
  });

  it("ignores updates that are not from the owner", async () => {
    const { repo, telegram, ctxFor } = await setup();
    await seedAlert(repo, 1005, "Samsung SSD $149 @ Amazon AU");

    const cb = await handleTelegramUpdate(
      callbackUpdate("fb:like:1005", { fromId: 999, chatId: 999 }),
      ctxFor(),
    );
    expect(cb).toBe("ignored:not_owner");
    const cmd = await handleTelegramUpdate(
      commandUpdate("/mute Amazon", { fromId: 999, chatId: 999 }),
      ctxFor(),
    );
    expect(cmd).toBe("ignored:not_owner");

    expect(telegram.answers).toHaveLength(0);
    expect(telegram.edits).toHaveLength(0);
    expect(telegram.texts).toHaveLength(0);
    expect(await repo.getFeedback(1005)).toBeNull();
    expect(await repo.listMutes()).toEqual([]);
  });
});

describe("Telegram commands", () => {
  it("handles /help and /start", async () => {
    const { telegram, ctxFor } = await setup();
    expect(await handleTelegramUpdate(commandUpdate("/help"), ctxFor())).toBe("command:help");
    expect(await handleTelegramUpdate(commandUpdate("/start@ozb_deals_bot"), ctxFor())).toBe(
      "command:start",
    );
    expect(telegram.texts).toHaveLength(2);
    expect(telegram.texts[0].text).toBe(HELP_TEXT);
    expect(telegram.texts[0].text).toContain("/want <text>");
    expect(telegram.texts[0].text).toContain("/feedback");
    expect(telegram.texts[0].text).toContain("/clear confirm");
    expect(telegram.texts[0].chatId).toBe("12345");
  });

  it("shows recent feedback with /feedback", async () => {
    const { repo, telegram, ctxFor } = await setup();
    await handleTelegramUpdate(commandUpdate("/feedback"), ctxFor());
    expect(telegram.texts[0].text).toBe("No feedback yet. Tap 👍 or 👎 on an alert to teach me.");

    await seedAlert(repo, 1020, "Samsung 990 Pro 2TB SSD $149 @ Amazon AU");
    await seedAlert(repo, 1021, "Dyson V15 Vacuum $899 @ Harvey Norman");
    await handleTelegramUpdate(callbackUpdate("fb:like:1020"), ctxFor(NOW + 10));
    await handleTelegramUpdate(callbackUpdate("fb:mute:1021"), ctxFor(NOW + 20));
    await handleTelegramUpdate(commandUpdate("/feedback"), ctxFor(NOW + 30));

    const reply = telegram.texts[telegram.texts.length - 1].text;
    expect(reply).toContain("Recent feedback");
    expect(reply).toContain("👍 more like this — Samsung 990 Pro 2TB SSD $149 @ Amazon AU");
    expect(reply).toContain("🔕 mute store — Dyson V15 Vacuum $899 @ Harvey Norman");
    expect(reply).toContain("Totals: 👍 1 · 👎 0 · 🔕 1");
  });

  it("explains a classification with /why", async () => {
    const { repo, telegram, ctxFor } = await setup();
    await repo.upsertLiveDeal(
      {
        nodeId: 990411,
        title: "SanDisk Extreme PRO microSDXC U3 512GB $99 + Delivery via PLE Computers",
        permalink: "https://www.ozbargain.com.au/node/990411",
        dealType: "Deal",
        action: "Post",
        postedTs: NOW - 60,
        author: "",
      },
      NOW - 60,
    );
    await repo.saveClassification(
      990411,
      {
        verdict: "alert",
        confidence: 0.9,
        matchScore: 3,
        category: "electronics",
        model: "test-model",
        latencyMs: 100,
        inputTokens: 10,
        outputTokens: 5,
        raw: {
          verdict: "alert",
          confidence: 0.9,
          match: 3,
          category: "electronics",
          reason: "Excellent 512GB microSD price",
        },
      },
      NOW - 50,
    );

    await handleTelegramUpdate(commandUpdate("/why 990411"), ctxFor());
    const why = telegram.texts[0].text;
    expect(why).toContain("#990411 — SanDisk Extreme PRO microSDXC");
    expect(why).toContain("Verdict: alert · 90% confident · match 3.0/4 · Electronics");
    expect(why).toContain("Model: test-model");
    expect(why).toContain("Why: Excellent 512GB microSD price");
    expect(why).toContain("Price history: none");
    expect(why).toContain("Alert: not queued");

    await handleTelegramUpdate(
      commandUpdate("/why https://www.ozbargain.com.au/node/990411"),
      ctxFor(),
    );
    expect(telegram.texts[1].text).toContain("Why: Excellent 512GB microSD price");

    await handleTelegramUpdate(commandUpdate("/why"), ctxFor());
    expect(telegram.texts[2].text).toContain("Usage: /why <nodeId>");
    await handleTelegramUpdate(commandUpdate("/why 12345"), ctxFor());
    expect(telegram.texts[3].text).toBe("No classification found for #12345.");

    await repo.savePriceUpdates([
      {
        productKey: productKey(
          "SanDisk Extreme PRO microSDXC U3 512GB $99 + Delivery via PLE Computers",
        )!,
        productLabel: "512GB microSDXC",
        firstSeenAt: NOW,
        lastSeenAt: NOW,
        lastPriceCents: 9900,
        lastNodeId: 990411,
        observations: 2,
        bestSeenPriceCents: 9900,
        bestSeenNodeId: 990411,
        bestSeenAt: NOW,
      },
    ]);
    await handleTelegramUpdate(commandUpdate("/why 990411"), ctxFor(NOW + 1));
    expect(telegram.texts[4].text).toContain(
      "Price history: best seen $99.00 (#990411) · 2 observation(s)",
    );
    await handleTelegramUpdate(commandUpdate("/forgetprice 990411"), ctxFor(NOW + 2));
    expect(telegram.texts[5].text).toBe("Cleared price history for the product of #990411.");
    expect(
      await repo.loadProductPrices([
        productKey("SanDisk Extreme PRO microSDXC U3 512GB $99 + Delivery via PLE Computers")!,
      ]),
    ).toEqual(new Map());
  });

  it("clears learned data only after /clear confirm", async () => {
    const { repo, telegram, ctxFor } = await setup({
      profile: EMPTY_PROFILE,
      learningPhaseDays: 14,
    });
    await seedAlert(repo, 1030, "Samsung 990 Pro 2TB SSD $149 @ Amazon AU");
    await handleTelegramUpdate(callbackUpdate("fb:like:1030"), ctxFor(NOW));
    await handleTelegramUpdate(commandUpdate("/want 4K monitors"), ctxFor(NOW + 10));
    await handleTelegramUpdate(commandUpdate("/mute Kogan"), ctxFor(NOW + 20));

    await handleTelegramUpdate(commandUpdate("/clear"), ctxFor(NOW + 30));
    expect(telegram.texts[telegram.texts.length - 1].text).toContain("Send /clear confirm");
    expect((await repo.listPreferences()).want).toEqual(["4K monitors"]);
    expect(await repo.isMuted("Kogan")).toBe(true);
    expect((await repo.getFeedback(1030))?.signal).toBe("like");

    await handleTelegramUpdate(commandUpdate("/clear confirm"), ctxFor(NOW + 40));
    expect(telegram.texts[telegram.texts.length - 1].text).toBe(
      "Cleared 1 feedback, 1 preferences and 1 mutes.\nLearning phase restarted — 14 days of broad picks to rate.",
    );
    expect(await repo.getIntKV("learning_started_at")).toBe(NOW + 40);
    expect(await repo.listPreferences()).toEqual({ want: [], avoid: [] });
    expect(await repo.isMuted("Kogan")).toBe(false);
    expect(await repo.getFeedback(1030)).toBeNull();
  });

  it("reports learning-phase status in /stats", async () => {
    const { repo, telegram, ctxFor } = await setup({
      profile: EMPTY_PROFILE,
      learningPhaseDays: 14,
    });
    await repo.setKV("learning_started_at", String(NOW - 2 * 86_400));
    await handleTelegramUpdate(commandUpdate("/stats"), ctxFor());
    expect(telegram.texts[0].text).toContain("Learning phase: day 3 of 14");
  });

  it("manages wants and avoids", async () => {
    const { repo, telegram, ctxFor } = await setup();
    await handleTelegramUpdate(commandUpdate("/want 4K monitors"), ctxFor());
    await handleTelegramUpdate(commandUpdate("/want 4K MONITORS"), ctxFor());
    await handleTelegramUpdate(commandUpdate("/want"), ctxFor());
    await handleTelegramUpdate(commandUpdate("/avoid Air fryers"), ctxFor());
    await handleTelegramUpdate(commandUpdate("/unavoid air fryers"), ctxFor());
    await handleTelegramUpdate(commandUpdate("/unavoid air fryers"), ctxFor());
    await handleTelegramUpdate(commandUpdate("/prefs"), ctxFor());

    expect((await repo.listPreferences()).want).toEqual(["4K monitors"]);
    const replies = telegram.texts.map((t) => t.text);
    expect(replies[0]).toBe("Added to wants: 4K monitors");
    expect(replies[1]).toBe("Already in wants: 4K MONITORS");
    expect(replies[2]).toBe("Usage: /want <something you want>");
    expect(replies[3]).toBe("Added to avoids: Air fryers");
    expect(replies[4]).toBe("Removed from avoids: air fryers");
    expect(replies[5]).toBe("Not found in avoids: air fryers");
    expect(replies[6]).toContain("Added wants: 4K monitors");
    expect(replies[6]).toContain("Added avoids: (none)");
  });

  it("caps each preference list at 30 entries", async () => {
    const { telegram, ctxFor } = await setup();
    for (let i = 0; i < 30; i++) {
      await handleTelegramUpdate(commandUpdate(`/avoid filler ${i}`), ctxFor());
    }
    await handleTelegramUpdate(commandUpdate("/avoid one too many"), ctxFor());
    expect(telegram.texts[29].text).toBe("Added to avoids: filler 29");
    expect(telegram.texts[30].text).toContain("Your avoids list is full (30)");
  });

  it("mutes, lists and unmutes stores", async () => {
    const { repo, telegram, ctxFor } = await setup();
    await handleTelegramUpdate(commandUpdate("/mute Kogan"), ctxFor());
    expect(await repo.isMuted("kogan")).toBe(true);
    await handleTelegramUpdate(commandUpdate("/mutes"), ctxFor());
    await handleTelegramUpdate(commandUpdate("/unmute KOGAN"), ctxFor());
    await handleTelegramUpdate(commandUpdate("/unmute Kogan"), ctxFor());
    await handleTelegramUpdate(commandUpdate("/mute"), ctxFor());
    await handleTelegramUpdate(commandUpdate("/mutes"), ctxFor());

    const replies = telegram.texts.map((t) => t.text);
    expect(replies[0]).toContain("Muted store: Kogan");
    expect(replies[1]).toBe("Muted stores:\n• Kogan");
    expect(replies[2]).toBe("Unmuted store: Kogan");
    expect(replies[3]).toBe("Not in the mute list: Kogan");
    expect(replies[4]).toContain("Usage: /mute <store name>");
    expect(replies[5]).toBe("No muted stores.");
  });

  it("offers inline unmute buttons on /mutes", async () => {
    const { repo, telegram, ctxFor } = await setup();
    await repo.addMute("Kogan", NOW);
    await handleTelegramUpdate(commandUpdate("/mutes"), ctxFor());
    expect(telegram.texts[0].replyMarkup).toEqual({
      inline_keyboard: [[{ text: "♻️ Unmute Kogan", callback_data: "unmute:kogan" }]],
    });

    await handleTelegramUpdate(callbackUpdate("unmute:kogan"), ctxFor(NOW + 5));
    expect(telegram.answers).toEqual([{ id: "cb-1", text: "Unmuted Kogan" }]);
    expect(await repo.isMuted("Kogan", NOW + 5)).toBe(false);
    expect(telegram.textEdits[0]).toMatchObject({
      chatId: "12345",
      messageId: 77,
      text: "No muted stores.",
      replyMarkup: { inline_keyboard: [] },
    });
  });

  it("matches partial store names on /unmute and rejects ambiguous names", async () => {
    const { repo, telegram, ctxFor } = await setup();
    await repo.addMute("PLE Computers", NOW);
    await repo.addMute("Kogan", NOW);
    await repo.addMute("Kogan Mobile", NOW);
    await handleTelegramUpdate(commandUpdate("/unmute ple"), ctxFor());
    expect(telegram.texts[0].text).toBe("Unmuted store: PLE Computers");
    expect(await repo.isMuted("PLE Computers")).toBe(false);

    await handleTelegramUpdate(commandUpdate("/unmute ko"), ctxFor(NOW + 1));
    expect(telegram.texts[1].text).toContain("Multiple muted stores match");
    expect(telegram.texts[1].text).toContain("Kogan");
    expect(telegram.texts[1].text).toContain("Kogan Mobile");
    expect(telegram.texts[1].text).toContain("more specific name");
  });

  it("caps /mutes inline buttons at 10 and points to /unmute", async () => {
    const { repo, telegram, ctxFor } = await setup();
    for (let i = 0; i < 12; i += 1) await repo.addMute(`Store ${i}`, NOW);
    await handleTelegramUpdate(commandUpdate("/mutes"), ctxFor());
    const markup = telegram.texts[0].replyMarkup as {
      inline_keyboard: Array<Array<{ callback_data: string }>>;
    };
    expect(markup.inline_keyboard).toHaveLength(10);
    expect(markup.inline_keyboard[0][0].callback_data).toBe("unmute:store 0");
    expect(telegram.texts[0].text).toContain("Use /unmute <store> for stores without a button.");
  });

  it("rejects absurd pause and mute durations instead of overflowing dates", async () => {
    const { repo, telegram, ctxFor } = await setup();
    await handleTelegramUpdate(commandUpdate("/pause 999999999999999999w"), ctxFor());
    expect(telegram.texts[0].text).toContain("Usage: /pause");
    expect(await repo.getIntKV("alerts_paused_until")).toBeNull();
    await handleTelegramUpdate(commandUpdate("/mute Store 999999999999999999w"), ctxFor());
    expect(telegram.texts[1].text).toContain("Usage: /mute");
    expect(await repo.listMutes(NOW)).toEqual([]);
  });

  it("supports temporary mutes with expiry", async () => {
    const { repo, telegram, ctxFor } = await setup();
    const now = 1_800_000_000;
    await handleTelegramUpdate(commandUpdate("/mute PLE Computers 7d"), ctxFor(now));
    expect(telegram.texts[0].text).toBe(
      "Muted store: PLE Computers for 7 days (until 22 Jan 2027 19:00). Future deals from it will not be classified or alerted.",
    );
    expect(await repo.isMuted("PLE Computers", now + 3600)).toBe(true);
    await handleTelegramUpdate(commandUpdate("/mutes"), ctxFor(now + 3600));
    expect(telegram.texts[1].text).toBe("Muted stores:\n• PLE Computers (until 22 Jan 2027 19:00)");
    expect(await repo.isMuted("PLE Computers", now + 7 * 86_400 + 1)).toBe(false);
    expect((await repo.loadClassifierInputs(now + 7 * 86_400 + 1)).mutedKeys.size).toBe(0);
    await handleTelegramUpdate(commandUpdate("/mutes"), ctxFor(now + 7 * 86_400 + 1));
    expect(telegram.texts[2].text).toBe("No muted stores.");
  });

  it("undoes the most recent feedback and un-mutes stores muted by button", async () => {
    const { repo, telegram, ctxFor } = await setup();
    expect(await handleTelegramUpdate(commandUpdate("/undo"), ctxFor())).toBe("command:undo");
    expect(telegram.texts[0].text).toBe("Nothing to undo.");

    await seedAlert(repo, 1006, "Samsung 990 Pro 2TB SSD $149 @ Amazon AU");
    await handleTelegramUpdate(callbackUpdate("fb:like:1006"), ctxFor(NOW));
    await handleTelegramUpdate(commandUpdate("/undo"), ctxFor(NOW + 10));
    expect(await repo.getFeedback(1006)).toBeNull();
    expect(telegram.texts[1].text).toBe(
      'Undid last feedback: 👍 more like this on "Samsung 990 Pro 2TB SSD $149 @ Amazon AU".',
    );

    await seedAlert(repo, 1007, "Dyson V15 Vacuum $899 @ Harvey Norman");
    await handleTelegramUpdate(callbackUpdate("fb:mute:1007"), ctxFor(NOW + 20));
    expect(await repo.isMuted("Harvey Norman")).toBe(true);
    await handleTelegramUpdate(commandUpdate("/undo"), ctxFor(NOW + 30));
    expect(await repo.getFeedback(1007)).toBeNull();
    expect(await repo.isMuted("Harvey Norman")).toBe(false);
    expect(telegram.texts[2].text).toContain("Undid last feedback: 🔕 mute store");
    expect(telegram.texts[2].text).toContain("Also unmuted Harvey Norman.");
  });

  it("synthesizes what the system thinks of you with /profile and hides evidence behind a button", async () => {
    const { repo, telegram, ctxFor } = await setup({
      profile: EMPTY_PROFILE,
      learningPhaseDays: 7,
    });
    await repo.setKV("learning_started_at", String(NOW - 100));
    await seedAlert(repo, 1040, "Samsung 990 Pro 2TB SSD $149 @ Amazon AU");
    await seedAlert(repo, 1041, "Garden hose 30m $20 @ Bunnings", NOW, "home");
    await handleTelegramUpdate(commandUpdate("/want 4K monitors"), ctxFor());
    await handleTelegramUpdate(commandUpdate("/avoid Air fryers"), ctxFor());
    await handleTelegramUpdate(callbackUpdate("fb:like:1040"), ctxFor());
    await handleTelegramUpdate(callbackUpdate("fb:nope:1041"), ctxFor());
    await handleTelegramUpdate(commandUpdate("/mute Kogan 7d"), ctxFor(NOW + 10));

    await handleTelegramUpdate(commandUpdate("/profile"), ctxFor(NOW + 20));
    const profileMessage = telegram.texts[telegram.texts.length - 1];
    const reply = profileMessage.text;
    expect(reply).toContain("🧠 Your profile — what I think you're into");
    expect(reply).toContain("What I think:");
    expect(reply).toContain("You lean toward Electronics (1 👍)");
    expect(reply).toContain("You tend to skip Home (1 👎)");
    expect(reply).toContain("Added wants: 4K monitors");
    expect(reply).toContain("Added avoids: Air fryers");
    expect(reply).toContain("Muted stores: Kogan");
    expect(reply).toContain("Confidence: Low — 2 reactions · 1 like.");
    expect(reply).toContain("Still unknown: Gaming");
    expect(reply).not.toContain("Liked deals:");
    expect(reply).toContain("Tweak on the fly:");
    expect(reply).toContain("/want <text> · /avoid <text>");
    expect(reply).toContain("Learning phase: day 1 of 7");
    expect(profileMessage.replyMarkup).toMatchObject({
      inline_keyboard: expect.arrayContaining([
        expect.arrayContaining([expect.objectContaining({ callback_data: "profile:evidence" })]),
      ]),
    });

    await handleTelegramUpdate(callbackUpdate("profile:evidence"), ctxFor(NOW + 21));
    expect(telegram.answers[telegram.answers.length - 1].text).toBe("Showing evidence");
    const evidence = telegram.textEdits[0].text;
    expect(evidence).toContain("📋 Evidence behind your profile");
    expect(evidence).toContain("Liked deals: Samsung 990 Pro 2TB SSD $149 @ Amazon AU");
    expect(evidence).toContain("Disliked deals: Garden hose 30m $20 @ Bunnings");
    expect(telegram.textEdits[0].replyMarkup).toMatchObject({
      inline_keyboard: [
        expect.arrayContaining([expect.objectContaining({ callback_data: "profile:summary" })]),
      ],
    });

    await handleTelegramUpdate(callbackUpdate("profile:summary"), ctxFor(NOW + 22));
    expect(telegram.textEdits[1].text).toContain("What I think:");
    expect(telegram.textEdits[1].replyMarkup).toMatchObject({
      inline_keyboard: expect.arrayContaining([
        expect.arrayContaining([expect.objectContaining({ callback_data: "profile:evidence" })]),
      ]),
    });
  });

  it("edits the profile via inline buttons and force-reply prompts", async () => {
    const { repo, telegram, ctxFor } = await setup({
      profile: EMPTY_PROFILE,
      learningPhaseDays: 7,
    });
    await repo.setKV("learning_started_at", String(NOW - 100));
    await handleTelegramUpdate(commandUpdate("/profile"), ctxFor());
    const profileMessage = telegram.texts[0];
    expect(profileMessage.replyMarkup).toMatchObject({
      inline_keyboard: expect.arrayContaining([
        expect.arrayContaining([
          expect.objectContaining({ callback_data: "profile:add:want" }),
          expect.objectContaining({ callback_data: "profile:add:avoid" }),
        ]),
      ]),
    });

    await handleTelegramUpdate(callbackUpdate("profile:add:want"), ctxFor(NOW + 1));
    expect(telegram.answers[telegram.answers.length - 1].text).toBe("Send the want");
    expect(telegram.texts[1].text).toContain("Send the text to add to your wants, or /cancel.");
    expect(telegram.texts[1].replyMarkup).toEqual({ force_reply: true, selective: true });

    await handleTelegramUpdate(commandUpdate("4K monitors"), ctxFor(NOW + 5));
    expect((await repo.listPreferences()).want).toEqual(["4K monitors"]);
    expect(telegram.texts[2].text).toMatch(/^Added to wants: 4K monitors\n\n🧠 Your profile/);
    expect(telegram.texts[2].text).toContain("Added wants: 4K monitors");
    expect(telegram.texts[2].replyMarkup).toMatchObject({
      inline_keyboard: expect.arrayContaining([
        expect.arrayContaining([expect.objectContaining({ callback_data: "profile:remove:want" })]),
      ]),
    });
    expect(await repo.getKV("profile_input:12345")).toBeNull();

    await handleTelegramUpdate(callbackUpdate("profile:remove:want"), ctxFor(NOW + 6));
    expect(telegram.texts[3].text).toContain("Send the exact want text to remove");
    await handleTelegramUpdate(commandUpdate("4K monitors"), ctxFor(NOW + 7));
    expect((await repo.listPreferences()).want).toEqual([]);
    expect(telegram.texts[4].text).toMatch(/^Removed from wants: 4K monitors\n\n🧠 Your profile/);

    await handleTelegramUpdate(callbackUpdate("profile:add:avoid"), ctxFor(NOW + 8));
    await handleTelegramUpdate(commandUpdate("/cancel"), ctxFor(NOW + 9));
    expect(telegram.texts[telegram.texts.length - 1].text).toBe("Cancelled.");
  });

  it("tells you when a profile edit prompt has expired", async () => {
    const { repo, telegram, ctxFor } = await setup();
    await repo.setKV("profile_input:12345", JSON.stringify({ mode: "want", expiresAt: NOW - 1 }));
    const result = await handleTelegramUpdate(commandUpdate("4K monitors"), ctxFor());
    expect(result).toBe("profile:input_expired");
    expect(telegram.texts[0].text).toContain("profile edit prompt expired");
    expect(await repo.listPreferences()).toEqual({ want: [], avoid: [] });
    expect(await repo.getKV("profile_input:12345")).toBeNull();
  });

  it("pauses and resumes alerts with /pause and /resume", async () => {
    const { repo, telegram, ctxFor } = await setup();
    await handleTelegramUpdate(commandUpdate("/pause"), ctxFor());
    expect(telegram.texts[0].text).toContain("Alerts paused for 4 hours");
    expect(await repo.getIntKV("alerts_paused_until")).toBe(NOW + 4 * 3600);

    await handleTelegramUpdate(commandUpdate("/stats"), ctxFor(NOW + 60));
    expect(telegram.texts[1].text).toContain("⏸ Alerts paused until");
    await handleTelegramUpdate(commandUpdate("/profile"), ctxFor(NOW + 60));
    expect(telegram.texts[2].text).toContain("⏸ Alerts paused until");

    await handleTelegramUpdate(commandUpdate("/pause 90m"), ctxFor(NOW + 120));
    expect(telegram.texts[3].text).toContain("Alerts paused for 90 minutes");
    await handleTelegramUpdate(commandUpdate("/pause nonsense"), ctxFor(NOW + 130));
    expect(telegram.texts[4].text).toContain("Usage: /pause");

    await handleTelegramUpdate(commandUpdate("/resume"), ctxFor(NOW + 140));
    expect(telegram.texts[5].text).toBe("Alerts resumed.");
    expect(await repo.getIntKV("alerts_paused_until")).toBeNull();
    await handleTelegramUpdate(commandUpdate("/resume"), ctxFor(NOW + 150));
    expect(telegram.texts[6].text).toBe("Alerts are not paused.");
  });

  it("shows learning-aware cap wording and heartbeat health on /stats", async () => {
    const { repo, telegram, ctxFor } = await setup({
      profile: EMPTY_PROFILE,
      learningPhaseDays: 7,
      maxPushesPerDay: 15,
    });
    await repo.setKV("learning_started_at", String(NOW - 100));
    await repo.setKV("last_heartbeat_at", String(NOW - 60));
    await handleTelegramUpdate(commandUpdate("/stats"), ctxFor(NOW));
    const text = telegram.texts[0].text;
    expect(text).toContain("Sent last 24h: 0 · learning: alerts unlimited, maybes 0/15");
    expect(text).toContain("Health: ok · heartbeat 1m ago");
    expect(text).toContain("Learning phase: day 1 of 7");
  });

  it("opens a full detail card from the Why? button", async () => {
    const { repo, telegram, ctxFor } = await setup();
    await seedAlert(repo, 990411, "SanDisk Extreme PRO microSDXC U3 512GB $99 @ PLE Computers");
    await handleTelegramUpdate(callbackUpdate("why:990411"), ctxFor());
    expect(telegram.answers[0].text).toBe("Details sent");
    expect(telegram.texts[0].chatId).toBe("12345");
    expect(telegram.texts[0].text).toContain("#990411 — SanDisk Extreme PRO");
    expect(telegram.texts[0].text).toContain("Verdict: alert · 92% confident");
    expect(telegram.texts[0].text).toContain("Alert: not queued");
  });

  it("opens profile, stats, mutes and limit from digest/menu buttons", async () => {
    const { repo, telegram, ctxFor } = await setup({
      profile: EMPTY_PROFILE,
      learningPhaseDays: 7,
    });
    await repo.addMute("Kogan", NOW);
    await handleTelegramUpdate(callbackUpdate("menu:profile"), ctxFor());
    expect(telegram.texts[0].text).toContain("🧠 Your profile");
    await handleTelegramUpdate(callbackUpdate("menu:stats"), ctxFor());
    expect(telegram.texts[1].text).toContain("📊 Stats (last 24h)");
    await handleTelegramUpdate(callbackUpdate("menu:mutes"), ctxFor());
    expect(telegram.texts[2].text).toContain("Muted stores:");
    expect(telegram.texts[2].replyMarkup).toMatchObject({
      inline_keyboard: [[{ text: "♻️ Unmute Kogan", callback_data: "unmute:kogan" }]],
    });
    await handleTelegramUpdate(callbackUpdate("menu:limit"), ctxFor());
    expect(telegram.texts[3].text).toContain("Daily alert cap:");
  });

  it("undoes a single tap from the inline Undo button and restores alert buttons", async () => {
    const { repo, telegram, ctxFor } = await setup();
    await seedAlert(repo, 1050, "Dyson V15 Vacuum $899 @ Harvey Norman");
    await handleTelegramUpdate(callbackUpdate("fb:mute:1050"), ctxFor());
    expect(await repo.isMuted("Harvey Norman")).toBe(true);
    expect(telegram.edits[0].replyMarkup).toEqual({
      inline_keyboard: [[{ text: "↩︎ Undo", callback_data: "undo:1050" }]],
    });

    await handleTelegramUpdate(callbackUpdate("undo:1050"), ctxFor(NOW + 5));
    expect(telegram.answers[telegram.answers.length - 1].text).toBe(
      "Undone · unmuted Harvey Norman",
    );
    expect(await repo.getFeedback(1050)).toBeNull();
    expect(await repo.isMuted("Harvey Norman")).toBe(false);
    expect(telegram.edits[1].footer).toBe("");
    expect(telegram.edits[1].replyMarkup).toMatchObject({
      inline_keyboard: expect.arrayContaining([
        expect.arrayContaining([expect.objectContaining({ callback_data: "fb:like:1050" })]),
      ]),
    });

    await handleTelegramUpdate(callbackUpdate("undo:1050"), ctxFor(NOW + 6));
    expect(telegram.answers[telegram.answers.length - 1].text).toBe("Nothing to undo");
  });

  it("shows and updates the daily alert cap with /limit", async () => {
    const { repo, telegram, ctxFor } = await setup({ maxPushesPerDay: 15 });

    await handleTelegramUpdate(commandUpdate("/limit"), ctxFor());
    expect(telegram.texts[0].text).toContain("Daily alert cap: 15");

    await handleTelegramUpdate(commandUpdate("/limit 5"), ctxFor());
    expect(telegram.texts[1].text).toContain("Daily alert cap set to 5");
    expect(await repo.getIntKV("max_pushes_per_day")).toBe(5);

    await handleTelegramUpdate(commandUpdate("/limit 99"), ctxFor());
    expect(telegram.texts[2].text).toContain("Usage: /limit <1-50>");

    await handleTelegramUpdate(commandUpdate("/stats"), ctxFor());
    expect(telegram.texts[3].text).toContain("Sent last 24h: 0 / 5");

    await handleTelegramUpdate(commandUpdate("/limit reset"), ctxFor());
    expect(telegram.texts[4].text).toContain("Daily alert cap reset to 15");
    expect(await repo.getKV("max_pushes_per_day")).toBeNull();
  });

  it("reports stats and handles unknown commands and plain text", async () => {
    const { repo, telegram, ctxFor } = await setup();
    await seedAlert(repo, 1010, "Samsung SSD $149 @ Amazon AU");
    await handleTelegramUpdate(callbackUpdate("fb:like:1010"), ctxFor());
    await repo.enqueueNotification(
      1999,
      NOW,
      JSON.stringify({ discovery: { trigger: "upvotes", controversial: false } }),
    );
    await handleTelegramUpdate(commandUpdate("/stats"), ctxFor());
    const summary = telegram.texts[0];
    expect(summary.text).toContain("📊 Stats (last 24h)");
    expect(summary.text).toContain("Sent last 24h: 0 / 15");
    expect(summary.text).toContain("Suppressed: 0 total");
    expect(summary.text).toContain("Profile confidence: Low — 1 reaction · 1 like");
    expect(summary.text).toContain("Health: warn · heartbeat unknown · classifier failures 24h: 0");
    expect(summary.text).toContain("Learning phase: off");
    expect(summary.text).not.toContain("ozb-deals stats");
    expect(summary.replyMarkup).toEqual({
      inline_keyboard: [[{ text: "📊 More stats", callback_data: "stats:more" }]],
    });

    await handleTelegramUpdate(callbackUpdate("stats:more"), ctxFor());
    const detail = telegram.textEdits[0].text;
    expect(detail).toContain("ozb-deals stats");
    expect(detail).toContain("Deals: 1 (unclassified: 0)");
    expect(detail).toContain("Verdicts: alert 1");
    expect(detail).toContain("Feedback: 1 · Mutes: 0 · Preferences: 0");
    expect(detail).toContain("Discovery pushes: 1");
    expect(detail).toContain("Learning phase: off");
    expect(telegram.textEdits[0].replyMarkup).toEqual({
      inline_keyboard: [[{ text: "🔙 Summary", callback_data: "stats:summary" }]],
    });

    await handleTelegramUpdate(callbackUpdate("stats:summary"), ctxFor());
    expect(telegram.textEdits[1].text).toContain("📊 Stats (last 24h)");

    await handleTelegramUpdate(commandUpdate("/frobnicate"), ctxFor());
    expect(telegram.texts[1].text).toContain("Unknown command /frobnicate");
    expect(await handleTelegramUpdate(commandUpdate("hello there"), ctxFor())).toBe("ignored");
    expect(telegram.texts).toHaveLength(2);
  });
});
