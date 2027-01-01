import { defineConnector } from "@puppi/sdk";

export default defineConnector({
  type: "sqlite",
  docs: "https://github.com/DashJump/puppi/tree/master/connectors/sqlite",
  configSchema: { root: "string", prefix: "string" },
  secretFields: [],
  auth: { scheme: "none" },
  apiVersions: ["unversioned"],
  defaultApiVersion: "unversioned",
});
