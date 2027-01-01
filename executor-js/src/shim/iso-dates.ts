/**
 * Resumes append pages that were stored when dates reached rows as `Date`.
 * Such a page holds `toISOString()` text at millisecond precision, or a `Date`
 * in MongoDB, and a checkpoint outlives the deployment that wrote it.
 */

import type { Column, Row } from "@puppi/sdk";

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const TEXT = /^(\d{4})-(\d{2})-(\d{2})(?: (\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?)?(?:\+00)?$/;
const DATES = new Set(["timestamptz", "timestamp", "date"]);

/** Rewrites ISO dates in the typed columns of a stored page, so they can join typed rows. */
export function datesToText(rows: Row[], columns: readonly Column[]): Row[] {
  return rows.map((row) => rewrite(row, columns, toText));
}

/** The row as it would have been stored before its columns had types. */
export function datesToIso(row: Row, columns: readonly Column[]): Row {
  return rewrite(row, columns, toIso);
}

function rewrite(
  row: Row,
  columns: readonly Column[],
  convert: (type: string, value: string) => string,
): Row {
  const copy = { ...row };

  for (const { name, type } of columns) {
    const stored = row[name];
    const value = stored instanceof Date ? stored.toISOString() : stored;

    if (DATES.has(type) && typeof value === "string") copy[name] = convert(type, value);
  }

  return copy;
}

function toText(type: string, value: string): string {
  if (!ISO.test(value)) return value;

  const utc = new Date(value);

  if (type === "timestamptz") return `${clock(utc)}+00`;

  // `date` and `timestamp` have no zone. They were read as local time, so
  // the worker's offset is taken back out.
  const local = new Date(utc);
  local.setUTCFullYear(utc.getFullYear(), utc.getMonth(), utc.getDate());
  local.setUTCHours(utc.getHours(), utc.getMinutes(), utc.getSeconds(), utc.getMilliseconds());

  return type === "date" ? local.toISOString().slice(0, 10) : clock(local);
}

function clock(date: Date): string {
  return date
    .toISOString()
    .replace("T", " ")
    .replace(/\.?0*Z$/, "");
}

function toIso(type: string, value: string): string {
  const match = TEXT.exec(value);

  if (!match) return value;

  const [year, month, day, hour, minute, second] = match
    .slice(1, 7)
    .map((part) => Number(part ?? 0));
  const ms = Number((match[7] ?? "").slice(0, 3).padEnd(3, "0"));
  const date = new Date(0);

  if (type === "timestamptz") {
    date.setUTCFullYear(year!, month! - 1, day);
    date.setUTCHours(hour!, minute, second, ms);
  } else {
    date.setFullYear(year!, month! - 1, day);
    date.setHours(hour!, minute, second, ms);
  }

  return date.toISOString();
}
