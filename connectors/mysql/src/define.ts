import { defineConnector } from "@puppi/sdk";

/** The client applies `password`, `url`, or `ca` itself. */
export default defineConnector({
  type: "mysql",
  docs: "https://dev.mysql.com/doc/refman/8.0/en/connecting.html",
  configSchema: {
    host: "string",
    port: "integer",
    database: "string",
    user: "string",
    ssl: "boolean",
  },
  secretFields: ["password", "url", "ca"],
  auth: { scheme: "client" },
  apiVersions: ["unversioned"],
  defaultApiVersion: "unversioned",
});
