import { defineConnector } from "@puppi/sdk";

/** The client passes the service-account JSON to `@google-cloud/bigquery`. */
export default defineConnector({
  type: "bigquery",
  docs: "https://cloud.google.com/bigquery/docs/batch-loading-data",
  configSchema: {
    project_id: "string",
    dataset: "string",
    location: "string",
  },
  secretFields: ["credentials"],
  auth: { scheme: "client" },
  apiVersions: ["unversioned"],
  defaultApiVersion: "unversioned",
});
