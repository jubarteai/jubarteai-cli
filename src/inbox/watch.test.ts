import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { INBOX_MS_PER_MINUTE } from "../constants.js";
import { DEFAULT_WATCH_DEPS, runWatchSession, watchUntilDone } from "./watch.js";
import type { WatchDeps } from "./watch.js";
import type { ExtendResult } from "./extend.js";

const TOKEN = "jbw_" + "b".repeat(32);

type Watch = { url: URL; polls: () => number; modes: Array<string | undefined>; close: () => Promise<void> };

/** A watch endpoint: `answer(index)` is the JSON body (and status) of the index-th poll. */
async function startWatch(answer: (index: number) => { status?: number; body: unknown }): Promise<Watch> {
  let polls = 0;
  const modes: Array<string | undefined> = [];
  const server = http.createServer((req, res) => {
    modes.push(req.headers["x-jubarteai-watch"] as string | undefined);
    const { status = 200, body } = answer(polls++);
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: new URL(`http://127.0.0.1:${port}/api/mcp/inbox-watch`),
    polls: () => polls,
    modes,
    close: () => new Promise((resolve) => (server.closeAllConnections(), server.close(() => resolve()))),
  };
}

const open: Watch[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((w) => w.close()));
});
async function watching(answer: Parameters<typeof startWatch>[0]): Promise<Watch> {
  const watch = await startWatch(answer);
  open.push(watch);
  return watch;
}

const T0 = 1_700_000_000_000;

/** A virtual clock: sleeping advances it, so hours of watching take milliseconds. */
function virtual(overrides: Partial<WatchDeps> = {}) {
  const clock = { t: T0 };
  const sleeps: number[] = [];
  const deps: WatchDeps = {
    ...DEFAULT_WATCH_DEPS,
    // Never the ambient environment (JUBARTEAI_UNATTENDED, CLAUDE_PID, … from the runner).
    env: {},
    now: () => clock.t,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock.t += ms;
    },
    // Each empty poll "takes" a minute of virtual time.
    minPollMs: 60_000,
    retryAfterServerMs: 5_000,
    retryAfterNetworkMs: 5_000,
    jitter: 0,
    renewAheadMs: 120_000,
    ...overrides,
  };
  return { clock, deps, sleeps };
}

type ExtendCall = { at: number; minutes: number };
/** An `extend` that records when it was called and answers from `answers` (the last answer repeats). */
function extender(clock: { t: number }, answers: Array<(minutes: number) => ExtendResult>) {
  const calls: ExtendCall[] = [];
  const extend: WatchDeps["extend"] = async (_url, _token, minutes) => {
    calls.push({ at: clock.t, minutes });
    const answer = answers[Math.min(calls.length - 1, answers.length - 1)]!;
    return answer(minutes);
  };
  return { calls, extend };
}

const extended = (clock: { t: number }) => (minutes: number): ExtendResult => ({
  kind: "extended",
  expiresAtMs: clock.t + minutes * INBOX_MS_PER_MINUTE,
});

const never = new AbortController().signal;

describe("watchUntilDone (a plain watch)", () => {
  it("returns the first pending answer", async () => {
    const watch = await watching((i) => ({ body: { pending: i < 2 ? 0 : 3 } }));
    const { deps } = virtual();
    expect(await watchUntilDone(watch.url, TOKEN, T0 + 3_600_000, deps, never)).toEqual({ kind: "pending", pending: 3 });
    expect(watch.polls()).toBe(3);
  });

  it("ends expired at its expiry, with no renewal", async () => {
    const watch = await watching(() => ({ body: { pending: 0 } }));
    const { deps } = virtual();
    expect(await watchUntilDone(watch.url, TOKEN, T0 + 300_000, deps, never)).toEqual({ kind: "stopped", reason: "expired" });
  });
});

const REST = { pending: 0, resting: true, retry_after_seconds: 300 };

describe("a plain watch and resting", () => {
  it("never says it can rest, and reads a resting answer as an empty one", async () => {
    const watch = await watching((i) => ({ body: i < 2 ? REST : { pending: 1 } }));
    const { deps, sleeps } = virtual({ minPollMs: 1_000 });
    expect(await watchUntilDone(watch.url, TOKEN, T0 + 3_600_000, deps, never)).toEqual({ kind: "pending", pending: 1 });
    expect(watch.modes).toEqual([undefined, undefined, undefined]);
    expect(Math.max(...sleeps)).toBeLessThanOrEqual(1_000);
  });
});

