import type { Row, WriteResult } from "@puppi/sdk";

import type { RowDigest } from "./contract.js";
import { isPageKey } from "./pages.js";

/** True when `write` received batches as an async iterable rather than a row array. */
export function isAsyncBatches(rows: Row[] | AsyncIterable<Row[]>): rows is AsyncIterable<Row[]> {
  return !Array.isArray(rows);
}

/** Page keys from a leftover page-index `keys` value, dropping anything that is not a page key. */
export function indexedPageKeys(raw: unknown): string[] {
  return typeof raw === "string" && raw !== "" ? raw.split(",").filter(isPageKey) : [];
}

/** A digit string as a number while it is a safe integer, otherwise the original string. */
export function safeInteger(value: string): number | string {
  const parsed = Number(value);

  return Number.isSafeInteger(parsed) ? parsed : value;
}

/** Builds the `WriteResult` a storage adapter returns after a successful write. */
export function writeResult(
  storageRef: string,
  digest: RowDigest,
  bytes: number | null,
): WriteResult {
  return {
    storage_ref: storageRef,
    observed_schema: digest.schema(),
    stats: {
      row_count: digest.count,
      bytes,
      content_hash: digest.hash(),
    },
  };
}
