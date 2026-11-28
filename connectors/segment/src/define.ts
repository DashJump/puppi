import { defineConnector } from "@puppi/sdk";

export default defineConnector({
  type: "segment",
  docs: "https://docs.segmentapis.com/#tag/Sources/operation/listSources",
  configSchema: { region: "string", base_url: "string", api_version: "string" },
  secretFields: ["token"],
  auth: { scheme: "bearer", secret: "token" },
  apiVersions: ["74.1.0"],
  defaultApiVersion: "74.1.0",
  defaultBaseUrl: "https://api.segmentapis.com",
});
