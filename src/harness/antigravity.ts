// Google Antigravity adapter: the desktop app, the IDE and the CLI (`agy`), which share one global folder, ~/.gemini/config.
// Every cell was checked on the real CLI (1.6.4, Linux, 2026-12-28), and the file formats are Google's documented ones:
//   - hooks: ~/.gemini/config/hooks.json. Each top-level key names a set of hooks (ours is "jubarteai"), and the events sit
//     under it, not under a `hooks` key. `SessionStart` runs once per conversation, never on a resume. There is no hook per
//     prompt: `PreInvocation` runs before every model call and counts them from 0 again on each turn, so the hook does its
//     work only on call 0 (hooks/input.ts). There is no session-end event; a closed session's agent goes idle.
//   - permission: ~/.gemini/antigravity-cli/settings.json, permissions.allow, read by the CLI only. `command(jubarteai inbox)`
//     matches by whole words and is checked against every part of a chained command, so naming the agent commands one by one
//     never approves a person command. On Windows a rule must match the full line, which was not checked, and the app and the
//     IDE keep their rules in their own settings, so there it is printed.
//   - MCP cleanup: ~/.gemini/config/mcp_config.json and .agents/mcp_config.json (`mcpServers.jubarteai`), what the dashboard's
//     panel tells people to add.
// Every write goes through editJsonFile (I6).
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { HOOK_REGISTERED_TIMEOUT_S } from "../constants.js";
import type { PlanStep } from "../safe-edit/plan.js";
import { AGENT_RULE_WORDS, PERSON_COMMAND_LIST } from "./agent-commands.js";
import { cleanupScopeOf, flatHookState, hookCommand, hookProgram, hooksStateOf, isObject, jsonEditStep, manual, mergeFlatHook, readable } from "./cursor.js";
import type { EditOutcome, HookEvent, Obj } from "./cursor.js";
import { findMcpEntries, mcpCleanupFor, shownPath } from "./mcp-cleanup.js";
import { jsonRemovalStep, removeFlatHooks, removeFromStringList } from "./uninstall.js";
import type { AdapterState, CleanupScope, DetectEnv, HarnessAdapter, InitCtx, ManualInstructions } from "./types.js";

const HARNESS = "antigravity" as const;
const LABEL = "Antigravity";
/** The key our hooks sit under in hooks.json. */
export const ANTIGRAVITY_HOOKS_KEY = "jubarteai";
/** One allow entry per agent command (and `--help`/`--version`); a person command is never listed. */
export const COMMAND_ENTRIES: readonly string[] = AGENT_RULE_WORDS.map((word) => `command(jubarteai ${word})`);
/** What a person might have added: it pre-approves every jubarteai command, the person commands included. */
const BROAD_ENTRY = "command(jubarteai)";
/** The entries the printed lines give as examples. */
const EXAMPLE_ENTRIES = ["command(jubarteai search-knowledge)", "command(jubarteai inbox)"] as const;
const PERMISSION_LABEL = "Antigravity: allow the jubarteai agent commands";
const HOOKS_LABEL = "Antigravity: session hooks";

const EVENTS: ReadonlyArray<{ key: string; event: HookEvent }> = [
  { key: "SessionStart", event: "session-start" },
  { key: "PreInvocation", event: "user-prompt-submit" },
];

const geminiDir = (home: string): string => join(home, ".gemini");
const hooksPath = (home: string): string => join(geminiDir(home), "config", "hooks.json");
const cliDir = (home: string): string => join(geminiDir(home), "antigravity-cli");
const cliSettingsPath = (home: string): string => join(cliDir(home), "settings.json");

/** The product folders Antigravity keeps under ~/.gemini: `antigravity` (the app), `antigravity-cli`, `antigravity-ide`. */
const isAntigravityFolder = (name: string): boolean => name.startsWith("antigravity");

function geminiEntries(home: string): string[] {
  try {
    return readdirSync(geminiDir(home));
  } catch {
    return [];
  }
}

/**
 * Whether ~/.gemini is there because of Antigravity alone. Gemini CLI uses the same folder, so its own detection asks this
 * first: besides Antigravity's folders, only what both products read (`config`, `skills`, the rules files) may be in it.
 */
export function onlyAntigravityUsesGeminiDir(home: string): boolean {
  const entries = geminiEntries(home).filter((name) => name !== ".DS_Store");
  const shared = ["config", "skills", "GEMINI.md", "AGENTS.md"];
  return entries.some(isAntigravityFolder) && entries.every((name) => isAntigravityFolder(name) || shared.includes(name));
}

function cliPresent(env: DetectEnv): boolean {
  return env.which("agy") !== null || existsSync(cliDir(env.home));
}

/** Seconds, like every timeout in hooks.json. */
function wantedHook(program: string, event: HookEvent): Obj {
  return { type: "command", command: hookCommand(program, event, HARNESS), timeout: HOOK_REGISTERED_TIMEOUT_S };
}

