// The plugins OpenCode loads, run here against a stand-in for its API and a stub `jubarteai` that records each call.
// The real OpenCode (2.6.7 and 1.19.6) was driven by hand; what it was seen to do is what the stand-ins do.
import { appendFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hookPluginPath, pluginFiles, writePlugin } from "./opencode-plugin.js";

const AGENT = "aaaaaaaa-0000-4000-8000-000000000001";
const IDENTITY = `Your JubarteAI agent_id is ${AGENT} (Swift Otter).`;

vi.setConfig({ testTimeout: 60_000 });

type Call = { args: string[]; session: string; input: { session_id: string; cwd: string } | null; claude: boolean };
type Handler = (input: never, output?: never) => Promise<void>;

let root: string;
let savedHome: string | undefined;

/** Each run appends its call; `hook session-start` prints the identity, `user-prompt-submit` the inbox file (once), and the watcher waits for a `wake` file. */
const STUB = `
import fs from "node:fs";
const args = process.argv.slice(2);
const file = (name) => new URL(name, import.meta.url);
const input = args[0] === "hook" ? JSON.parse(fs.readFileSync(0, "utf8")) : null;
fs.appendFileSync(file("calls"), JSON.stringify({ args, session: process.env.OPENCODE_SESSION_ID, input, claude: "CLAUDE_CODE_SESSION_ID" in process.env }) + "\\n");
const take = (name) => { try { const text = fs.readFileSync(file(name), "utf8"); fs.unlinkSync(file(name)); return text; } catch { return ""; } };
if (args[1] === "session-start") process.stdout.write(fs.existsSync(file("signed-out")) ? "JubarteAI: not signed in here\\n" : ${JSON.stringify(`${IDENTITY}\n`)});
if (args[1] === "user-prompt-submit") process.stdout.write(take("inbox"));
if (args[0] === "inbox") setInterval(() => { const out = take("wake"); if (out !== "") { process.stdout.write(out); process.exit(0); } }, 20);
`;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "jubarteai-plugin-")));
  savedHome = process.env.HOME;
  process.env.HOME = root;
  writeFileSync(join(root, "stub.mjs"), STUB);
  writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module" }));
  for (const file of pluginFiles(root)) expect(writePlugin(file, `"${process.execPath}" "${join(root, "stub.mjs")}"`)).toBeNull();
  vi.stubEnv("CLAUDE_CODE_SESSION_ID", "outer");
});

