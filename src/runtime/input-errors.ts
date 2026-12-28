import { InputActionError, InputBlockedError } from '../input/behavior.ts';

/** @internal Extracts and truncates the root cause carried by a bare or wrapped `InputBlockedError`. */
export function inputBlockedCause(
  error: unknown,
  maxLength = 1000,
): { name?: string; message: string } | undefined {
  const blocked =
    error instanceof InputBlockedError
      ? error
      : error instanceof InputActionError && error.cause instanceof InputBlockedError
        ? error.cause
        : undefined;
  if (!blocked || blocked.cause === undefined) return undefined;
  const { cause } = blocked;
  const raw =
    cause instanceof Error
      ? cause.message
        ? `${cause.name}: ${cause.message}`
        : cause.name
      : String(cause);
  return {
    ...(cause instanceof Error ? { name: cause.name } : {}),
    message: raw.slice(0, maxLength),
  };
}
