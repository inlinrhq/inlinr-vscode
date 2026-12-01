import { describe, expect, it } from "vitest";
import { pickDeviceToken, updateFrom, updateLine } from "./today";

describe("pickDeviceToken", () => {
  it("takes the machine's token from config.toml", () => {
    expect(
      pickDeviceToken(
        '[auth]\n  device_token = "in_d_cli"\n',
        '{"deviceToken":"in_d_plugin"}',
      ),
    ).toBe("in_d_cli");
  });

  it("falls back to an older Claude Code plugin's token", () => {
    expect(
      pickDeviceToken(
        '[auth]\n  device_token = ""\n',
        '{"deviceToken":"in_d_plugin"}',
      ),
    ).toBe("in_d_plugin");
    expect(pickDeviceToken(null, '{"deviceToken":"in_d_plugin"}')).toBe(
      "in_d_plugin",
    );
  });

  it("has none when neither file has one", () => {
    expect(pickDeviceToken(null, null)).toBeNull();
    expect(pickDeviceToken("", "not json")).toBeNull();
    expect(pickDeviceToken(null, '{"deviceToken":""}')).toBeNull();
  });
});

describe("updateFrom", () => {
  it("names a newer version and its fixes", () => {
    expect(
      updateFrom("0.5.4", { version: "0.6.1", fixes: ["tracking"] }),
    ).toEqual({ version: "0.6.1", fixes: ["tracking"] });
  });

  it("says nothing when this version is the latest or newer", () => {
    expect(updateFrom("0.6.1", { version: "0.6.1", fixes: [] })).toBeNull();
    expect(updateFrom("0.7.0", { version: "0.6.1", fixes: [] })).toBeNull();
    expect(updateFrom("0.6.1", undefined)).toBeNull();
  });

  it("compares per part and drops what it does not know", () => {
    expect(updateFrom("0.9.9", { version: "0.10.0", fixes: [] })).toEqual({
      version: "0.10.0",
      fixes: [],
    });
    expect(
      updateFrom("0.5.4", {
        version: "0.6.1",
        fixes: ["tracking", "speed" as never],
      }),
    ).toEqual({ version: "0.6.1", fixes: ["tracking"] });
    expect(updateFrom("0.5.4", { version: "next", fixes: [] })).toBeNull();
  });
});

describe("updateLine", () => {
  it("says the version and its fixes", () => {
    expect(updateLine({ version: "0.6.2", fixes: [] })).toBe(
      "inlinr 0.6.2 is out. Update it from Extensions.",
    );
    expect(
      updateLine({ version: "0.6.2", fixes: ["privacy", "tracking"] }),
    ).toBe(
      "inlinr 0.6.2 is out, with a privacy fix and a tracking fix. Update it from Extensions.",
    );
  });
});
