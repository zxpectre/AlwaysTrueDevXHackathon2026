// Errors that name the PROTOCOL.md anchor they enforce, so a failure says
// which rule stopped the transaction before anything was signed.

export class ProtocolError extends Error {
  override name = "ProtocolError";

  constructor(
    /** The PROTOCOL.md anchor (e.g. "R-PAY-07"). */
    readonly anchor: string,
    message: string,
  ) {
    super(`${anchor}: ${message}`);
  }
}

/** A rule violation found by a pre-check (`rules.ts`). */
export type Violation = { readonly anchor: string; readonly message: string };

/** Throw the first violation, if any. */
export function assertNone(violations: readonly Violation[]): void {
  const first = violations[0];
  if (first) throw new ProtocolError(first.anchor, first.message);
}
