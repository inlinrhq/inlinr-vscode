import { afterEach, describe, expect, it, vi } from "vitest";

const vscodeMock = vi.hoisted(() => ({
  extensions: { getExtension: vi.fn() },
}));

vi.mock("vscode", () => vscodeMock);

import { getGitAPI, resetGitAPI } from "./git";

function gitExtension(exports: Record<string, unknown>) {
  return { isActive: true, activate: vi.fn(), exports };
}

afterEach(() => {
  resetGitAPI();
  vscodeMock.extensions.getExtension.mockReset();
  vi.useRealTimers();
});

describe("getGitAPI", () => {
  it("gives the API once the git extension has scanned", async () => {
    const api = { state: "initialized" };
    vscodeMock.extensions.getExtension.mockReturnValue(
      gitExtension({ enabled: true, getAPI: () => api }),
    );
    expect(await getGitAPI()).toBe(api);
  });

  it("gives null when git is turned off, without asking for the API", async () => {
    const getAPI = vi.fn(() => {
      throw new Error("Git model not found");
    });
    vscodeMock.extensions.getExtension.mockReturnValue(
      gitExtension({ enabled: false, getAPI }),
    );
    expect(await getGitAPI()).toBeNull();
    expect(getAPI).not.toHaveBeenCalled();
  });

  it("asks again once git is turned on", async () => {
    const api = { state: "initialized" };
    const exports = { enabled: false, getAPI: () => api };
    vscodeMock.extensions.getExtension.mockReturnValue(gitExtension(exports));
    expect(await getGitAPI()).toBeNull();
    exports.enabled = true;
    expect(await getGitAPI()).toBe(api);
  });

  it("shares one load between concurrent flushes", async () => {
    const api = { state: "initialized" };
    vscodeMock.extensions.getExtension.mockReturnValue(
      gitExtension({ enabled: true, getAPI: () => api }),
    );
    const [a, b] = await Promise.all([getGitAPI(), getGitAPI()]);
    expect(a).toBe(api);
    expect(b).toBe(api);
    expect(vscodeMock.extensions.getExtension).toHaveBeenCalledTimes(1);
  });

  it("uses a scan that ends after the wait on the next flush", async () => {
    vi.useFakeTimers();
    let finish: (state: string) => void = () => {};
    const api = {
      state: "uninitialized",
      onDidChangeState: (cb: (state: string) => void) => {
        finish = cb;
        return { dispose() {} };
      },
    };
    vscodeMock.extensions.getExtension.mockReturnValue(
      gitExtension({ enabled: true, getAPI: () => api }),
    );
    const first = getGitAPI();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await first).toBeNull();
    finish("initialized");
    expect(await getGitAPI()).toBe(api);
  });

  it("gives null on a throw, and asks again on the next flush", async () => {
    const api = { state: "initialized" };
    const getAPI = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error("Git model not found");
      })
      .mockReturnValue(api);
    vscodeMock.extensions.getExtension.mockReturnValue(
      gitExtension({ enabled: true, getAPI }),
    );
    expect(await getGitAPI()).toBeNull();
    expect(await getGitAPI()).toBe(api);
  });

  it("stops waiting for a scan that never ends", async () => {
    vi.useFakeTimers();
    const api = {
      state: "uninitialized",
      onDidChangeState: () => ({ dispose() {} }),
    };
    vscodeMock.extensions.getExtension.mockReturnValue(
      gitExtension({ enabled: true, getAPI: () => api }),
    );
    const pending = getGitAPI();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await pending).toBeNull();
  });
});
