import { defineConnector } from "@puppi/sdk";

/** The client applies `url` and `ca` itself. */
export default defineConnector({
  type: "mongodb",
  docs: "https://www.mongodb.com/docs/drivers/node/current/connect/",
  configSchema: {
    database: "string",
  },
  secretFields: ["url", "ca"],
  auth: { scheme: "client" },
  apiVersions: ["unversioned"],
  defaultApiVersion: "unversioned",
});
