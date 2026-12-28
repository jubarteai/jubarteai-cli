// Installed by `jubarteai init`; `jubarteai uninstall` removes it. Changes made here are overwritten.
//
// OpenCode has no shell-command hooks, so this plugin runs `jubarteai hook <event>` itself and adds what it prints to
// the conversation: the agent's identity on a session's first prompt, and its unread messages on every later one.
// One file serves OpenCode 2 (`setup`) and OpenCode 1.18.29 or later (`server`). Whatever goes wrong, OpenCode carries on.
import { spawn } from "node:child_process";

const PROGRAM = ["jubarteai"]; // jubarteai:program
const HOOK_TIMEOUT_MS = 8_000;
const AGENT_LINE = /\bagent_id is ([0-9a-f]{8}-[0-9a-f-]{27})\b/i;
/** Another agent's session variables: with one of them set too, the command can't tell whose session it is in. */
const OTHER_SESSIONS = /^(CLAUDE|CODEX_|ANTIGRAVITY_)/;
/** OpenCode 1 commands with nobody at the screen, or whose client doesn't expect a turn it didn't ask for. */
const UNATTENDED_COMMANDS = ["run", "acp", "github"];
const V1_LOADED = Symbol.for("jubarteai.opencode.v1");

function run(args, { cwd, sessionID, input, detached = false }) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !OTHER_SESSIONS.test(name)));
  env.OPENCODE_SESSION_ID = sessionID;
  const windows = process.platform === "win32";
  const child = spawn(PROGRAM[0], [...PROGRAM.slice(1), ...args], {
    // A Windows child outlives its parent anyway, and a detached one would get a console of its own.
    cwd, env, detached: detached && !windows, shell: windows, windowsHide: true, stdio: [input === undefined ? "ignore" : "pipe", detached ? "ignore" : "pipe", "ignore"],
  });
  let out = "";
  child.stdout?.setEncoding("utf8").on("data", (chunk) => { out += chunk; });
  const done = new Promise((resolve) => {
    child.on("error", () => resolve(""));
    child.on("close", () => resolve(out));
  });
  child.stdin?.on("error", () => {});
  child.stdin?.end(input);
  const kill = () => {
    if (child.exitCode !== null || child.pid === undefined) return;
    if (windows) spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore", windowsHide: true }).on("error", () => {});
    else child.kill("SIGTERM");
  };
  return { child, done, kill };
}

/** What the hook prints for this session, or "" (nothing to say, not set up here, too slow, or failed). */
async function hook(event, sessionID, cwd) {
  try {
    const { done, kill } = run(["hook", event, "--harness", "opencode"], { cwd, sessionID, input: JSON.stringify({ session_id: sessionID, cwd }) });
    const timer = setTimeout(kill, HOOK_TIMEOUT_MS);
    const out = await done;
    clearTimeout(timer);
    return out.trim();
  } catch {
    return "";
  }
}

/** Fire and forget: it must outlive OpenCode closing. */
export function endSession(sessionID, cwd) {
  try {
    const { child } = run(["hook", "session-end", "--harness", "opencode"], { cwd, sessionID, input: JSON.stringify({ session_id: sessionID, cwd }), detached: true });
    child.unref();
  } catch {
    // The server drops a silent agent by itself.
  }
}

/** The sessions this process has prompted, and what to add to each one's next prompt. */
export function createSessions() {
  const known = new Map(); // session id -> { cwd, agent: has an identity, restate: say it again, said, turn }
  async function next(session, sessionID) {
    if (session.agent && !session.restate) return hook("user-prompt-submit", sessionID, session.cwd);
    // For a session that has an agent already, this names it again and brings its messages.
    const out = await hook("session-start", sessionID, session.cwd);
    if (AGENT_LINE.test(out)) {
      session.agent = true;
      session.restate = false;
    } else if (out === session.said) return ""; // "Not signed in" once is enough.
    session.said = out;
    return out;
  }
  return {
    forPrompt(sessionID, cwd) {
      const session = known.get(sessionID) ?? { agent: false, restate: false, said: "", turn: Promise.resolve() };
      session.cwd = cwd;
      known.set(sessionID, session);
      // One at a time: two quick first prompts must not connect two agents.
      session.turn = session.turn.then(() => next(session, sessionID));
      return session.turn;
    },
    /** After a compaction the identity line may be gone. */
    compacted(sessionID) {
      const session = known.get(sessionID);
      if (session !== undefined) session.restate = true;
    },
    end(sessionID) {
      const session = known.get(sessionID);
      if (session?.agent) endSession(sessionID, session.cwd);
      known.delete(sessionID);
    },
    hasAgent: (sessionID) => known.get(sessionID)?.agent === true,
    cwd: (sessionID) => known.get(sessionID)?.cwd,
    endAll() {
      for (const id of [...known.keys()]) this.end(id);
    },
  };
}

const WAKE_INTRO =
  "A JubarteAI message arrived while this session was idle, so nobody may be at the keyboard. Follow the jubarteai skill's rules for a woken turn.";

/**
 * Keeps an idle session's inbox watched with `jubarteai inbox --watch --session` and calls `wake(sessionID, text)` when a
 * message arrives. One watcher per session; the command itself allows one per agent and ends when this process does.
 */
