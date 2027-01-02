import type { Column, Row } from "@puppi/sdk";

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
export const TEXT_FORMS: Record<string, (value: string) => boolean> = {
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

export const TYPES = [...Object.keys(GUESSED_FORMS), ...Object.keys(TEXT_FORMS)];

export function matches(type: string, value: unknown): boolean {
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

function decimalDigits(value: string) {
  const match = FINITE_DECIMAL.exec(value);
  if (!match) return undefined;

  return { whole: match[1]!.replace(/^0+/, ""), fraction: (match[2] ?? "").replace(/0+$/, "") };
}

/** Hashes and retries must treat `10.5` and a native column's `10.50` as equal. */
export function decimalAtScale(column: Column | undefined, value: unknown): unknown {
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

export function fitsDecimalSize({ precision, scale = 0 }: Column, value: string): boolean {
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
export function fromNative(column: Column, value: unknown): unknown {
  const { type } = column;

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

/** The observed type without its `|null` suffix: what decides a physical type. */
export function baseType(declared: string): string {
  const parts = declared
    .toLowerCase()
    .split("|")
    .map((part) => part.trim());

  return parts.filter((part) => part !== "null").join("|") || "null";
}
