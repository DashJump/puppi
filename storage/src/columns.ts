import { type Column, type Row, type Rows, TerminalError } from "@puppi/sdk";

import { baseType, fromNative, TEXT_FORMS, TYPES } from "./values.js";

/** The asset chooses the destination type. A bare decimal keeps the source's size. */
export class DestinationColumns {
  private readonly overrides: Map<string, Column>;
  private batches: readonly Column[] = [];

  constructor(declared: readonly Column[]) {
    this.overrides = new Map(textColumns(declared).map((column) => [column.name, column]));
  }

  add(columns: readonly Column[]): void {
    const destination = columns.map((source) => {
      const override = this.overrides.get(source.name);
      if (!override) return source;
      if (override.type === baseType(source.type) && override.precision === undefined)
        return source;
      return override;
    });
    this.batches = mergeColumns(this.batches, destination);
  }

  /** Checkpoints need only the batch types. The asset supplies its declarations on every attempt. */
  get batchColumns(): readonly Column[] {
    return this.batches;
  }

  get columns(): readonly Column[] {
    if (!this.overrides.size) return this.batches;

    const remaining = new Map(this.overrides);
    for (const { name } of this.batches) remaining.delete(name);
    return [...this.batches, ...remaining.values()];
  }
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
