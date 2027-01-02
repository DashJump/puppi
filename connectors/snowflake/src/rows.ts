/** Turns the driver's result cells into the values this adapter returns. */

import { nativeRows } from "@puppi/adapter-storage";
import type { Column, Row, Rows } from "@puppi/sdk";
import type { RowStatement } from "snowflake-sdk";

/** The part of the driver's column this adapter reads. */
export type ResultColumn = Pick<
  NonNullable<ReturnType<RowStatement["getColumns"]>>[number],
  "getName" | "getType" | "getPrecision" | "getScale"
>;

/** What the driver adds to a `Date`. The `Date` itself has only milliseconds. */
interface SnowflakeDate {
  getEpochSeconds(): number;
  getNanoSeconds(): number;
}

/** Driver rows with decimals and dates as exact text, and other numbers as numbers. */
export function typedRows(rows: Row[], results: readonly ResultColumn[]): Rows {
  const columns: Column[] = [];

  for (const result of results) {
    const name = result.getName();
    const type = resultType(result);

    for (const row of rows) row[name] = resultValue(type, result.getType(), row[name]);

    if (type === "decimal") {
      columns.push({ name, type, precision: result.getPrecision(), scale: result.getScale() });
    } else if (type !== undefined) {
      columns.push({ name, type });
    }
  }

  return nativeRows(rows, columns);
}

function resultType(result: ResultColumn): string | undefined {
  switch (result.getType().toLowerCase()) {
    case "fixed":
      return result.getScale() > 0 ? "decimal" : undefined;
    case "date":
      return "date";
    case "timestamp_ntz":
      return "timestamp";
    case "timestamp_tz":
    case "timestamp_ltz":
      return "timestamptz";
    default:
      return undefined;
  }
}

function resultValue(type: string | undefined, driverType: string, value: unknown): unknown {
  if (value === null || value === undefined) return null;

  const isNumber = ["fixed", "real"].includes(driverType.toLowerCase());

  // `fetchAsString` returns a null number as the text NULL.
  if (isNumber && value === "NULL") return null;
  if (type === "decimal") return value;

  if (type !== undefined) {
    const date = value as SnowflakeDate;
    const nanos = String(date.getNanoSeconds()).padStart(9, "0");

    return new Date(date.getEpochSeconds() * 1000).toISOString().replace(/000Z$/, `${nanos}Z`);
  }

  if (!isNumber) return value;

  const parsedNumber = Number(value);

  return driverType.toLowerCase() === "fixed" && !Number.isSafeInteger(parsedNumber)
    ? value
    : parsedNumber;
}
