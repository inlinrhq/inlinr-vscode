import { describe, expect, it, vi } from "vitest";
import {
  ASK_AGAIN_AFTER_MS,
  LATER,
  MESSAGE,
  maybeAskToConnect,
  NEVER,
  SIGN_IN,
  type Store,
  shouldAsk,
} from "./connect-prompt";

function memory(seed: Record<string, unknown> = {}): Store & {
  data: Map<string, unknown>;
} {
  const data = new Map<string, unknown>(Object.entries(seed));
  return {
    data,
    get: <T>(k: string) => data.get(k) as T | undefined,
    update: async (k: string, v: unknown) => {
      data.set(k, v);
    },
  };
}

const NOW = 1_766_000_000_000;

describe("shouldAsk", () => {
  const base = {
    connected: false,
    enabled: true,
    never: false,
    askedAt: undefined,
    now: NOW,
  };

  it("asks a machine that was never asked", () => {
    expect(shouldAsk(base)).toBe(true);
  });

  it("never asks a connected machine, whichever plugin connected it", () => {
    expect(shouldAsk({ ...base, connected: true })).toBe(false);
  });

  it("never asks when tracking is off in this editor", () => {
    expect(shouldAsk({ ...base, enabled: false })).toBe(false);
  });

  it("never asks again after Don't ask again", () => {
    expect(shouldAsk({ ...base, never: true })).toBe(false);
  });

  it("waits a day after the last question", () => {
    expect(
      shouldAsk({ ...base, askedAt: NOW - ASK_AGAIN_AFTER_MS + 1000 }),
    ).toBe(false);
    expect(shouldAsk({ ...base, askedAt: NOW - ASK_AGAIN_AFTER_MS })).toBe(
      true,
    );
  });
});

function run(
  store: Store,
  answer: string | undefined,
  connected: boolean[] = [false, false],
) {
  const ask = vi.fn(async () => answer);
  const signIn = vi.fn();
  let call = 0;
  const done = maybeAskToConnect({
    store,
    connected: async () => connected[Math.min(call++, connected.length - 1)],
    enabled: () => true,
    ask,
    signIn,
    now: () => NOW,
  });
  return { done, ask, signIn };
}

describe("maybeAskToConnect", () => {
  it("offers the three choices and signs in on Sign in", async () => {
    const store = memory();
    const { done, ask, signIn } = run(store, SIGN_IN);
    await done;
    expect(ask).toHaveBeenCalledWith(MESSAGE, SIGN_IN, LATER, NEVER);
    expect(signIn).toHaveBeenCalledOnce();
    expect(store.data.get("connectPrompt.askedAt")).toBe(NOW);
  });

  it("does not sign in again when another plugin connected the machine meanwhile", async () => {
    const { done, signIn } = run(memory(), SIGN_IN, [false, true]);
    await done;
    expect(signIn).not.toHaveBeenCalled();
  });

  it("remembers Later as a question asked today", async () => {
    const store = memory();
    const { done, signIn } = run(store, LATER);
    await done;
    expect(signIn).not.toHaveBeenCalled();
    expect(store.data.get("connectPrompt.askedAt")).toBe(NOW);
    expect(store.data.get("connectPrompt.never")).toBeUndefined();
  });

  it("counts a closed notification like Later", async () => {
    const store = memory();
    await run(store, undefined).done;
    expect(store.data.get("connectPrompt.askedAt")).toBe(NOW);
    expect(store.data.get("connectPrompt.never")).toBeUndefined();
  });

  it("stops for good on Don't ask again", async () => {
    const store = memory();
    await run(store, NEVER).done;
    expect(store.data.get("connectPrompt.never")).toBe(true);
  });

  it("stays silent the same day", async () => {
    const store = memory({ "connectPrompt.askedAt": NOW - 60_000 });
    const { done, ask } = run(store, SIGN_IN);
    await done;
    expect(ask).not.toHaveBeenCalled();
  });

  it("stays silent on a connected machine", async () => {
    const { done, ask } = run(memory(), SIGN_IN, [true]);
    await done;
    expect(ask).not.toHaveBeenCalled();
  });
});
