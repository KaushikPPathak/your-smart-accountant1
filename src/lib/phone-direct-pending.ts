/** A pairing code scanned on the opening screen, waiting for the direct pairing card. */
let pending: string | null = null;

export function setPendingDirectCode(code: string): void {
  pending = code;
}

/** Take the waiting code, if any. It is handed over once. */
export function takePendingDirectCode(): string | null {
  const c = pending;
  pending = null;
  return c;
}
