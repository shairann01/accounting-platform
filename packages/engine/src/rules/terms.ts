/**
 * Management agreement terms (ACCOUNTING_ENGINE.md §6), validated with a schema.
 * Defaults follow our proposals where OPEN_QUESTIONS section A is unanswered; every one is configurable
 * per agreement version.
 */
import { z } from "zod";

export const TERMS_SCHEMA_VERSION = 1;

export const ComponentBeneficiary = z.enum(["OWNER", "MANAGER"]);

export const AgreementTermsV1 = z.object({
  commission: z.object({
    rateBps: z.number().int().min(0).max(10000),
    /** Components the commission is computed on ("*" = every component that belongs to the owner). A-5/A-6 in OPEN_QUESTIONS. */
    basis: z.array(z.string()).min(1).default(["rent"]),
    /** Subtract the OTA host fee allocated to those components before applying the rate (R1). */
    netOfOtaFee: z.boolean().default(true),
  }),
  /** Who each guest-paid component belongs to. Components not listed belong to the owner. */
  componentBeneficiary: z.record(z.string(), ComponentBeneficiary).default({ cleaning_fee: "MANAGER" }),
  /**
   * Who bears the OTA host fee. FOLLOWS_COMPONENT: the fee is allocated pro rata across components and each
   * share is borne by that component's beneficiary (R1). OWNER / MANAGER: one party bears all of it.
   */
  otaHostFeeBorneBy: z.enum(["FOLLOWS_COMPONENT", "OWNER", "MANAGER"]).default("FOLLOWS_COMPONENT"),
  /** Which date picks this terms version for a reservation: its check-in (default) or the day it was booked. */
  appliesBy: z.enum(["CHECK_IN", "BOOKED_DATE"]).default("CHECK_IN"),
  /** Statement inclusion policy; recognition in the books is always per stay-night. */
  statementInclusion: z.enum(["CHECK_OUT_IN_PERIOD", "CHECK_IN_IN_PERIOD", "NIGHTS_IN_PERIOD"]).default("CHECK_OUT_IN_PERIOD"),
});
export type AgreementTerms = z.infer<typeof AgreementTermsV1>;

export function parseTerms(input: unknown): AgreementTerms {
  return AgreementTermsV1.parse(input);
}

/** Lumina's three commission types, as named on its fee sheet (2026-12-13). */
export const COMMISSION_PRESETS = {
  /** Rate on everything the owner earns from the stay, after the booking channel's fee. */
  AFTER_PLATFORM_FEES: { basis: ["*"], netOfOtaFee: true },
  /** Rate on the nightly accommodation fare only, before the channel's fee. */
  ACCOMMODATION_ONLY: { basis: ["rent"], netOfOtaFee: false },
} as const;
export type CommissionPreset = keyof typeof COMMISSION_PRESETS;

/** Guest-paid fees that are Lumina's (they pay cleaners and guest services), not the owner's. Working default. */
export const LUMINA_MANAGER_COMPONENTS = { cleaning_fee: "MANAGER", guest_management_fee: "MANAGER", inspection_fee: "MANAGER", inspection_management_fee: "MANAGER" } as const;

export function termsFromPreset(preset: CommissionPreset, rateBps: number, appliesBy: "CHECK_IN" | "BOOKED_DATE" = "CHECK_IN"): AgreementTerms {
  return parseTerms({ commission: { rateBps, ...COMMISSION_PRESETS[preset], basis: [...COMMISSION_PRESETS[preset].basis] },
    componentBeneficiary: { ...LUMINA_MANAGER_COMPONENTS }, appliesBy });
}
