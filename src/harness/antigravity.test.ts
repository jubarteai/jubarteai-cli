import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AGENT_COMMANDS, PERSON_COMMANDS } from "./agent-commands.js";
import { COMMAND_ENTRIES, antigravityAdapter, onlyAntigravityUsesGeminiDir } from "./antigravity.js";
import { geminiCliAdapter } from "./gemini-cli.js";
import type { PlanStep } from "../safe-edit/plan.js";
import type { DetectEnv, InitCtx, ManualInstructions } from "./types.js";

let home: string;
let savedHome: string | undefined;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "jubarteai-antigravity-")));
  // The writers only follow a path inside the home directory they know.
  savedHome = process.env["HOME"];
  process.env["HOME"] = home;
});
afterEach(() => {
  if (savedHome === undefined) delete process.env["HOME"];
  else process.env["HOME"] = savedHome;
  rmSync(home, { recursive: true, force: true });
});

const PROGRAM = '"/opt/node" "/opt/jubarteai.js"';
const hooksFile = (): string => join(home, ".gemini", "config", "hooks.json");
const settingsFile = (): string => join(home, ".gemini", "antigravity-cli", "settings.json");
const isManual = (v: unknown): v is ManualInstructions => typeof v === "object" && v !== null && "kind" in v && v.kind === "manual";
const command = (event: string, program = PROGRAM): string => `${program} hook ${event} --harness antigravity`;
const OURS = {
  SessionStart: [{ type: "command", command: command("session-start"), timeout: 8 }],
  PreInvocation: [{ type: "command", command: command("user-prompt-submit"), timeout: 8 }],
};

/** A machine with the Antigravity CLI installed, on POSIX rules whatever this test runs on. */
function ctx(over: Partial<InitCtx> = {}): InitCtx {
  return { home, env: {}, platform: "linux", which: (c) => (c === "agy" ? "/usr/bin/agy" : null), projectRoot: null, cliCommand: "jubarteai", hookCommand: PROGRAM, ...over };
}
function put(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value), { mode: 0o600 });
}
const read = (file: string): unknown => JSON.parse(readFileSync(file, "utf8"));

async function hooksStep(c: InitCtx = ctx()): Promise<PlanStep> {
  const steps = await antigravityAdapter.hooks(c);
  if (!Array.isArray(steps) || steps[0] === undefined) throw new Error("expected a step");
  return steps[0];
}
async function permissionStep(c: InitCtx = ctx()): Promise<PlanStep> {
  const step = await antigravityAdapter.permission(c);
  if (step === null || isManual(step)) throw new Error("expected a step");
  return step;
}
async function uninstall(): Promise<void> {
  for (const item of await antigravityAdapter.uninstall(ctx())) if (!isManual(item)) expect((await item.apply()).status).toBe("configured");
}

describe("detection", () => {
  const env = (which: string | null = null): DetectEnv => ({ home, env: {}, platform: "linux", which: (c) => (c === which ? `/bin/${c}` : null) });

  it("finds the agy command, or the folder of the app, the CLI or the IDE", async () => {
    expect(await antigravityAdapter.detect(env())).toBe(false);
    expect(await antigravityAdapter.detect(env("agy"))).toBe(true);
    for (const folder of ["antigravity", "antigravity-cli", "antigravity-ide"]) {
      mkdirSync(join(home, ".gemini", folder), { recursive: true });
      expect(await antigravityAdapter.detect(env()), folder).toBe(true);
      rmSync(join(home, ".gemini"), { recursive: true });
    }
  });

  it("does not take Gemini CLI for Antigravity, nor Antigravity for Gemini CLI", async () => {
    put(join(home, ".gemini", "settings.json"), {});
    expect(await antigravityAdapter.detect(env())).toBe(false);
    expect(await geminiCliAdapter.detect(env())).toBe(true);

    rmSync(join(home, ".gemini"), { recursive: true });
    for (const folder of ["antigravity-cli", "config", "skills"]) mkdirSync(join(home, ".gemini", folder), { recursive: true });
    put(join(home, ".gemini", "GEMINI.md"), "rules");
    expect(onlyAntigravityUsesGeminiDir(home)).toBe(true);
    expect(await geminiCliAdapter.detect(env())).toBe(false);
    expect(await geminiCliAdapter.detect(env("gemini"))).toBe(true);

    // Both are here: Gemini CLI left a file of its own.
    put(join(home, ".gemini", "oauth_creds.json"), {});
    expect(await antigravityAdapter.detect(env())).toBe(true);
    expect(await geminiCliAdapter.detect(env())).toBe(true);
  });
});

