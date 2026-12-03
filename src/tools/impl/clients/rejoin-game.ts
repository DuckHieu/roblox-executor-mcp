import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { registerClientTool } from "../../client-routing.js";
import { describeResponse, sendAndWait } from "../../factory.js";

export default function register(server: McpServer): void {
  registerClientTool(
    server,
    "rejoin-game",
    {
      title: "Rejoin Roblox game or configure auto-rejoin",
      description:
        "Manually rejoin the current Roblox game (fresh server by default) or enable/disable/inspect automatic rejoin on kick or disconnect.",
      inputSchema: z.object({
        action: z
          .enum(["rejoin", "enable", "disable", "status"])
          .optional()
          .default("rejoin")
          .describe(
            "Action to perform: 'rejoin' immediately, 'enable' or 'disable' auto-rejoin on kick, or 'status' to inspect current state."
          ),
        sameServer: z
          .boolean()
          .optional()
          .default(false)
          .describe(
            "When action='rejoin', attempt to rejoin the same JobId instead of a fresh server (default: false)."
          ),
        delaySeconds: z
          .number()
          .min(0)
          .max(30)
          .optional()
          .describe(
            "Optional delay in seconds before teleporting when action='rejoin' (default: 0.5s)."
          ),
      }),
    },
    async ({ action, sameServer, delaySeconds }) =>
      sendAndWait({
        type: "rejoin-game",
        data: { action, sameServer, delaySeconds },
        failureField: "error",
        failureMessage: (response) =>
          "Failed to execute rejoin-game: " + describeResponse(response),
        successMessage: (response) =>
          (response.output as string | undefined) ||
          `Executed rejoin-game (${action}).`,
      })
  );
}
