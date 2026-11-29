import { describe, expect, it, vi } from "vitest";

import { Store } from "./store.ts";
import { askToUseYourComputer, claimWithYourComputerConsent, resolveYourComputerAsk, yourComputerCallFrom, YourComputerDeclined } from "./your-computer-consent.ts";

describe("claimWithYourComputerConsent", () => {
  const run = (levels: boolean[], answer: "allow" | "deny" = "allow") => {
    const steps: string[] = [];
    let reads = 0;
    const askNow = () => levels[Math.min(reads++, levels.length - 1)];
    const ask = async () => { steps.push("ask"); if (answer === "deny") throw new YourComputerDeclined("no"); };
    const bind = async () => { steps.push("bind"); };
    return { steps, done: claimWithYourComputerConsent(askNow, ask, bind) };
  };

  it("never asks at Full access, before or after the wait", async () => {
    const { steps, done } = run([false, false]);
    await done;
    expect(steps).toEqual(["bind"]);
  });

  it("asks once, before the wait, below Full access", async () => {
    const { steps, done } = run([true, true]);
    await done;
    expect(steps).toEqual(["ask", "bind"]);
  });

  it("asks after the wait when the thread dropped to Ask while it waited", async () => {
    const { steps, done } = run([false, true]);
    await done;
    expect(steps).toEqual(["bind", "ask"]);
  });

  it("fails the claim when the person denies after the wait", async () => {
    const { steps, done } = run([false, true], "deny");
    await expect(done).rejects.toBeInstanceOf(YourComputerDeclined);
    expect(steps).toEqual(["bind", "ask"]);
  });
});

describe("what a call on the person's computer asks about", () => {
  it("asks about their files for a file call, and about the app or site otherwise", () => {
    expect(yourComputerCallFrom(new URLSearchParams("files=1"))).toEqual({ files: true });
    expect(yourComputerCallFrom(new URLSearchParams("files=1&app=Chrome"))).toEqual({ files: true });
    expect(yourComputerCallFrom(new URLSearchParams("files=yes&app=Chrome"))).toEqual({ app: "Chrome" });
    expect(yourComputerCallFrom(new URLSearchParams(""))).toBeUndefined();
  });
});

describe("ego-lite site permission", () => {
  const origin = "https://portal.example:8443";
  it.each(["allow", "deny"] as const)("persists the site card and honors %s", async answer => {
    const store = new Store(() => ({ instanceId: "claude", model: "fixture" }));
    const bot = store.createBot({ name: "Mochi" });
    const notify = vi.fn();
    const approval = askToUseYourComputer({ store, notify }, bot, { threadId: bot.threadId, generation: "one" }, { egoOrigin: origin });
    const card = store.messagesFor(bot.threadId).at(-1)!.card!;
    expect(card.yourComputer).toEqual({ egoOrigin: origin });
    expect(card.title).toContain(origin);
    expect(card.title).toMatch(/this turn only.*foreground/);
    expect(card.subtitle).toContain("deny this request");
    expect(card.options).toEqual(["Allow once", "Deny"]);
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ body: card.title }));
    expect(resolveYourComputerAsk(card.requestId!, answer)).toBe(true);
    if (answer === "deny") await expect(approval).rejects.toBeInstanceOf(YourComputerDeclined);
    else await expect(approval).resolves.toBeUndefined();
    expect(store.messagesFor(bot.threadId).at(-1)!.card!.answered).toBe(answer);
    expect(resolveYourComputerAsk(card.requestId!, "allow")).toBe(false);
  });

  it("rejects invalid origins before offering any computer permission", async () => {
    const store = new Store(() => ({ instanceId: "claude", model: "fixture" }));
    const bot = store.createBot({ name: "Mochi" });
    const messages = store.messagesFor(bot.threadId).length;
    for (const egoOrigin of ["https://example.com/login", "https://person@example.com", "https://example.com?q=1", "file://", "null", ""]) {
      await expect(askToUseYourComputer({ store }, bot, { threadId: bot.threadId, generation: "one" }, { egoOrigin }))
        .rejects.toBeInstanceOf(YourComputerDeclined);
    }
    expect(store.messagesFor(bot.threadId)).toHaveLength(messages);
  });
});
