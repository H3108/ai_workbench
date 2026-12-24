export function toError(
  cause: unknown,
): Error & { code?: string; silentTransportSwitch?: boolean; status?: number } {
  return cause instanceof Error ? cause : new Error(String(cause));
}
