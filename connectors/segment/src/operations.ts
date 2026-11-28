/** Generated from openapi.json. Do not edit. */

import type { BodyOf, Operation } from "@puppi/sdk";

import type { operations as spec } from "./openapi.js";

export type Api = {
  responses: {
    listSources: BodyOf<spec["listSources"]>;
    listDestinations: BodyOf<spec["listDestinations"]>;
    listWarehouses: BodyOf<spec["listWarehouses"]>;
    listTrackingPlans: BodyOf<spec["listTrackingPlans"]>;
  };
};

export const operations: Record<keyof Api["responses"], Operation> = {
  listSources: {
    method: "get",
    path: "/sources",
    query: ["pagination"],
  },
  listDestinations: {
    method: "get",
    path: "/destinations",
    query: ["pagination"],
  },
  listWarehouses: {
    method: "get",
    path: "/warehouses",
    query: ["pagination"],
  },
  listTrackingPlans: {
    method: "get",
    path: "/tracking-plans",
    query: ["type", "pagination"],
  },
};
