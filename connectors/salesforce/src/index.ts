/**
 * `@puppi/adapter-salesforce`: a source connector over the Salesforce REST
 * API. Auth is the OAuth client credentials flow. The API version is a prefix of the
 * base URL (`/services/data/<version>`), from `api_version` or the default
 * in `define.ts`. The instance host comes from `base_url`. `accounts()`
 * walks a SOQL query.
 */

import {
  read,
  type CredentialCheck,
  type ClientOptions,
  OpenApiClient,
  openApiClientOptions,
  type PageArgs,
  TerminalError,
  type TokenRequest,
  trimSlash,
} from "@puppi/sdk";

import connector from "./define.js";
import type { SchemaAccount as Account } from "./openapi.js";
import { type Api, operations } from "./operations.js";

export type { Account };

export default connector;

export class Client extends OpenApiClient<Api> {
  constructor(
    config: Record<string, unknown>,
    secrets: Record<string, string> = {},
    options: ClientOptions = {},
  ) {
    const [defaults, openApi] = openApiClientOptions(connector, config, secrets, operations, {
      baseUrl: (version) => baseUrl(config, version),
      token: clientCredentials(config, secrets),
    });

    super({ ...config, base_url: defaults.baseUrl }, options, defaults, openApi);
  }

  /** `GET /services/data/<version>/query?q=SELECT+Id+FROM+Account+LIMIT+1` proves the client credentials. */
  override check(): Promise<CredentialCheck> {
    return this.prove(
      "/query?q=SELECT+Id+FROM+Account+LIMIT+1",
      connector.secretFields.join(" and "),
    );
  }

  /**
   * Every page of a SOQL query. `cursor` is `nextRecordsUrl` from the
   * previous page. The last page yields a null cursor.
   */
  @read
  accounts(args: { q: string; cursor?: PageArgs["cursor"] }) {
    return this.pages<Account>(
      "query",
      { rows: "records", next: "nextRecordsUrl" },
      { cursor: args.cursor, query: { q: args.q } },
    );
  }
}

/** Salesforce refuses this grant on login.salesforce.com, so the exchange goes to the instance host. */
function clientCredentials(
  config: Record<string, unknown>,
  secrets: Record<string, string>,
): TokenRequest {
  return {
    url: `${trimSlash(String(config["base_url"]))}/services/oauth2/token`,
    form: () => {
      const { client_id, client_secret } = secrets;

      if (!client_id || !client_secret) {
        throw new TerminalError("salesforce requires client_id and client_secret");
      }

      return { grant_type: "client_credentials", client_id, client_secret };
    },
  };
}

/** Instance host plus `/services/data/<version>`. `base_url` is the host. */
function baseUrl(config: Record<string, unknown>, version: string): string {
  const host = config["base_url"];

  if (typeof host !== "string" || host === "") throw new Error("salesforce requires base_url");

  return `${trimSlash(host)}/services/data/${version}`;
}
