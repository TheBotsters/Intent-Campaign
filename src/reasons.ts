export const CloseReason = {
  FullMatch: "full-match",
  WorthlessExpiration: "worthless-expiration",
  Assignment: "assignment",
  ManualMatch: "manual-match",
} as const;

export type CloseReason = (typeof CloseReason)[keyof typeof CloseReason];

export const CampaignReason = {
  Roll: "roll",
} as const;

export type CampaignReason = (typeof CampaignReason)[keyof typeof CampaignReason];

/** Why a derived campaign is shown as needing attention. Never stored. */
export const UnmatchedCampaignReason = {
  RollUndone: "roll-undone",
  RollNamesMissingIntent: "roll-names-missing-intent",
} as const;

export type UnmatchedCampaignReason =
  (typeof UnmatchedCampaignReason)[keyof typeof UnmatchedCampaignReason];

/** Why a stored declaration could not be applied. Derived, never stored. */
export const UnresolvedDeclarationReason = {
  FillMissing: "fill-missing",
  PartMissing: "part-missing",
  SubdivisionMissing: "subdivision-missing",
  LegsCrossAccounts: "legs-cross-accounts",
  ShapeInvalid: "shape-invalid",
  PartsDoNotSum: "parts-do-not-sum",
} as const;

export type UnresolvedDeclarationReason =
  (typeof UnresolvedDeclarationReason)[keyof typeof UnresolvedDeclarationReason];

export const IntentStateName = {
  Open: "open",
  Closed: "closed",
} as const;

export type IntentStateName = (typeof IntentStateName)[keyof typeof IntentStateName];