afterEach(() => {
  vi.unstubAllEnvs();
  Reflect.deleteProperty(globalThis, Symbol.for("jubarteai.opencode.v1"));
  if (savedHome === undefined) delete process.env.HOME;
  else process.env.HOME = savedHome;
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** Each call is a process of its own, which takes a while to start on a busy Windows machine. */
const settled = <T>(check: () => T): Promise<T> => vi.waitFor(check, { timeout: 10_000, interval: 50 });

const calls = (): Call[] =>
  existsSync(join(root, "calls"))
    ? readFileSync(join(root, "calls"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Call)
    : [];
const ran = (): string[] => calls().map((call) => call.args.slice(0, 2).join(" "));
const put = (name: string, text: string): void => appendFileSync(join(root, name), text);
const load = async (path: string) => ((await import(pathToFileURL(path).href)) as { default: { setup(ctx: unknown): unknown; server(input: unknown): Promise<Record<string, Handler>> } }).default;

/** OpenCode 2's server context, with sessions `root` and `child` (a subagent's). */
async function v2() {
  const added: Array<{ sessionID: string; text: string; resume: boolean }> = [];
  let prompt: Handler | undefined;
  const events: Array<(event: unknown) => void> = [];
  const ctx = {
    app: { version: "2.6.7" },
    session: {
      hook: (name: string, handler: Handler) => {
        if (name === "prompt") prompt = handler;
        return Promise.resolve();
      },
      get: ({ sessionID }: { sessionID: string }) => Promise.resolve({ parentID: sessionID === "child" ? "root" : undefined, location: { directory: root } }),
      synthetic: (message: (typeof added)[number]) => {
        added.push(message);
        return Promise.resolve();
      },
    },
    event: {
      async *subscribe({ signal }: { signal: AbortSignal }) {
        while (!signal.aborted) yield await new Promise((resolve) => events.push(resolve));
      },
    },
  };
  const cleanup = (await (await load(hookPluginPath(root))).setup(ctx)) as () => void;
  return { added, cleanup, emit: (event: unknown) => events.shift()?.(event), prompt: (sessionID: string) => prompt?.({ sessionID } as never) };
}

describe("OpenCode 2", () => {
  it("adds the identity to a session's first prompt, its messages to later ones, and nothing to a subagent's", async () => {
    const oc = await v2();
    await oc.prompt("child");
    expect(calls()).toEqual([]);
    await Promise.all([oc.prompt("root"), oc.prompt("root")]);
    expect(ran()).toEqual(["hook session-start", "hook user-prompt-submit"]);
    expect(calls()[0]).toMatchObject({ args: ["hook", "session-start", "--harness", "opencode"], session: "root", input: { session_id: "root", cwd: root }, claude: false });
    expect(oc.added).toEqual([{ sessionID: "root", text: IDENTITY, description: "JubarteAI", resume: false }]);
    put("inbox", "JubarteAI messages: hi\n");
    await oc.prompt("root");
    expect(oc.added.at(-1)?.text).toBe("JubarteAI messages: hi");
    oc.cleanup();
    await settled(() => expect(ran().at(-1)).toBe("hook session-end"));
  });

  it("says the identity again after a compaction, and ends a deleted session", async () => {
    const oc = await v2();
    await oc.prompt("root");
    oc.emit({ type: "session.compaction.ended", data: { sessionID: "root" } });
    await settled(async () => {
      await oc.prompt("root");
      expect(oc.added).toHaveLength(2);
    });
    oc.emit({ type: "session.deleted", data: { sessionID: "root" } });
    await settled(() => expect(ran().at(-1)).toBe("hook session-end"));
    oc.cleanup();
  });

  it("says once that nobody is signed in", async () => {
    put("signed-out", "");
    const oc = await v2();
    await oc.prompt("root");
    await oc.prompt("root");
    expect(oc.added.map((message) => message.text)).toEqual(["JubarteAI: not signed in here"]);
    oc.cleanup();
    expect(ran()).toEqual(["hook session-start", "hook session-start"]);
  });

  it("the terminal plugin watches an open, idle session, wakes it with the message, and stops when it closes", async () => {
    const handlers = new Map<string, (event: { data: { sessionID: string } }) => void>();
    const woken: Array<{ sessionID: string; text: string }> = [];
    const cleanup = (await (await load(pluginFiles(root)[1]?.path ?? "")).setup({
      ui: { router: { current: () => ({ type: "session", sessionID: "root" }) }, tabs: { enabled: () => true, list: () => [{ sessionID: "child" }] } },
      data: {
        session: { get: (id: string) => ({ parentID: id === "child" ? "root" : undefined, location: { directory: root } }) },
        on: (type: string, handler: (event: { data: { sessionID: string } }) => void) => {
          handlers.set(type, handler);
          return () => handlers.delete(type);
        },
      },
      client: { session: { synthetic: (message: (typeof woken)[number]) => Promise.resolve(woken.push(message)) } },
    })) as () => void;
    const emit = (type: string, sessionID: string) => handlers.get(type)?.({ data: { sessionID } });
    for (const id of ["child", "elsewhere", "root", "root"]) emit("session.execution.succeeded", id);
    await settled(() => expect(calls().map((call) => [...call.args, call.session])).toEqual([["inbox", "--watch", "--session", "root"]]));

    put("inbox", "JubarteAI messages: second\n");
    put("wake", '{"messages":[{"content":"first"}],"result":{}}\n{"pending":1}\n');
    await settled(() => expect(woken).toHaveLength(1));
    expect(woken[0]?.text).toContain("arrived while this session was idle");
    expect(woken[0]?.text).toContain('JubarteAI messages: {"messages":[{"content":"first"}]}\nJubarteAI messages: second');

    // A session with work to do isn't watched: its next prompt brings the messages.
    emit("session.execution.succeeded", "root");
    await settled(() => expect(ran().filter((c) => c === "inbox --watch")).toHaveLength(2));
    emit("session.execution.started", "root");
    cleanup();
    await settled(() => expect(ran().at(-1)).toBe("hook session-end"));
    expect(woken).toHaveLength(1);
    expect(handlers.size).toBe(0);
  });
});

describe("OpenCode 1", () => {
  async function v1() {
    const prompts: Array<{ path: { id: string }; body: { agent?: string; parts: Array<{ text: string }> } }> = [];
    const hooks = await (await load(hookPluginPath(root))).server({
      directory: root,
      client: {
        session: {
          get: ({ path }: { path: { id: string } }) => Promise.resolve({ data: { parentID: path.id === "child" ? "root" : undefined } }),
          promptAsync: (request: (typeof prompts)[number]) => Promise.resolve(prompts.push(request)),
        },
      },
    });
    const say = async (sessionID: string, text = "hello") => {
      const parts = [{ id: "prt_2bcc2b3f2001I34ozAfj6O1F0g", text }];
      await hooks["chat.message"]?.({ sessionID } as never, { message: { id: "msg", agent: "build", model: { modelID: "m" } }, parts } as never);
      return parts.map((part) => part.text);
    };
    return { hooks, prompts, say, idle: (sessionID: string) => hooks["event"]?.({ event: { type: "session.idle", properties: { sessionID } } } as never) };
  }

  it("adds the identity, names the session to its shells, and wakes an idle session with the message", async () => {
    const oc = await v1();
    expect(await oc.say("child")).toEqual(["hello"]);
    expect(await oc.say("root")).toEqual([IDENTITY, "hello"]);
    const shell = { env: {} as Record<string, string> };
    await oc.hooks["shell.env"]?.({ sessionID: "root" } as never, shell as never);
    expect(shell.env).toEqual({ OPENCODE_SESSION_ID: "root" });

    await oc.idle("child");
    await oc.idle("root");
    put("wake", '{"messages":[],"result":{}}\n{"pending":1}\n');
    put("inbox", "JubarteAI messages: hi\n");
    await settled(() => expect(oc.prompts).toHaveLength(1));
    expect(oc.prompts[0]).toMatchObject({ path: { id: "root" }, body: { agent: "build", model: { modelID: "m" } } });
    const text = oc.prompts[0]?.body.parts[0]?.text ?? "";
    expect(text).toContain("JubarteAI messages: hi");
    // Its own wake-up is not another prompt to add to.
    expect(await oc.say("root", text)).toEqual([text]);
    await oc.hooks["dispose"]?.(undefined as never);
    await settled(() => expect(ran()).toEqual(["hook session-start", "inbox --watch", "hook user-prompt-submit", "hook session-end"]));
  });

  it("never watches a run with nobody at the screen", async () => {
    vi.spyOn(process, "argv", "get").mockReturnValue(["opencode", "opencode", "run", "hello"]);
    const oc = await v1();
    await oc.say("root");
    await oc.idle("root");
    await oc.hooks["dispose"]?.(undefined as never);
    await settled(() => expect(ran()).toEqual(["hook session-start", "hook session-end"]));
  });

  it("leaves `setup`, which OpenCode 1.19 also calls, with nothing to do", async () => {
    const plugin = await load(hookPluginPath(root));
    expect(await plugin.setup({ session: {} })).toBeUndefined();
  });
});
