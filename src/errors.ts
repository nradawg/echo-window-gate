/**
 * Every refusal carries a code so callers can branch without matching on prose,
 * and a message that says what was wrong, why it matters for the decision this
 * module makes, and what to change.
 */
export type EchoGateErrorCode =
  /** An option was missing, out of range, or self contradictory. */
  | 'badConfig'
  /** A pushed level or timestamp was not a number this module can use. */
  | 'badFrame'
  /** A capture frame arrived at or before the previous capture frame. */
  | 'outOfOrder'
  /** Two render runs claim the same instant, so what was played is unknowable. */
  | 'overlappingRender'
  /** Render frames arrived for an instant whose echo has already been judged. */
  | 'lateRender';

export class EchoGateError extends Error {
  constructor(
    message: string,
    readonly code: EchoGateErrorCode,
  ) {
    super(message);
    this.name = 'EchoGateError';
  }
}

/** A readable rendering of an unexpected value, for use inside a refusal. */
export function describe(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'bigint') return `${value}n`;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (Array.isArray(value)) return `an array of length ${value.length}`;
  if (typeof value === 'object') return value.constructor?.name ?? 'an object';
  return typeof value;
}
