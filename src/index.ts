/**
 * Todoist — outl plugin. Two-way sync between outl pages and Todoist projects.
 */

import { definePlugin, type PluginContext } from "@outl/plugin-sdk";
import { handleOp } from "./hook";
import { runSync } from "./sync";

export default definePlugin({
  activate(ctx: PluginContext) {
    ctx.commands.register("todoist-sync", async () => {
      await runSync(ctx);
    });
    ctx.ops.onOp((op) => {
      void handleOp(ctx, op);
    });
  },
});
