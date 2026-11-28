import { defineConnector } from "@puppi/sdk";

/** The client applies `private_key` or `password` itself. */
export default defineConnector({
  type: "snowflake",
  docs: "https://docs.snowflake.com/en/developer-guide/node-js/nodejs-driver",
  configSchema: {
    account: "string",
    warehouse: "string",
    database: "string",
    schema: "string",
    role: "string",
    user: "string",
  },
  secretFields: ["private_key", "password"],
  auth: { scheme: "client" },
  apiVersions: ["unversioned"],
  defaultApiVersion: "unversioned",
});
