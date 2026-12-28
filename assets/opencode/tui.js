// Installed by `jubarteai init`; `jubarteai uninstall` removes it. Changes made here are overwritten.
//
// OpenCode 2's terminal screen. While a session it has run is open and idle, its JubarteAI inbox stays watched, and a
// message wakes it. It lives here, not in OpenCode's background server, so closing the terminal ends the listening.
import { createWatchers, endSession } from "../jubarteai.js";

export default {
  id: "jubarteai-tui",
  setup(ctx) {
    const isOpen = (id) => {
      const route = ctx.ui.router.current();
      if (route.type === "session" && route.sessionID === id) return true;
      return ctx.ui.tabs.enabled() && ctx.ui.tabs.list().some((tab) => tab.sessionID === id);
    };
    const watchers = createWatchers(async (sessionID, text) => {
      await ctx.client.session.synthetic({ sessionID, text, description: "JubarteAI: a message woke this session" });
    });
    const ran = new Map(); // session id -> its folder
    const idle = ({ data: { sessionID } }) => {
      try {
        const info = ctx.data.session.get(sessionID);
        if (info !== undefined && !info.parentID && isOpen(sessionID)) {
          ran.set(sessionID, info.location.directory);
          watchers.start(sessionID, info.location.directory);
        }
      } catch {
        // Not watched: the next prompt brings the messages.
      }
    };
    const stop = ({ data: { sessionID } }) => watchers.stop(sessionID);
    const off = [
      ctx.data.on("session.execution.started", stop),
      ctx.data.on("session.deleted", stop),
      ctx.data.on("session.archived", stop),
      ctx.data.on("session.execution.succeeded", idle),
      ctx.data.on("session.execution.failed", idle),
      ctx.data.on("session.execution.interrupted", idle),
    ];
    return () => {
      for (const remove of off) remove();
      watchers.stopAll();
      // OpenCode's server goes on without the terminal; its next prompt brings the agent back.
      for (const [sessionID, cwd] of ran) endSession(sessionID, cwd);
    };
  },
};
