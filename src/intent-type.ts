/**
 * Which default match opened the Intent.
 * There is no short-stock type: section 6.2 lists stock bought then sold only.
 */
export const IntentType = {
  ShortOption: "short-option",
  LongOption: "long-option",
  LongStock: "long-stock",
} as const;

export type IntentType = (typeof IntentType)[keyof typeof IntentType];

export function isCreditStyle(type: IntentType): boolean {
  return type === IntentType.ShortOption;
}
