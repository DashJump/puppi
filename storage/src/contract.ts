/**
 * What a write reports, computed once here so every storage
 * adapter reports the same observed schema and the same digest for the same
 * rows. Moving an asset between storages must not change its
 * `schema_contract` verdicts or its skip behaviour.
 */

import { createHash } from "node:crypto";

import { type Column, type Row, TerminalError } from "@puppi/sdk";

import { mergeColumns, typeName } from "./columns.js";
import { decimalAtScale, fitsDecimalSize, matches, TEXT_FORMS } from "./values.js";

function sha256(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

function hashRow(row: Row, columns: ReadonlyMap<string, Column>): string {
  const entries = Object.keys(row)
    .sort()
    .map((key) => [key, decimalAtScale(columns.get(key), row[key])]);

  return sha256(JSON.stringify(entries));
}

/**
 * Schema and digest built a batch at a time. `contentHash` and `deriveSchema`
 * are this over the whole array, so a paged commit reports the same values
 * without holding every row. `columns` are types known before the write; they
 * win over the guess, and a value that does not match one throws. So does a
 * value `holds` refuses, which is how an adapter reports one its own column
 * type would change.
 */
export class RowDigest {
  private readonly hashes: string[] = [];
  private readonly columns = new Map<string, { types: Set<string>; nullable: boolean }>();
  private readonly declared: Map<string, Column>;
  count = 0;

  constructor(
    columns: readonly Column[] = [],
    private readonly holds: (column: Column, value: string) => boolean = () => true,
  ) {
    this.declared = new Map(mergeColumns([], columns).map((column) => [column.name, column]));
  }

  add(rows: readonly Row[]): void {
    const known = new Set(this.columns.keys());

    for (const row of rows) {
      for (const name of Object.keys(row)) {
        if (!this.columns.has(name)) this.columns.set(name, { types: new Set(), nullable: false });
      }
    }

    if (this.count > 0) {
      for (const [name, column] of this.columns) {
        if (!known.has(name)) column.nullable = true;
      }
    }

    for (const row of rows) {
      for (const [name, column] of this.columns) {
        const value = row[name];

        if (value === null || value === undefined) column.nullable = true;
        else column.types.add(this.typeOf(name, value));
      }
      this.hashes.push(hashRow(row, this.declared));
    }

    this.count += rows.length;
  }

  /** A decimal column also has its size, which an adapter needs for its own type. */
  schema(): Column[] {
    return [...this.columns].map(([name, { types, nullable }]) => {
      const { precision, scale } = this.declared.get(name) ?? {};

      return {
        name,
        type: columnType(types.size === 0 ? this.declaredTypes(name) : types, nullable),
        ...(precision === undefined ? {} : { precision, scale: scale ?? 0 }),
      };
    });
  }

  private declaredTypes(name: string): Set<string> {
    const type = this.declared.get(name)?.type;

    return new Set(type === undefined ? [] : [type]);
  }

  private typeOf(name: string, value: unknown): string {
    const column = this.declared.get(name);

    if (column === undefined) return jsType(value);

    const { type } = column;

    if (matches(type, value)) {
      if (typeof value !== "string" || !Object.hasOwn(TEXT_FORMS, type)) return type;
      if (fitsDecimalSize(column, value) && this.holds(column, value)) return type;

      throw new TerminalError(
        `column ${name} is ${typeName(column)}, but a row has a value that column cannot hold. ` +
          `Fix the value, ${type === "decimal" ? "declare a larger size, " : ""}or cast the column to text in the query.`,
      );
    }

    // The value itself stays out of the message: it is the user's data.
    throw new TerminalError(
      `column ${name} is ${type}, but a row has a ${typeof value} that is not a valid ${type}. ` +
        `If the rows were changed after they were read, emit a copy of the array or pass the new types as columns.`,
    );
  }

  /** Order-insensitive and duplicate-sensitive: sorted per-row hashes, hashed again. */
  hash(): string {
    return sha256([...this.hashes].sort().join(""));
  }
}

/** Order-insensitive and duplicate-sensitive: sorted per-row hashes, hashed again. */
export function contentHash(rows: Row[], columns: readonly Column[] = []): string {
  const digest = new RowDigest(columns);
  digest.add(rows);
  return digest.hash();
}

function jsType(value: unknown): string {
  switch (typeof value) {
    case "number":
      return Number.isInteger(value) ? "integer" : "float";
    case "boolean":
      return "boolean";
    case "string":
      return "string";
    default:
      return "json";
  }
}

/** Narrow on purpose: `schema_contract` compares against this, so it must be predictable. */
function columnType(types: Set<string>, nullable: boolean): string {
  if (types.size === 0) return "null";

  const [only] = types;
  const mixedNumbers = types.size === 2 && types.has("integer") && types.has("float");
  const base = types.size === 1 && only ? only : mixedNumbers ? "float" : "json";

  return nullable ? `${base}|null` : base;
}

export function deriveSchema(rows: Row[], columns: readonly Column[] = []): Column[] {
  const digest = new RowDigest(columns);
  digest.add(rows);
  return digest.schema();
}