function addHooks(doc: Obj, program: string): EditOutcome {
  const existing = doc[ANTIGRAVITY_HOOKS_KEY];
  if (existing !== undefined && !isObject(existing)) return { blocked: `${ANTIGRAVITY_HOOKS_KEY} in hooks.json is not an object; add the entries by hand` };
  const set: Obj = existing ?? {};
  for (const { key } of EVENTS) {
    if (set[key] !== undefined && !Array.isArray(set[key])) return { blocked: `${ANTIGRAVITY_HOOKS_KEY}.${key} in hooks.json is not a list; add the entry by hand` };
  }
  let changed = false;
  for (const { key, event } of EVENTS) {
    const entries: unknown[] = Array.isArray(set[key]) ? set[key] : [];
    if (!mergeFlatHook(entries, wantedHook(program, event), event, HARNESS)) continue;
    set[key] = entries;
    changed = true;
  }
  if (!changed) return "same";
  doc[ANTIGRAVITY_HOOKS_KEY] = set;
  return "changed";
}

function hooksJson(program: string): string[] {
  const set = Object.fromEntries(EVENTS.map(({ key, event }) => [key, [wantedHook(program, event)]]));
  return JSON.stringify({ [ANTIGRAVITY_HOOKS_KEY]: set }, null, 2).split("\n");
}

/** Removes our entries under whatever name they sit, and a set they leave empty. */
function removeHooks(doc: Obj): boolean {
  let changed = false;
  for (const [name, set] of Object.entries(doc)) {
    if (!isObject(set)) continue;
    const wrapper: Obj = { hooks: set };
    if (!removeFlatHooks(wrapper, EVENTS.map((e) => ({ key: e.key, arg: e.event })), HARNESS)) continue;
    changed = true;
    if (Object.keys(set).every((key) => key === "enabled")) delete doc[name];
  }
  return changed;
}

function allowList(doc: Obj): unknown[] | "absent" | "bad" {
  const permissions = doc["permissions"];
  if (permissions === undefined) return "absent";
  if (!isObject(permissions)) return "bad";
  const allow = permissions["allow"];
  if (allow === undefined) return "absent";
  return Array.isArray(allow) ? allow : "bad";
}

function addPermission(doc: Obj): EditOutcome {
  const list = allowList(doc);
  if (list === "bad") return { blocked: "permissions.allow in settings.json is not a list; add the entries by hand" };
  const allow = list === "absent" ? [] : list;
  const missing = COMMAND_ENTRIES.filter((entry) => !allow.includes(entry));
  if (missing.length === 0) return "same";
  const permissions = isObject(doc["permissions"]) ? doc["permissions"] : {};
  permissions["allow"] = [...allow, ...missing];
  doc["permissions"] = permissions;
  return "changed";
}

/** Printed where the CLI writes no rule: the app and the IDE (their rules live in their settings) and Windows. */
function permissionInstructions(reason: string): ManualInstructions {
  return manual(
    HARNESS,
    "Antigravity: approve jubarteai commands as Antigravity asks",
    [
      "Approve jubarteai commands when Antigravity asks.",
      `To skip some prompts, add agent commands one by one to the Allow list in Settings > Permissions (for example ${EXAMPLE_ENTRIES.join(", ")}). Never add ${BROAD_ENTRY}: it would also pre-approve ${PERSON_COMMAND_LIST}.`,
    ],
    reason,
    EXAMPLE_ENTRIES.map((entry) => ({ effect: "allow", entry })),
  );
}

