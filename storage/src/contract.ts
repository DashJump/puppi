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

function hashRow(row: Row, columns: ReadonlyMap<string, Column>): string {
  const entries = Object.keys(row)
    .sort()
    .map((key) => [key, decimalAtScale(columns.get(key), row[key])]);

  return sha256(JSON.stringify(entries));
}

const DAY = String.raw`(\d{4,})-(\d{2})-(\d{2})`;
const TIME = String.raw`(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d*[1-9])?`;
const FINITE_DECIMAL = /^-?(\d+)(?:\.(\d+))?$/;
const NON_FINITE_DECIMALS = new Set(["NaN", "Infinity", "-Infinity"]);

/**
 * Types whose values are text, because a JavaScript number or `Date` rounds
 * them. Each has one accepted form: `timestamptz` is in UTC, and a fraction
 * has no trailing zeros. One form is what lets a row read back from any
 * storage hash the same as the row that was written.
 */
const TEXT_FORMS: Record<string, (value: string) => boolean> = {
  decimal: (value) => NON_FINITE_DECIMALS.has(value) || FINITE_DECIMAL.test(value),
  timestamptz: calendarDate(`${DAY} ${TIME}\\+00`),
  timestamp: calendarDate(`${DAY} ${TIME}`),
  date: calendarDate(DAY),
  uuid: (value) => /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value),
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

  return form ? typeof value === "string" && form(value) : GUESSED_FORMS[type]!(value);
}

function calendarDate(pattern: string): (value: string) => boolean {
  const format = new RegExp(`^${pattern}( BC)?$`);

  return (value) => {
    if (value === "infinity" || value === "-infinity") return true;

    const match = format.exec(value);
    if (!match) return false;

    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    if (year === 0 || month < 1 || month > 12 || day < 1) return false;

    // 1 BC is year 0. The calendar repeats every 400 years.
    const cycle = ((match[4] ? 1 - year : year) % 400) + 2000;
    return day <= new Date(Date.UTC(cycle, month, 0)).getUTCDate();
  };
}

/**
 * Adds `next` to `known`. Throws a `TerminalError` naming the column when
 * its type is unknown or differs from the known one. Nullability comes from
 * the rows, so the result has no `|null`. A decimal keeps its size only when
 * every batch gives the same one.
 */
export function mergeColumns(known: readonly Column[], next: readonly Column[]): Column[] {
  const merged = new Map(known.map((column) => [column.name, column]));

  for (const column of next) {
    const { name, type } = column;
    const base = baseType(type);
    const prior = merged.get(name);

    if (!TYPES.includes(base)) {
      throw new TerminalError(
        `column ${name} has unknown type ${type}; the types are ${TYPES.join(", ")}`,
      );
    }

    if (prior !== undefined && prior.type !== base) {
      throw new TerminalError(
        `column ${name} is ${prior.type} in one batch and ${base} in another`,
      );
    }

    const size = decimalSize(column);
    // Batches of two sizes have no one size that is known to hold both.
    const agreed =
      prior === undefined ||
      (prior.precision === size.precision && (prior.scale ?? 0) === (size.scale ?? 0));

    merged.set(name, { name, type: base, ...(agreed ? size : {}) });
  }

  return [...merged.values()];
}

type Size = Pick<Column, "precision" | "scale">;

function decimalSize({ name, type, precision, scale = 0 }: Column): Size {
  if (baseType(type) !== "decimal") return {};

  if (precision === undefined) {
    if (scale === 0) return {};

    throw new TerminalError(`column ${name} has a scale and no precision`);
  }

  if (!Number.isInteger(precision) || !Number.isInteger(scale) || scale < 0 || precision < 1) {
    throw new TerminalError(`column ${name} has an invalid decimal size ${precision},${scale}`);
  }

  if (scale > precision) {
    throw new TerminalError(`column ${name} has more decimal places than digits`);
  }

  return { precision, scale };
}

/**
 * A column's type as one string, such as `decimal(12,2)`. A storage that
 * records types as text writes this, and `textColumns` reads it.
 */
export function typeName({ type, precision, scale = 0 }: Omit<Column, "name">): string {
  return precision === undefined ? baseType(type) : `${baseType(type)}(${precision},${scale})`;
}

/**
 * The columns whose values are text. A storage without such a type has to
 * record it itself. A type may be a `typeName`.
 */
