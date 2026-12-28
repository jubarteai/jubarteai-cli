// Which harness session this process runs in, from the environment (spec §9 column "Session variable").
// Only variables the spec marks verified or named as a fallback are read; every other harness is
// unverified (U) and so has no session id here (the hook's stdin `session_id` covers those).

export type HarnessId =
  | "claude-code"
  | "codex"
  | "cursor"
  | "vscode"
  | "windsurf"
  | "zed"
  | "gemini-cli"
  | "opencode"
  | "copilot-cli"
  | "antigravity";

export const HARNESS_IDS: readonly HarnessId[] = [
  "claude-code",
  "codex",
  "cursor",
  "vscode",
  "windsurf",
  "zed",
  "gemini-cli",
  "opencode",
  "copilot-cli",
  "antigravity",
];

const MAX_SESSION_ID_CHARS = 256;

/** A session id fit to be hashed into a cache key: non-empty, bounded, printable. */
function cleanSessionId(value: string | undefined): string | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  if (trimmed === "" || trimmed.length > MAX_SESSION_ID_CHARS) return null;
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(trimmed)) return null;
  return trimmed;
}

/**
 * The harness session this process was started in, or null when none is known.
 * `CLAUDE_CODE_SESSION_ID` is verified (spec §9, P3). `CODEX_THREAD_ID` is an unofficial
 * fallback for Codex. Antigravity names the conversation in its agents' shells; a subagent's shell has
 * its own id beside its parent's, and the parent's is the session. OpenCode 2 names the session in its agents'
 * shells (`OPENCODE_SESSION_ID`); in OpenCode 1 our plugin does. When more than one harness is named the
 * process is nested (one launched inside the other, so the sessions can't be told apart from here): no
 * session, hence no cache. The hook's
 * identity line and `--agent` cover that case, and a wrong guess would put one session's agent in
 * the other's cache.
 */
export function sessionFromEnv(env: NodeJS.ProcessEnv = process.env): { harness: HarnessId; sessionId: string } | null {
  const claude = cleanSessionId(env["CLAUDE_CODE_SESSION_ID"]);
  const codex = cleanSessionId(env["CODEX_THREAD_ID"]);
  const antigravity = cleanSessionId(env["ANTIGRAVITY_ROOT_CONVERSATION_ID"]) ?? cleanSessionId(env["ANTIGRAVITY_CONVERSATION_ID"]);
  const opencode = cleanSessionId(env["OPENCODE_SESSION_ID"]);
  const found: Array<{ harness: HarnessId; sessionId: string }> = [];
  if (claude !== null) found.push({ harness: "claude-code", sessionId: claude });
  if (codex !== null) found.push({ harness: "codex", sessionId: codex });
  if (antigravity !== null) found.push({ harness: "antigravity", sessionId: antigravity });
  if (opencode !== null) found.push({ harness: "opencode", sessionId: opencode });
  return found.length === 1 ? (found[0] ?? null) : null;
}
