/**
 * KQL for the table commands `write` and `drop` run.
 */

import {
  baseType,
  fitsNative,
  PAGE_MARK,
  pageIndexRef,
  parseStorageRef,
} from "@puppi/adapter-storage";
import type { Column } from "@puppi/sdk";

/** Streaming ingest accepts a mapping name. The same name is created on the incoming table. */
export const MAPPING_NAME = "puppi";

/** A KQL `'...'` literal and a `['...']` name escape `\` and `'` with backslashes. */
function escapeKusto(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("'", "\\'");
}

export function quoteIdent(name: string): string {
  return `['${escapeKusto(name)}']`;
}

export function quoteString(value: string): string {
  return `'${escapeKusto(value)}'`;
}

/** Kusto cuts digits past 34, and stores a value it cannot hold as null without an error. */
export function holds(column: Column, value: string): boolean {
  return kustoType(column) === "string" || fitsNative(column, value, 7);
}

function kustoType({ type, precision }: Column): string {
  switch (baseType(type)) {
    case "decimal":
      return precision !== undefined && precision <= 34 ? "decimal" : "string";
    // Kusto has one date type.
    case "timestamptz":
    case "timestamp":
    case "date":
      return "datetime";
    case "integer":
      return "long";
    case "float":
      return "real";
    case "boolean":
      return "bool";
    case "json":
      return "dynamic";
    case "uuid":
      return "guid";
    default:
      return "string";
  }
}

/** JSONPath that names one property, including names that are not bare identifiers. */
function jsonPath(name: string): string {
  return `$['${name.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}']`;
}

/**
 * `text` are the columns whose values are text here. The docstring keeps
 * their types for `read`, and a rename keeps it.
 */
export function createTable(
  name: string,
  columns: readonly Column[],
  text: readonly Column[],
): string {
  const defs =
    columns.length === 0
      ? `${quoteIdent("_empty")}:bool`
      : columns.map((column) => `${quoteIdent(column.name)}:${kustoType(column)}`).join(", ");

  const properties =
    text.length === 0 ? "" : ` with (docstring=${quoteString(JSON.stringify(text))})`;

  return `.create table ${quoteIdent(name)} (${defs})${properties}`;
}

export function createMapping(name: string, columns: readonly Column[]): string {
  const mapping = columns.map((column) => ({
    column: column.name,
    path: jsonPath(column.name),
    datatype: kustoType(column),
  }));

  return `.create-or-alter table ${quoteIdent(name)} ingestion json mapping "${MAPPING_NAME}" ${quoteString(JSON.stringify(mapping))}`;
}

export function dropTable(name: string): string {
  return `.drop table ${quoteIdent(name)} ifexists`;
}

export function renameTable(from: string, to: string): string {
  return `.rename table ${quoteIdent(from)} to ${quoteIdent(to)}`;
}

/** One command, so the previous table stays until the incoming table takes its name. */
export function swapTables(live: string, previous: string, incoming: string): string {
  return `.rename tables ${quoteIdent(live)} to ${quoteIdent(previous)}, ${quoteIdent(incoming)} to ${quoteIdent(live)}`;
}

export function showTable(name: string): string {
  return `.show tables | where TableName == ${quoteString(name)} | project TableName`;
}

export function showDocString(name: string): string {
  return `.show tables | where TableName == ${quoteString(name)} | project DocString`;
}

/** Page tables for one materialization, plus a hashed page index that the prefix misses. */
export function showRelated(storageRef: string): string {
  const { prefix, name } = parseStorageRef(storageRef);
  const pagePrefix = `${prefix}.${name}${PAGE_MARK}`;

  return `.show tables | where TableName startswith ${quoteString(pagePrefix)} or TableName == ${quoteString(pageIndexRef(storageRef))} | project TableName`;
}

export function readQuery(name: string): string {
  return quoteIdent(name);
}
