/**
 * What a write reports, computed once here so every storage
 * adapter reports the same observed schema and the same digest for the same
 * rows. Moving an asset between storages must not change its
 * `schema_contract` verdicts or its skip behaviour.
 */

import { createHash } from "node:crypto";

import { type Column, type Row, type Rows, TerminalError } from "@puppi/sdk";

function sha256(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

function hashRow(row: Row): string {
  const entries = Object.keys(row)
    .sort()
    .map((key) => [key, row[key]]);

  return sha256(JSON.stringify(entries));
}

const DAY = String.raw`\d{4,}-\d{2}-\d{2}`;
const TIME = String.raw`\d{2}:\d{2}:\d{2}(?:\.\d*[1-9])?`;

/**
 * Types whose values are text, because a JavaScript number or `Date` rounds
 * them. Each has one accepted form: `timestamptz` is in UTC, and a fraction
 * has no trailing zeros. One form is what lets a row read back from any
 * storage hash the same as the row that was written.
 */
const TEXT_FORMS: Record<string, RegExp> = {
  decimal: /^(?:-?\d+(?:\.\d+)?|NaN|-?Infinity)$/,
  timestamptz: new RegExp(`^(?:${DAY} ${TIME}\\+00(?: BC)?|-?infinity)$`),
  timestamp: new RegExp(`^(?:${DAY} ${TIME}(?: BC)?|-?infinity)$`),
  date: new RegExp(`^(?:${DAY}(?: BC)?|-?infinity)$`),
  uuid: /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/,
};

const GUESSED_FORMS: Record<string, (value: unknown) => boolean> = {
  string: (value) => typeof value === "string",
  // An integer past 2^53 arrives as digits.
  integer: (value) =>
    Number.isInteger(value) || (typeof value === "string" && /^-?\d+$/.test(value)),
  float: (value) => typeof value === "number",
  boolean: (value) => typeof value === "boolean",
  json: () => true,
};

const TYPES = [...Object.keys(GUESSED_FORMS), ...Object.keys(TEXT_FORMS)];

function matches(type: string, value: unknown): boolean {
  const form = TEXT_FORMS[type];

  return form ? typeof value === "string" && form.test(value) : GUESSED_FORMS[type]!(value);
}

/**
 * Adds `next` to `known`. Throws a `TerminalError` naming the column when
 * its type is unknown or differs from the known one. Nullability comes from
 * the rows, so the result has no `|null`.
 */
export function mergeColumns(known: readonly Column[], next: readonly Column[]): Column[] {
  const merged = new Map(known.map((column) => [column.name, column]));

  for (const { name, type } of next) {
    const base = baseType(type);
    const prior = merged.get(name)?.type;

    if (!TYPES.includes(base)) {
      throw new TerminalError(
        `column ${name} has unknown type ${type}; the types are ${TYPES.join(", ")}`,
      );
    }

    if (prior !== undefined && prior !== base) {
      throw new TerminalError(`column ${name} is ${prior} in one batch and ${base} in another`);
    }

    merged.set(name, { name, type: base });
  }

  return [...merged.values()];
}

/** The columns whose values are text. A storage without such a type has to record it itself. */
export function textColumns(columns: readonly Column[]): Column[] {
  return columns
    .map(({ name, type }) => ({ name, type: baseType(type) }))
    .filter(({ type }) => Object.hasOwn(TEXT_FORMS, type));
}

/**
 * Attaches column types to rows a connector returns. Only the types whose
 * values are text are kept. The rest are typed from values on each write, so
 * an `integer` page and a `float` page still widen to `float`.
 */
export function withColumns<T extends Row>(rows: T[], columns: readonly Column[]): Rows<T> {
  const kept = textColumns(columns);

  if (kept.length > 0) Object.defineProperty(rows, "columns", { value: kept });

  return rows;
}

/**
 * The types `withColumns` attached. An enumerable `columns` is someone
 * else's: `d3-dsv` puts its header names there.
 */
export function columnsOf(rows: readonly Row[]): readonly Column[] | undefined {
  const own = Object.getOwnPropertyDescriptor(rows, "columns");

  return own?.enumerable === false ? (own.value as readonly Column[]) : undefined;
}

/**
 * Schema and digest built a batch at a time. `contentHash` and `deriveSchema`
 * are this over the whole array, so a paged commit reports the same values
 * without holding every row. `columns` are types known before the write; they
 * win over the guess, and a value that does not match one throws.
 */
export class RowDigest {
  private readonly hashes: string[] = [];
  private readonly columns = new Map<string, { types: Set<string>; nullable: boolean }>();
  private readonly declared: Map<string, string>;
  count = 0;

  constructor(columns: readonly Column[] = []) {
    this.declared = new Map(mergeColumns([], columns).map(({ name, type }) => [name, type]));
  }

  add(rows: readonly Row[]): void {
    const known = new Set(this.columns.keys());

    for (const row of rows) {
      this.hashes.push(hashRow(row));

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
    }

    this.count += rows.length;
  }

  schema(): Column[] {
    return [...this.columns].map(([name, { types, nullable }]) => ({
      name,
      type: columnType(types.size === 0 ? this.declaredTypes(name) : types, nullable),
    }));
  }

  private declaredTypes(name: string): Set<string> {
    const type = this.declared.get(name);

    return new Set(type === undefined ? [] : [type]);
  }

  private typeOf(name: string, value: unknown): string {
    const type = this.declared.get(name);

    if (type === undefined) return jsType(value);
    if (matches(type, value)) return type;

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
export function contentHash(rows: Row[]): string {
  const digest = new RowDigest();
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

/** The observed type without its `|null` suffix: what decides a physical type. */
export function baseType(declared: string): string {
  return declared.replace("|null", "");
}
