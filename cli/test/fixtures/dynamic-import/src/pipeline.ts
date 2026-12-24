import { source } from "@puppi/sdk";

const lazy = await import("./lazy.js");

export const rows = source({
  key: "raw/rows",
  run: async (ctx) => {
    await ctx.emit([{ id: lazy.id }]);
  },
});
