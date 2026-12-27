import { describe, expect, it } from "vitest";

// @ts-expect-error the release script is plain JavaScript outside the TypeScript project
import { releasePlan } from "../scripts/release-plan.mjs";

const plan = releasePlan as (version: string, registry: unknown) => { release: boolean; reason: string };
const npm = { versions: { "1.2.0": {}, "1.10.0": {}, "2.0.0-rc.1": {} }, "dist-tags": { latest: "1.10.0" } };

describe("release-plan", () => {
  it("releases a version that is not on npm and is newer than latest", () => {
    expect(plan("1.10.1", npm).release).toBe(true);
    expect(plan("1.11.0", npm).release).toBe(true);
    expect(plan("2.0.0", npm).release).toBe(true);
    expect(plan("2.0.0-rc.2", npm).release).toBe(true);
  });
  it("does nothing for a version that is already on npm", () => {
    expect(plan("1.10.0", npm).release).toBe(false);
    expect(plan("1.2.0", npm).release).toBe(false);
    expect(plan("2.0.0-rc.1", npm).release).toBe(false);
  });
  it("refuses an unpublished version that is not newer than latest", () => {
    expect(() => plan("1.9.0", npm)).toThrow(/not newer than 1\.10\.0/);
    expect(() => plan("1.10.0-rc.1", npm)).toThrow(/not newer/);
    expect(() => plan("0.99.99", npm)).toThrow(/not newer/);
  });
  it("refuses instead of guessing when npm's answer or the version is unusable", () => {
    expect(() => plan("1.11.0", {})).toThrow(/npm's answer/);
    expect(() => plan("1.11.0", { versions: {} })).toThrow(/npm's answer/);
    expect(() => plan("1.11", npm)).toThrow(/not a version/);
    expect(() => plan("1.11.0\nrelease=true", npm)).toThrow(/not a version/);
  });
});