describe("runWatchSession", () => {
  it("renews about two minutes before expiry, keeps polling past the original expiry and ends on a pending message", async () => {
    const watch = await watching((i) => ({ body: { pending: i >= 12 ? 1 : 0 } }));
    const { clock, deps } = virtual();
    const { calls, extend } = extender(clock, [extended(clock)]);
    const result = await runWatchSession(watch.url, TOKEN, { expiresAtMs: T0 + 5 * 60_000, minutes: 5 }, { ...deps, extend }, never);
    expect(result).toEqual({ kind: "pending", pending: 1 });
    // 12 one-minute polls ran: far past the original 5 minutes.
    expect(clock.t - T0).toBeGreaterThanOrEqual(12 * 60_000);
    expect(calls.length).toBeGreaterThanOrEqual(2);
    // The first renewal came at expiry − 120 s (the loop polls in whole minutes here, so allow one step) and each asks for the same window.
    expect(calls[0]!.at).toBeGreaterThanOrEqual(T0 + 3 * 60_000);
    expect(calls[0]!.at).toBeLessThanOrEqual(T0 + 3 * 60_000 + 60_000);
    expect(calls.every((c) => c.minutes === 5)).toBe(true);
    // The next renewal is due the lead before the new expiry (window − 120 s = 180 s later), not back to back.
    expect(calls[1]!.at - calls[0]!.at).toBeGreaterThanOrEqual(3 * 60_000);
    expect(calls[1]!.at - calls[0]!.at).toBeLessThan(5 * 60_000);
  });

  it("renews half a window before expiry when the window is shorter than twice the lead", async () => {
    const watch = await watching(() => ({ body: { pending: 0 } }));
    const { clock, deps } = virtual({ minPollMs: 1_000 });
    const { calls, extend } = extender(clock, [extended(clock), () => ({ kind: "stopped", reason: "agent_disconnected" })]);
    await runWatchSession(watch.url, TOKEN, { expiresAtMs: T0 + 60_000, minutes: 1 }, { ...deps, extend }, never);
    expect(calls[0]!.at).toBeGreaterThanOrEqual(T0 + 30_000);
    expect(calls[0]!.at).toBeLessThan(T0 + 32_000);
  });

  it("falls back to the original expiry when the server has no extend endpoint", async () => {
    const watch = await watching(() => ({ body: { pending: 0 } }));
    const { clock, deps } = virtual();
    const { calls, extend } = extender(clock, [() => ({ kind: "unsupported" })]);
    const result = await runWatchSession(watch.url, TOKEN, { expiresAtMs: T0 + 5 * 60_000, minutes: 5 }, { ...deps, extend }, never);
    expect(result).toEqual({ kind: "stopped", reason: "expired" });
    expect(calls).toHaveLength(1);
    expect(clock.t).toBeGreaterThanOrEqual(T0 + 5 * 60_000);
    expect(clock.t).toBeLessThan(T0 + 5 * 60_000 + 61_000);
  });

  it.each<[ExtendResult, string]>([
    [{ kind: "stopped", reason: "invalid_or_expired_watch" }, "invalid_or_expired_watch"],
    [{ kind: "stopped", reason: "agent_disconnected" }, "agent_disconnected"],
  ])("stops with the matching reason when the renewal is refused (%j)", async (refusal, reason) => {
    const watch = await watching(() => ({ body: { pending: 0 } }));
    const { clock, deps } = virtual();
    const { extend } = extender(clock, [() => refusal]);
    const result = await runWatchSession(watch.url, TOKEN, { expiresAtMs: T0 + 5 * 60_000, minutes: 5 }, { ...deps, extend }, never);
    expect(result).toEqual({ kind: "stopped", reason });
  });

  it("keeps trying while the network is down, past the expiry, less and less often, and ends expired once the server refuses", async () => {
    const watch = await watching(() => ({ body: { pending: 0 } }));
    const { clock, deps } = virtual({ minPollMs: 10_000 });
    const { calls, extend } = extender(clock, [
      ...Array.from({ length: 40 }, () => (): ExtendResult => ({ kind: "network" })),
      () => ({ kind: "stopped", reason: "invalid_or_expired_watch" }),
    ]);
    const result = await runWatchSession(watch.url, TOKEN, { expiresAtMs: T0 + 5 * 60_000, minutes: 5 }, { ...deps, extend }, never);
    expect(result).toEqual({ kind: "stopped", reason: "expired" });
    expect(calls).toHaveLength(41);
    expect(clock.t).toBeGreaterThan(T0 + 5 * 60_000);
    const gaps = calls.slice(1).map((c, i) => c.at - calls[i]!.at);
    expect(gaps.at(-1)).toBe(60_000);
  });

  it.each(["server", "network"] as const)("keeps polling while renewals fail (%s), so a message still wakes it before the expiry", async (kind) => {
    const renewals = { failed: 0 };
    // Nothing is pending until the second renewal has failed.
    const watch = await watching(() => ({ body: { pending: renewals.failed >= 2 ? 1 : 0 } }));
    const { clock, deps } = virtual({ minPollMs: 1_000 });
    const extend: WatchDeps["extend"] = async () => {
      renewals.failed += 1;
      return { kind };
    };
    const result = await runWatchSession(watch.url, TOKEN, { expiresAtMs: T0 + 5 * 60_000, minutes: 5 }, { ...deps, extend }, never);
    expect(result).toEqual({ kind: "pending", pending: 1 });
    expect(renewals.failed).toBe(2);
    expect(clock.t).toBeLessThan(T0 + 4 * 60_000);
  });

  // The retry pause is jittered, so the next poll's time limit isn't a whole number; AbortSignal.timeout() throws on one.
  it.each(["server", "network"] as const)("carries on after a failed renewal with the real jitter (%s)", async (kind) => {
    const watch = await watching((i) => ({ body: { pending: i >= 9 ? 2 : 0 } }));
    const { clock, deps } = virtual({ jitter: DEFAULT_WATCH_DEPS.jitter, minPollMs: 30_000 });
    const { calls, extend } = extender(clock, [() => ({ kind }), extended(clock)]);
    const result = await runWatchSession(watch.url, TOKEN, { expiresAtMs: T0 + 5 * 60_000, minutes: 5 }, { ...deps, extend }, never);
    expect(result).toEqual({ kind: "pending", pending: 2 });
    expect(calls.length).toBeGreaterThanOrEqual(2);
  });

  it("recovers after a failed renewal: a later one succeeds and the watch carries on", async () => {
    const watch = await watching((i) => ({ body: { pending: i >= 9 ? 2 : 0 } }));
    const { clock, deps } = virtual();
    const { calls, extend } = extender(clock, [() => ({ kind: "server" }), extended(clock)]);
    const result = await runWatchSession(watch.url, TOKEN, { expiresAtMs: T0 + 5 * 60_000, minutes: 5 }, { ...deps, extend }, never);
    expect(result).toEqual({ kind: "pending", pending: 2 });
    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(clock.t - T0).toBeGreaterThan(5 * 60_000);
  });

  it("ends on a pending message at any stretch, including the very first poll", async () => {
    const watch = await watching(() => ({ body: { pending: 4 } }));
    const { clock, deps } = virtual();
    const { calls, extend } = extender(clock, [extended(clock)]);
    expect(await runWatchSession(watch.url, TOKEN, { expiresAtMs: T0 + 5 * 60_000, minutes: 5 }, { ...deps, extend }, never)).toEqual({
      kind: "pending",
      pending: 4,
    });
    expect(calls).toHaveLength(0);
  });

  it("stops with the watch's own refusal when a poll answers 410", async () => {
    const watch = await watching(() => ({ status: 410, body: { error: "agent_disconnected" } }));
    const { clock, deps } = virtual();
    const { extend } = extender(clock, [extended(clock)]);
    expect(await runWatchSession(watch.url, TOKEN, { expiresAtMs: T0 + 5 * 60_000, minutes: 5 }, { ...deps, extend }, never)).toEqual({
      kind: "stopped",
      reason: "agent_disconnected",
    });
  });

  it("keeps going for days: nothing in the watcher ends it", async () => {
    const DAY_MS = 24 * 60 * 60_000;
    const started = { t: 0 };
    const watch = await watching(() => ({ body: { pending: started.t > 3 * DAY_MS ? 1 : 0 } }));
    const { clock, deps } = virtual({
      minPollMs: 30 * 60_000,
      sleep: async (ms) => {
        clock.t += ms;
        started.t = clock.t - T0;
      },
    });
    const { calls, extend } = extender(clock, [extended(clock)]);
    const result = await runWatchSession(watch.url, TOKEN, { expiresAtMs: T0 + 120 * 60_000, minutes: 120 }, { ...deps, extend }, never);
    expect(result).toEqual({ kind: "pending", pending: 1 });
    expect(clock.t - T0).toBeGreaterThan(3 * DAY_MS);
    expect(calls.length).toBeGreaterThan(30);
  });

  it("returns null when stopped, without another request", async () => {
    const watch = await watching(() => ({ body: { pending: 0 } }));
    const { clock, deps } = virtual();
    const { extend } = extender(clock, [extended(clock)]);
    const stop = new AbortController();
    stop.abort();
    expect(await runWatchSession(watch.url, TOKEN, { expiresAtMs: T0 + 5 * 60_000, minutes: 5 }, { ...deps, extend }, stop.signal)).toBeNull();
    expect(watch.polls()).toBe(0);
  });

  it("polls between renewals when the server answers an expiry nearer than the renewal lead", async () => {
    const watch = await watching(() => ({ body: { pending: 0 } }));
    const { clock, deps } = virtual({ minPollMs: 1_000 });
    // Every renewal "succeeds" with an expiry 10 s out, well inside the 120 s lead. Without a floor between renewals the
    // loop would ask again at once, back to back, and never poll for a message.
    const pollsAtRenewal: number[] = [];
    const renewedAt: number[] = [];
    const extend: WatchDeps["extend"] = async () => {
      pollsAtRenewal.push(watch.polls());
      renewedAt.push(clock.t);
      return pollsAtRenewal.length <= 5
        ? { kind: "extended", expiresAtMs: clock.t + 10_000 }
        : { kind: "stopped", reason: "agent_disconnected" };
    };
    const result = await runWatchSession(watch.url, TOKEN, { expiresAtMs: T0 + 5 * 60_000, minutes: 5 }, { ...deps, extend }, never);
    expect(result).toEqual({ kind: "stopped", reason: "agent_disconnected" });
    expect(pollsAtRenewal).toHaveLength(6);
    for (let i = 1; i < pollsAtRenewal.length; i += 1) {
      expect(pollsAtRenewal[i]! - pollsAtRenewal[i - 1]!, `polls before renewal ${i + 1}`).toBeGreaterThanOrEqual(1);
      expect(renewedAt[i]! - renewedAt[i - 1]!, `time before renewal ${i + 1}`).toBeGreaterThanOrEqual(1_000);
    }
  });

  it("retries a poll that answered with a server error after the server delay, and carries on watching", async () => {
    const watch = await watching((i) => (i < 2 ? { status: 503, body: { error: "unavailable" } } : { body: { pending: 1 } }));
    const { clock, deps, sleeps } = virtual({ retryAfterServerMs: 7_000, retryAfterNetworkMs: 3_000 });
    const { calls, extend } = extender(clock, [extended(clock)]);
    const result = await runWatchSession(watch.url, TOKEN, { expiresAtMs: T0 + 5 * 60_000, minutes: 5 }, { ...deps, extend }, never);
    expect(result).toEqual({ kind: "pending", pending: 1 });
    expect(watch.polls()).toBe(3);
    expect(sleeps).toEqual([7_000, 14_000]);
    expect(calls).toHaveLength(0);
  });

  it("never lets a server push the expiry further than the window it asked for", async () => {
    const watch = await watching(() => ({ body: { pending: 0 } }));
    const { clock, deps } = virtual();
    // A server that answers a year ahead: the next renewal must still come within about one window.
    const { calls, extend } = extender(clock, [() => ({ kind: "extended", expiresAtMs: clock.t + 365 * 24 * 60 * 60 * 1000 }), () => ({ kind: "stopped", reason: "agent_disconnected" })]);
    await runWatchSession(watch.url, TOKEN, { expiresAtMs: T0 + 5 * 60_000, minutes: 5 }, { ...deps, extend }, never);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.at - calls[0]!.at).toBeLessThan(7 * 60_000);
  });

  it("rests while the server says so, renewing its watch, and listens again when told to", async () => {
    const watch = await watching((i) => ({ body: i < 4 ? REST : i < 6 ? { pending: 0 } : { pending: 2 } }));
    const { clock, deps, sleeps } = virtual({ minPollMs: 1_000 });
    const { calls, extend } = extender(clock, [extended(clock)]);
    const result = await runWatchSession(watch.url, TOKEN, { expiresAtMs: T0 + 15 * 60_000, minutes: 15 }, { ...deps, extend }, never);
    expect(result).toEqual({ kind: "pending", pending: 2 });
    expect(watch.modes).toEqual(Array.from({ length: 7 }, () => "rest"));
    // Five minutes between questions, except where a renewal was due first.
    expect(sleeps.filter((ms) => ms === 300_000).length).toBeGreaterThanOrEqual(2);
    expect(calls.length).toBeGreaterThanOrEqual(1);
  });

  it.each([
    ["shorter than half a minute", 1, 30_000],
    ["longer than a quarter of an hour", 86_400, 15 * 60_000],
    ["not a number", "soon", 15 * 60_000],
  ])("keeps the rest between half a minute and a quarter of an hour (%s)", async (_label, seconds, expected) => {
    const watch = await watching((i) => ({ body: i === 0 ? { ...REST, retry_after_seconds: seconds } : { pending: 1 } }));
    const { clock, deps, sleeps } = virtual();
    const { extend } = extender(clock, [extended(clock)]);
    await runWatchSession(watch.url, TOKEN, { expiresAtMs: T0 + 120 * 60_000, minutes: 120 }, { ...deps, extend }, never);
    expect(sleeps).toEqual([expected]);
  });

  it("carries on by itself after the computer slept past the expiry", async () => {
    let slept = false;
    const watch = await watching((i) => ({ body: { pending: i >= 3 ? 1 : 0 } }));
    const { clock, deps } = virtual({
      sleep: async (ms) => {
        // The first pause lasts the night.
        clock.t += slept ? ms : 9 * 60 * 60_000;
        slept = true;
      },
    });
    const { calls, extend } = extender(clock, [extended(clock)]);
    const result = await runWatchSession(watch.url, TOKEN, { expiresAtMs: T0 + 120 * 60_000, minutes: 120 }, { ...deps, extend }, never);
    expect(result).toEqual({ kind: "pending", pending: 1 });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.at).toBe(T0 + 9 * 60 * 60_000);
  });

  it("extends a watch the server calls expired before giving it up", async () => {
    const refusal = { status: 401, body: { error: "invalid_or_expired_watch" } };
    const watch = await watching((i) => (i === 0 ? refusal : { body: { pending: 1 } }));
    const { clock, deps } = virtual();
    const { calls, extend } = extender(clock, [extended(clock)]);
    const result = await runWatchSession(watch.url, TOKEN, { expiresAtMs: T0 + 120 * 60_000, minutes: 120 }, { ...deps, extend }, never);
    expect(result).toEqual({ kind: "pending", pending: 1 });
    expect(calls).toHaveLength(1);
  });

  it.each<[string, ExtendResult | "extended", number]>([
    ["the server refuses to extend it", { kind: "stopped", reason: "invalid_or_expired_watch" }, 1],
    ["the server can't extend", { kind: "unsupported" }, 1],
    ["it is refused again right after being extended", "extended", 2],
  ])("stops a watch the server refuses when %s", async (_label, answer, polls) => {
    const watch = await watching(() => ({ status: 401, body: { error: "invalid_or_expired_watch" } }));
    const { clock, deps } = virtual();
    const { calls, extend } = extender(clock, [answer === "extended" ? extended(clock) : () => answer]);
    const result = await runWatchSession(watch.url, TOKEN, { expiresAtMs: T0 + 120 * 60_000, minutes: 120 }, { ...deps, extend }, never);
    expect(result).toEqual({ kind: "stopped", reason: "invalid_or_expired_watch" });
    expect(calls).toHaveLength(1);
    expect(watch.polls()).toBe(polls);
  });

  it("keeps watching when this computer's clock runs ahead of the server's", async () => {
    // The server's new expiry is already past by this clock, every time.
    const watch = await watching((i) => ({ body: { pending: i >= 5 ? 1 : 0 } }));
    const { clock, deps } = virtual();
    const { calls, extend } = extender(clock, [() => ({ kind: "extended", expiresAtMs: clock.t - 60 * 60_000 })]);
    const result = await runWatchSession(watch.url, TOKEN, { expiresAtMs: T0 - 60_000, minutes: 120 }, { ...deps, extend }, never);
    expect(result).toEqual({ kind: "pending", pending: 1 });
    expect(calls).toHaveLength(1);
  });
});
