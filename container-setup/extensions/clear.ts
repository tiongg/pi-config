import { rm } from "node:fs/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * /clear — delete the current session file and start a fresh session.
 *
 * Usage:
 *   /clear        (asks for confirmation; refused in headless mode)
 *   /clear force  (skips confirmation)
 */
export default function clearExtension(pi: ExtensionAPI) {
  pi.registerCommand("clear", {
    description: "Delete the current session file and start fresh",
    getArgumentCompletions: (prefix) => {
      const options = ["force"];
      const filtered = options.filter((o) => o.startsWith(prefix));
      return filtered.length > 0
        ? filtered.map((o) => ({ value: o, label: o }))
        : null;
    },
    handler: async (args, ctx) => {
      const force = args.trim().toLowerCase() === "force";

      // Capture plain data before switching sessions — the old context is
      // invalidated after newSession().
      const sessionFile = ctx.sessionManager.getSessionFile();

      if (!sessionFile) {
        ctx.ui.notify("Current session is not persisted; nothing to delete.", "info");
        await ctx.newSession();
        return;
      }

      // Confirm before deleting - this is irreversible.
      if (!force) {
        // Without a UI there is no way to confirm; require an explicit force.
        if (!ctx.hasUI) {
          ctx.ui.notify(
            "Headless mode: /clear needs 'force' to delete a session.",
            "error",
          );
          return;
        }
        const ok = await ctx.ui.confirm(
          "Delete the current session permanently?",
          sessionFile,
        );
        if (!ok) {
          ctx.ui.notify("Cancelled - session kept.", "info");
          return;
        }
      }

      // Switch to a fresh session first so the old file is flushed and no
      // longer held open, then remove it. The old ctx is invalid after
      // newSession(), so post-switch work runs in withSession with the
      // fresh ctx it provides.
      const result = await ctx.newSession({
        withSession: async (freshCtx) => {
          try {
            await rm(sessionFile, { force: true });
            freshCtx.ui.notify(`Session deleted: ${sessionFile}`, "info");
          } catch (error) {
            freshCtx.ui.notify(
              `Fresh session started, but deleting the old file failed: ${
                error instanceof Error ? error.message : String(error)
              }`,
              "error",
            );
          }
        },
      });
      if (result.cancelled) {
        ctx.ui.notify("Cancelled — session kept.", "info");
      }
    },
  });
}