export const antigravityAdapter: HarnessAdapter = {
  id: HARNESS,
  label: LABEL,
  skillAgent: "antigravity",
  // Set in the agent's shell commands, with the id the hooks get as `conversationId`.
  sessionVar: "ANTIGRAVITY_CONVERSATION_ID",
  promptInjection: true,

  /** Removes our hooks from hooks.json and our allow entries from the CLI's settings.json. */
  async uninstall(ctx: InitCtx): Promise<Array<PlanStep | ManualInstructions>> {
    const hooksFile = hooksPath(ctx.home);
    const shownHooks = shownPath(hooksFile, ctx.home);
    const settingsFile = cliSettingsPath(ctx.home);
    const shownSettings = shownPath(settingsFile, ctx.home);
    const permission = jsonRemovalStep({
      harness: HARNESS,
      id: `${HARNESS}:uninstall-permission`,
      label: `Remove the jubarteai command entries from ${shownSettings}`,
      file: settingsFile,
      home: ctx.home,
      preview: [`${shownSettings}:`, ...COMMAND_ENTRIES.map((e) => `  permissions.allow -= "${e}"`)].join("\n"),
      byHand: COMMAND_ENTRIES.map((e) => `"${e}" (permissions.allow)`),
      edit: (doc) => removeFromStringList(doc, ["permissions", "allow"], COMMAND_ENTRIES),
    });
    const hooks = jsonRemovalStep({
      harness: HARNESS,
      id: `${HARNESS}:uninstall-hooks`,
      label: `Remove the JubarteAI session hooks from ${shownHooks}`,
      file: hooksFile,
      home: ctx.home,
      preview: [`${shownHooks}:`, ...EVENTS.map((e) => `  ${ANTIGRAVITY_HOOKS_KEY}.${e.key}: the entry running "hook ${e.event} --harness ${HARNESS}"`)].join("\n"),
      byHand: EVENTS.map((e) => `the ${ANTIGRAVITY_HOOKS_KEY}.${e.key} entry that runs "hook ${e.event} --harness ${HARNESS}"`),
      edit: removeHooks,
    });
    return [permission, hooks].filter((item): item is PlanStep | ManualInstructions => item !== null);
  },

  async detect(env: DetectEnv): Promise<boolean> {
    return env.which("agy") !== null || geminiEntries(env.home).some(isAntigravityFolder);
  },

  async permission(ctx: InitCtx): Promise<PlanStep | ManualInstructions | null> {
    if (ctx.platform === "win32") return permissionInstructions("on Windows an Antigravity rule must match the whole command line, which is not verified (D25)");
    if (!cliPresent(ctx)) return permissionInstructions("the Antigravity app and IDE keep their permission rules in their own settings, not in a file the CLI can write");
    const file = cliSettingsPath(ctx.home);
    if (readable(file).status === "unwritable") {
      return manual(
        HARNESS,
        PERMISSION_LABEL,
        [`Open ${file} and add:`, ...JSON.stringify({ permissions: { allow: COMMAND_ENTRIES } }, null, 2).split("\n"), "(merge it into the existing permissions.allow list)", `(${PERSON_COMMAND_LIST} are left out: they ask first)`],
        "settings.json has comments or is not plain JSON, so it is not rewritten",
        COMMAND_ENTRIES.map((entry) => ({ effect: "allow", entry })),
      );
    }
    return jsonEditStep({
      harness: HARNESS,
      id: `${HARNESS}:permission`,
      label: PERMISSION_LABEL,
      file,
      preview: [`  permissions.allow += ${COMMAND_ENTRIES.map((e) => `"${e}"`).join(", ")}`, `  (${PERSON_COMMAND_LIST} are left out: they ask first)`].join("\n"),
      createIfMissing: true,
      edit: addPermission,
    });
  },

  async hooks(ctx: InitCtx): Promise<PlanStep[] | ManualInstructions | null> {
    const file = hooksPath(ctx.home);
    const program = hookProgram(ctx);
    if (readable(file).status === "unwritable") {
      return manual(HARNESS, HOOKS_LABEL, [`Open ${file} and add:`, ...hooksJson(program), "(beside the names already there)"], "hooks.json has comments or is not plain JSON, so it is not rewritten");
    }
    return [
      jsonEditStep({
        harness: HARNESS,
        id: `${HARNESS}:hooks`,
        label: HOOKS_LABEL,
        file,
        preview: EVENTS.map((e) => `  ${ANTIGRAVITY_HOOKS_KEY}.${e.key}: ${hookCommand(program, e.event, HARNESS)}`).join("\n"),
        createIfMissing: true,
        edit: (doc) => addHooks(doc, program),
      }),
    ];
  },

  async inspect(ctx: InitCtx): Promise<AdapterState> {
    const notes: string[] = [];
    let permission: AdapterState["permission"] = "manual";
    if (ctx.platform !== "win32" && cliPresent(ctx)) {
      const settings = readable(cliSettingsPath(ctx.home));
      if (settings.status === "unwritable") notes.push("settings.json has comments or is not plain JSON; check it by hand");
      else {
        const list = settings.status === "ok" ? allowList(settings.doc) : "absent";
        permission = Array.isArray(list) && COMMAND_ENTRIES.every((entry) => list.includes(entry)) ? "configured" : "missing";
        if (Array.isArray(list) && list.includes(BROAD_ENTRY)) notes.push(`permissions.allow holds "${BROAD_ENTRY}", which also pre-approves ${PERSON_COMMAND_LIST}; remove it`);
      }
    } else notes.push(`approve jubarteai commands as Antigravity asks, and never allow ${BROAD_ENTRY} (it would also pre-approve ${PERSON_COMMAND_LIST})`);

    const hooksFile = readable(hooksPath(ctx.home));
    let hooks: AdapterState["hooks"];
    if (hooksFile.status === "unwritable") hooks = "manual";
    else {
      const set = hooksFile.status === "ok" ? hooksFile.doc[ANTIGRAVITY_HOOKS_KEY] : undefined;
      const program = hookProgram(ctx);
      hooks = hooksStateOf(EVENTS.map(({ key, event }) => flatHookState(isObject(set) ? set[key] : undefined, wantedHook(program, event), event, HARNESS)));
      if (isObject(set) && set["enabled"] === false) notes.push(`${ANTIGRAVITY_HOOKS_KEY}.enabled is false in hooks.json, so Antigravity skips these hooks`);
    }
    return { permission, hooks, mcpEntries: await findMcpEntries(HARNESS, cleanupScopeOf(ctx)), notes };
  },

  async mcpCleanup(scope: CleanupScope): Promise<Array<PlanStep | ManualInstructions>> {
    return mcpCleanupFor(HARNESS, scope);
  },
};