describe("hooks", () => {
  it("writes our named set, with the events directly under it and timeouts in seconds", async () => {
    const step = await hooksStep();
    expect(step.sensitive).toBe(true);
    expect(step.preview).toContain(command("user-prompt-submit"));
    expect((await step.apply()).status).toBe("configured");
    expect(read(hooksFile())).toEqual({ jubarteai: OURS });
    expect((await antigravityAdapter.inspect(ctx())).hooks).toBe("configured");
    expect((await hooksStep()).sensitive).toBe(false);
  });

  it("keeps other sets and entries, updates a stale program in place and drops a duplicate of ours", async () => {
    const other = { PreInvocation: [{ type: "command", command: "./mine.sh" }] };
    const mine = { type: "command", command: "echo hi" };
    const old = { type: "command", command: command("session-start", "/old/node"), timeout: 3 };
    put(hooksFile(), { reminder: other, jubarteai: { SessionStart: [mine, old, { ...old }] } });
    expect((await antigravityAdapter.inspect(ctx())).hooks).toBe("partial");
    await (await hooksStep()).apply();
    expect(read(hooksFile())).toEqual({ reminder: other, jubarteai: { SessionStart: [mine, ...OURS.SessionStart], PreInvocation: OURS.PreInvocation } });
  });

  it("leaves a shape it can't merge into, and prints instructions for a file with comments", async () => {
    put(hooksFile(), { jubarteai: { SessionStart: "x" } });
    expect(await (await hooksStep()).apply()).toMatchObject({ status: "skipped", detail: expect.stringContaining("jubarteai.SessionStart") as string });
    put(hooksFile(), "// mine\n{}");
    const printed = await antigravityAdapter.hooks(ctx());
    expect(isManual(printed) && printed.lines.join("\n")).toContain('"PreInvocation"');
    expect((await antigravityAdapter.inspect(ctx())).hooks).toBe("manual");
  });

  it("says so when the set is switched off", async () => {
    put(hooksFile(), { jubarteai: { enabled: false, ...OURS } });
    expect((await antigravityAdapter.inspect(ctx())).notes.join()).toContain("enabled is false");
  });
});

describe("permission", () => {
  it("allows each agent command in the CLI's settings and no person command, keeping what is there", async () => {
    put(settingsFile(), { modelProvider: "gemini", permissions: { allow: ["command(git)"], deny: ["command(sudo)"] } });
    expect((await antigravityAdapter.inspect(ctx())).permission).toBe("missing");
    expect((await (await permissionStep()).apply()).status).toBe("configured");
    expect(read(settingsFile())).toEqual({ modelProvider: "gemini", permissions: { allow: ["command(git)", ...COMMAND_ENTRIES], deny: ["command(sudo)"] } });
    for (const name of AGENT_COMMANDS) expect(COMMAND_ENTRIES).toContain(`command(jubarteai ${name})`);
    for (const name of PERSON_COMMANDS) expect(COMMAND_ENTRIES).not.toContain(`command(jubarteai ${name})`);
    expect(COMMAND_ENTRIES).not.toContain("command(jubarteai)");
    expect((await antigravityAdapter.inspect(ctx())).permission).toBe("configured");
    expect((await permissionStep()).sensitive).toBe(false);
  });

  it("is printed on Windows and where only the app or the IDE is installed", async () => {
    mkdirSync(join(home, ".gemini", "antigravity"), { recursive: true });
    for (const c of [ctx({ platform: "win32" }), ctx({ which: () => null })]) {
      expect(isManual(await antigravityAdapter.permission(c))).toBe(true);
      expect((await antigravityAdapter.inspect(c)).permission).toBe("manual");
    }
    expect(existsSync(settingsFile())).toBe(false);
  });

  it("warns about a rule for the whole program", async () => {
    put(settingsFile(), { permissions: { allow: ["command(jubarteai)"] } });
    expect((await antigravityAdapter.inspect(ctx())).notes.join()).toContain('"command(jubarteai)"');
  });
});

describe("MCP cleanup and uninstall", () => {
  it("removes the entry people add from the dashboard, and only that", async () => {
    const file = join(home, ".gemini", "config", "mcp_config.json");
    put(file, { mcpServers: { jubarteai: { serverUrl: "https://jubarte.ai/api/mcp" }, github: { serverUrl: "https://x.test" } } });
    expect((await antigravityAdapter.inspect(ctx())).mcpEntries).toEqual([file]);
    for (const item of await antigravityAdapter.mcpCleanup({ home, projectRoot: null, platform: "linux", startDir: home })) if (!isManual(item)) await item.apply();
    expect(read(file)).toEqual({ mcpServers: { github: { serverUrl: "https://x.test" } } });
  });

  it("finds nothing in the empty file a fresh install leaves", async () => {
    put(join(home, ".gemini", "config", "mcp_config.json"), "");
    expect((await antigravityAdapter.inspect(ctx())).mcpEntries).toEqual([]);
  });

  it("uninstall undoes both writes: files init made go, other people's entries stay", async () => {
    await (await hooksStep()).apply();
    await (await permissionStep()).apply();
    await uninstall();
    expect(existsSync(hooksFile())).toBe(false);
    expect(existsSync(settingsFile())).toBe(false);

    const other = { Stop: [{ type: "command", command: "./mine.sh" }] };
    put(hooksFile(), { reminder: other, jubarteai: OURS });
    put(settingsFile(), { permissions: { allow: ["command(git)", ...COMMAND_ENTRIES] } });
    await uninstall();
    expect(read(hooksFile())).toEqual({ reminder: other });
    expect(read(settingsFile())).toEqual({ permissions: { allow: ["command(git)"] } });
    expect(await antigravityAdapter.uninstall(ctx())).toEqual([]);
  });
});
