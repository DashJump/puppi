import { defineConnector } from "@puppi/sdk";

export default defineConnector({
  type: "podcast-index",
  docs: "https://podcastindex-org.github.io/docs-api/",
  configSchema: { base_url: "string" },
  secretFields: ["api_key", "api_secret"],
  auth: { scheme: "client" },
  apiVersions: ["unversioned"],
  defaultApiVersion: "unversioned",
  defaultBaseUrl: "https://api.podcastindex.org/api/1.0",
});