export function textColumns(columns: readonly Column[]): Column[] {
  return columns.flatMap((column) => {
    const type = baseType(column.type);
    const sized = /^decimal\((\d+),(\d+)\)$/.exec(type);
    const { name } = column;

    if (sized) {
      return [{ name, type: "decimal", precision: Number(sized[1]), scale: Number(sized[2]) }];
    }

    return Object.hasOwn(TEXT_FORMS, type) ? [{ name, type, ...decimalSize(column) }] : [];
  });
}

function decimalDigits(value: string) {
  const match = FINITE_DECIMAL.exec(value);
  if (!match) return undefined;

  return { whole: match[1]!.replace(/^0+/, ""), fraction: (match[2] ?? "").replace(/0+$/, "") };
}

/** Hashes and retries must treat `10.5` and a native column's `10.50` as equal. */
function decimalAtScale(column: Column | undefined, value: unknown): unknown {
  if (column?.precision === undefined || typeof value !== "string") return value;

  const digits = decimalDigits(value);
  if (!digits) return value;

  const { whole, fraction } = digits;
  const sign = value.startsWith("-") && (whole || fraction) ? "-" : "";
  const places = fraction.padEnd(column.scale ?? 0, "0");
  return `${sign}${whole || "0"}${places ? `.${places}` : ""}`;
}

/** The row with each sized decimal at its column's scale. */
export function scaledRow(row: Row, columns: readonly Column[]): Row {
  const copy = { ...row };

  for (const column of columns) {
    if (column.name in copy) copy[column.name] = decimalAtScale(column, copy[column.name]);
  }

  return copy;
}

function fitsDecimalSize({ precision, scale = 0 }: Column, value: string): boolean {
  if (precision === undefined) return true;

  const digits = decimalDigits(value);
  return !digits || (digits.whole.length <= precision - scale && digits.fraction.length <= scale);
}

const COMMON_DATE = /^\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2}:\d{2}(?:\.(\d+))?(?:\+00)?)?$/;

/**
 * Whether a warehouse's own decimal or date column holds `value`. They have
 * no `NaN`, infinity, BC date or year past 9999, and keep `fraction` digits of
 * a second. Several store null or a rounded value instead of an error.
 */
export function fitsNative({ type }: Column, value: string, fraction: number): boolean {
  const base = baseType(type);
  if (base === "decimal") return !NON_FINITE_DECIMALS.has(value);
  if (base === "uuid") return true;

  const match = COMMON_DATE.exec(value);

  return match !== null && (match[1] ?? "").length <= fraction;
}

const RETURNED_DATE =
  /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}:\d{2})(?:\.(\d+))?(?:Z|\+00(?::?00)?)?)?$/;

/**
 * A value read from a native column, in the one form its type has here.
 * Databases pad a fraction, drop a decimal's zeros, or leave out the zone.
 * Text that is already in that form comes back unchanged.
 */
function fromNative(column: Column, value: unknown): unknown {
  const type = baseType(column.type);

  if (type === "decimal") {
    return decimalAtScale(column, typeof value === "number" ? String(value) : value);
  }

  const match = typeof value === "string" ? RETURNED_DATE.exec(value) : null;

  if (!match) return value;
  if (type === "date") return match[1];
  if (type !== "timestamp" && type !== "timestamptz") return value;

  const fraction = (match[3] ?? "").replace(/0+$/, "");
  const text = `${match[1]} ${match[2] ?? "00:00:00"}${fraction === "" ? "" : `.${fraction}`}`;

  return type === "timestamptz" ? `${text}+00` : text;
}

/** Rows read from native columns, each value in its type's form, with the types attached. */
export function nativeRows(rows: Row[], columns: readonly Column[]): Rows {
  const typed = textColumns(columns);

  for (const row of rows) {
    for (const column of typed) {
      if (column.name in row) row[column.name] = fromNative(column, row[column.name]);
    }
  }

  return attachColumns(rows, typed);
}

/**
 * Attaches column types to rows a connector returns. Only the types whose
 * values are text are kept. The rest are typed from values on each write, so
 * an `integer` page and a `float` page still widen to `float`.
 */
export function withColumns<T extends Row>(rows: T[], columns: readonly Column[]): Rows<T> {
  return attachColumns(rows, textColumns(columns));
}

function attachColumns<T extends Row>(rows: T[], kept: readonly Column[]): Rows<T> {
  // A storage that recorded the types replaces the ones its driver reported.
  if (kept.length > 0) Object.defineProperty(rows, "columns", { value: kept, configurable: true });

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

/** The observed type without its `|null` suffix: what decides a physical type. */
export function baseType(declared: string): string {
  const parts = declared
    .toLowerCase()
    .split("|")
    .map((part) => part.trim());

  return parts.filter((part) => part !== "null").join("|") || "null";
}