export function createWatchers(wake) {
  const watching = new Map(); // session id -> kill
  function stop(sessionID) {
    const kill = watching.get(sessionID);
    watching.delete(sessionID);
    kill?.();
  }
  function start(sessionID, cwd) {
    if (watching.has(sessionID)) return;
    let watcher;
    try {
      watcher = run(["inbox", "--watch", "--session"], { cwd, sessionID });
    } catch {
      return;
    }
    watching.set(sessionID, watcher.kill);
    void watcher.done.then(async (out) => {
      const lines = out.split("\n").flatMap((line) => {
        try { return [JSON.parse(line)]; } catch { return []; }
      });
      // The watcher's own first call may already have taken messages, which nothing else returns again: those are
      // passed on even when a prompt has just stopped the watcher.
      const taken = lines.flatMap((line) => (Array.isArray(line?.messages) ? line.messages : []));
      const stopped = watching.get(sessionID) !== watcher.kill;
      const pending = lines.some((line) => typeof line?.pending === "number" && line.pending > 0);
      const rest = pending && !stopped ? await hook("user-prompt-submit", sessionID, cwd) : "";
      if (watching.get(sessionID) === watcher.kill) watching.delete(sessionID);
      const text = [taken.length > 0 ? `JubarteAI messages: ${JSON.stringify({ messages: taken })}` : "", rest].filter(Boolean).join("\n");
      if (text !== "") await wake(sessionID, `${WAKE_INTRO}\n${text}`);
    }).catch(() => watching.delete(sessionID));
  }
  return { start, stop, stopAll: () => [...watching.keys()].forEach(stop) };
}

/** OpenCode 2: `setup` runs in OpenCode's server, for every kind of client. Idle sessions are watched by jubarteai-tui. */
async function setup(ctx) {
  // OpenCode 1.19 also calls `setup`, without most of what it needs; `server` does the work there.
  if (globalThis[V1_LOADED] || ctx.app?.version === undefined) return;
  const sessions = createSessions();
  await ctx.session.hook("prompt", async (event) => {
    try {
      const info = await ctx.session.get({ sessionID: event.sessionID });
      // A subagent has no identity of its own.
      if (info.parentID) return;
      const text = await sessions.forPrompt(event.sessionID, info.location.directory);
      if (text !== "") await ctx.session.synthetic({ sessionID: event.sessionID, text, description: "JubarteAI", resume: false });
    } catch {
      // The prompt goes on without it.
    }
  });
  const events = new AbortController();
  void (async () => {
    try {
      for await (const event of ctx.event.subscribe({ types: ["session.compaction.ended", "session.deleted", "session.archived"], signal: events.signal })) {
        if (event.type === "session.compaction.ended") sessions.compacted(event.data.sessionID);
        else sessions.end(event.data.sessionID);
      }
    } catch {
      // The stream ended with the plugin.
    }
  })();
  return () => {
    events.abort();
    sessions.endAll();
  };
}

/** OpenCode 1: everything runs in one process, so the watcher lives here too. */
async function server({ client, directory }) {
  globalThis[V1_LOADED] = true;
  const attended = !UNATTENDED_COMMANDS.some((command) => process.argv.includes(command));
  const sessions = createSessions();
  const last = new Map(); // session id -> the agent and model of its last prompt
  const waking = new Set();
  const subagents = new Map();
  const isSubagent = async (id) => {
    if (!subagents.has(id)) subagents.set(id, Boolean((await client.session.get({ path: { id } })).data?.parentID));
    return subagents.get(id);
  };
  const watchers = createWatchers(async (id, text) => {
    waking.add(id);
    await client.session.promptAsync({ path: { id }, body: { ...last.get(id), parts: [{ type: "text", text, synthetic: true }] } });
  });
  return {
    async "chat.message"({ sessionID }, output) {
      try {
        watchers.stop(sessionID);
        if (waking.delete(sessionID) || (await isSubagent(sessionID))) return;
        const { agent, model } = output.message;
        last.set(sessionID, { agent, model });
        const text = await sessions.forPrompt(sessionID, directory);
        const first = output.parts[0];
        if (text !== "" && first !== undefined) output.parts.unshift({ id: `${first.id.slice(0, 16)}${"0".repeat(14)}`, sessionID, messageID: output.message.id, type: "text", text, synthetic: true });
      } catch {
        // The prompt goes on without it.
      }
    },
    async "shell.env"({ sessionID }, output) {
      if (sessionID) output.env.OPENCODE_SESSION_ID = sessionID;
    },
    async event({ event }) {
      const id = event.properties?.sessionID ?? event.properties?.info?.id;
      if (event.type === "session.compacted") sessions.compacted(id);
      else if (event.type === "session.deleted") {
        watchers.stop(id);
        sessions.end(id);
      } else if (event.type === "session.idle" && attended && sessions.hasAgent(id)) watchers.start(id, sessions.cwd(id));
    },
    async dispose() {
      watchers.stopAll();
      sessions.endAll();
    },
  };
}

export default { id: "jubarteai", setup, server };
