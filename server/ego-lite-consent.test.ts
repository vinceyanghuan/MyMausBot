import { expect, it, vi } from "vitest";
import { createEgoLiteConsent } from "./ego-lite-consent.ts";

const origin = "https://example.com";

it("only reuses explicit approval for this seat, turn, and origin", async () => {
  const check = createEgoLiteConsent(), owner = {};
  let taken = 0;
  const seat = () => taken;
  const ask = vi.fn(async () => {});
  expect((await check(owner, origin, seat, ask, true)).held).toBe(true);
  expect(ask).not.toHaveBeenCalled();
  expect((await check(owner, origin, seat, ask)).held).toBe(false);
  expect((await check(owner, origin, seat, ask, true)).held).toBe(false);
  expect((await check({}, origin, seat, ask, true)).held).toBe(true);
  expect((await check(owner, "https://example.org", seat, ask, true)).held).toBe(true);
  taken++;
  expect((await check(owner, origin, seat, ask, true)).held).toBe(true);
  expect(ask).toHaveBeenCalledTimes(1);
});

it("refuses missing seats, declined requests, and a takeover during approval", async () => {
  const check = createEgoLiteConsent(), owner = {};
  const denied = vi.fn(async () => { throw new Error("denied"); });
  expect((await check(owner, origin, () => null, denied)).held).toBe(true);
  expect(denied).not.toHaveBeenCalled();
  expect((await check(owner, origin, () => 0, denied)).held).toBe(true);
  expect((await check(owner, origin, () => 0, denied, true)).held).toBe(true);
  let taken = 1;
  expect((await check(owner, origin, () => taken, async () => { taken++; })).held).toBe(true);
});
