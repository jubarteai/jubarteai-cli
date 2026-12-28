import { describe, expect, it } from "vitest";

import { HARNESS_IDS, sessionFromEnv } from "./harness-env.js";

describe("sessionFromEnv", () => {
  it("reads the Claude Code session variable", () => {
    expect(sessionFromEnv({ CLAUDE_CODE_SESSION_ID: "abc-123" })).toEqual({ harness: "claude-code", sessionId: "abc-123" });
  });

  it("falls back to Codex's unofficial thread variable", () => {
    expect(sessionFromEnv({ CODEX_THREAD_ID: "thread-9" })).toEqual({ harness: "codex", sessionId: "thread-9" });
  });

  it("knows no session when both are set (a nested harness can't be told apart)", () => {
    expect(sessionFromEnv({ CLAUDE_CODE_SESSION_ID: "c", CODEX_THREAD_ID: "x" })).toBeNull();
  });

  it("knows no session for the harnesses whose variable is unverified", () => {
    expect(sessionFromEnv({ GEMINI_SESSION_ID: "g", CURSOR_SESSION_ID: "c", TERM_SESSION_ID: "t" })).toBeNull();
    expect(sessionFromEnv({})).toBeNull();
  });

  it("trims, and ignores blank, oversized or control-character values", () => {
    expect(sessionFromEnv({ CLAUDE_CODE_SESSION_ID: "  s1  " })?.sessionId).toBe("s1");
    expect(sessionFromEnv({ CLAUDE_CODE_SESSION_ID: "   " })).toBeNull();
    expect(sessionFromEnv({ CLAUDE_CODE_SESSION_ID: "x".repeat(257) })).toBeNull();
    expect(sessionFromEnv({ CLAUDE_CODE_SESSION_ID: "a\nb" })).toBeNull();
    // A bad Claude value doesn't hide a good Codex one.
    expect(sessionFromEnv({ CLAUDE_CODE_SESSION_ID: "a\u0000b", CODEX_THREAD_ID: "ok" })?.harness).toBe("codex");
  });

  it("reads Antigravity's conversation, a subagent's as its parent's, and none when another harness is named too", () => {
    expect(sessionFromEnv({ ANTIGRAVITY_CONVERSATION_ID: "conv" })).toEqual({ harness: "antigravity", sessionId: "conv" });
    expect(sessionFromEnv({ ANTIGRAVITY_CONVERSATION_ID: "child", ANTIGRAVITY_ROOT_CONVERSATION_ID: "conv" })?.sessionId).toBe("conv");
    expect(sessionFromEnv({ ANTIGRAVITY_CONVERSATION_ID: "conv", CLAUDE_CODE_SESSION_ID: "c" })).toBeNull();
  });

  it("reads OpenCode's session, and none when another harness is named too", () => {
    expect(sessionFromEnv({ OPENCODE_SESSION_ID: "ses_1" })).toEqual({ harness: "opencode", sessionId: "ses_1" });
    expect(sessionFromEnv({ OPENCODE_SESSION_ID: "ses_1", CLAUDE_CODE_SESSION_ID: "c" })).toBeNull();
  });

  it("lists the nine harnesses of spec §9 and Antigravity", () => {
    expect([...HARNESS_IDS].sort()).toEqual(
      ["antigravity", "claude-code", "codex", "copilot-cli", "cursor", "gemini-cli", "opencode", "vscode", "windsurf", "zed"].sort(),
    );
  });
});
