/**
 * Masks an account key the way the Swift shell does (`AccountMask.last4`).
 * Last four characters; fully masked when the key has four or fewer.
 */
export function maskAccount(accountKey: string): string {
  const trimmed = accountKey.trim();
  if (trimmed.length === 0) return "•";
  if (trimmed.length <= 4) return "•".repeat(trimmed.length);
  return `••••${trimmed.slice(-4)}`;
}
