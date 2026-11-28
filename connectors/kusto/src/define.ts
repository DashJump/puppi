import { defineConnector } from "@puppi/sdk";

/** The client sends `client_secret` to Microsoft Entra. */
export default defineConnector({
  type: "kusto",
  docs: "https://learn.microsoft.com/en-us/azure/data-explorer/ingest-data-streaming",
  configSchema: {
    cluster_url: "string",
    database: "string",
    tenant_id: "string",
    client_id: "string",
  },
  secretFields: ["client_secret"],
  auth: { scheme: "client" },
  apiVersions: ["unversioned"],
  defaultApiVersion: "unversioned",
});
