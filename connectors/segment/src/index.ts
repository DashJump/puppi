/** Source connector for the Segment Public API. */

import {
  read,
  type CredentialCheck,
  type ClientOptions,
  OpenApiClient,
  openApiClientOptions,
  type PageArgs,
  type PageRule,
  trimSlash,
} from "@puppi/sdk";

import connector from "./define.js";
import type {
  SchemaDestinationV1 as Destination,
  SchemaSourceV1 as Source,
  SchemaTrackingPlanV1 as TrackingPlan,
  SchemaWarehouseV1 as Warehouse,
} from "./openapi.js";
import { type Api, operations } from "./operations.js";

export type { Destination, Source, TrackingPlan, Warehouse };

/** `type` query on `GET /tracking-plans`. Omit it and Segment lists every type. */
export type TrackingPlanType = TrackingPlan["type"];

export default connector;

const auth = connector.auth;

const US = "https://api.segmentapis.com";
const EU = "https://eu1.api.segmentapis.com";

/**
 * Segment's count when pagination is omitted. `count` is required on
 * `PaginationInput`, so a later page still sends it with `pagination.cursor`.
 */
const COUNT = 200;

const LISTS = {
  listSources: "sources",
  listDestinations: "destinations",
  listWarehouses: "warehouses",
  listTrackingPlans: "trackingPlans",
} as const;

export class Client extends OpenApiClient<Api> {
  constructor(
    config: Record<string, unknown>,
    secrets: Record<string, string> = {},
    options: ClientOptions = {},
  ) {
    const [defaults, openApi] = openApiClientOptions(connector, config, secrets, operations, {
      baseUrl: () => baseUrl(config),
      extract,
    });

    super({ ...config, base_url: defaults.baseUrl }, options, defaults, openApi);
  }

  /** `GET /sources?pagination.count=1` proves `token`. */
  override check(): Promise<CredentialCheck> {
    return this.prove("/sources?pagination.count=1", auth.secret);
  }

  /** Every page of sources. */
  @read
  sources(args: { limit?: number; cursor?: PageArgs["cursor"] } = {}) {
    return this.pages<Source>("listSources", pageRule("sources"), pageArgs(args));
  }

  /** Every page of destinations. */
  @read
  destinations(args: { limit?: number; cursor?: PageArgs["cursor"] } = {}) {
    return this.pages<Destination>("listDestinations", pageRule("destinations"), pageArgs(args));
  }

  /** Every page of warehouses. */
  @read
  warehouses(args: { limit?: number; cursor?: PageArgs["cursor"] } = {}) {
    return this.pages<Warehouse>("listWarehouses", pageRule("warehouses"), pageArgs(args));
  }

  /** Every page of tracking plans. `type` limits the list to one plan type. */
  @read
  trackingPlans(
    args: { type?: TrackingPlanType; limit?: number; cursor?: PageArgs["cursor"] } = {},
  ) {
    return this.pages<TrackingPlan>(
      "listTrackingPlans",
      pageRule("trackingPlans"),
      pageArgs(args, { type: args.type }),
    );
  }
}

/**
 * Segment documents the query as `pagination.count` and `pagination.cursor`.
 * The operation declares one `pagination` parameter.
 */
function pageRule(rows: string): PageRule {
  return { rows, next: "data.pagination.next", param: "pagination.cursor" };
}

function pageArgs(
  args: { limit?: number; cursor?: PageArgs["cursor"] },
  query: Record<string, string | number | undefined> = {},
): PageArgs {
  return { cursor: args.cursor, query: { ...query, "pagination.count": args.limit ?? COUNT } };
}

/** Lists are `{ data: { sources, pagination } }`. `rows` only reads a top-level array. */
function extract(
  operationId: string,
  body: unknown,
): { data: unknown[]; next: string | null } | undefined {
  if (!Object.hasOwn(LISTS, operationId)) return undefined;

  const key = LISTS[operationId as keyof typeof LISTS];
  const record = (body as { data?: unknown } | null)?.data;
  const data =
    record !== null && typeof record === "object" ? (record as Record<string, unknown>) : {};
  const rows = data[key];

  if (!Array.isArray(rows)) throw new Error(`rows "${key}" is not an array`);

  const pagination = data["pagination"];
  const next =
    pagination !== null && typeof pagination === "object"
      ? (pagination as { next?: unknown }).next
      : undefined;

  return { data: rows, next: typeof next === "string" && next !== "" ? next : null };
}

function baseUrl(config: Record<string, unknown>): string {
  const override = config["base_url"];

  if (typeof override === "string" && override !== "") return trimSlash(override);

  const region = config["region"];

  if (region === undefined || region === "us") return US;

  if (region === "eu") return EU;

  throw new Error("segment region must be us or eu");
}
