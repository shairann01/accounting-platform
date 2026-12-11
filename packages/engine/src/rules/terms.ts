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
    /** Components the commission is computed on. A-5/A-6 in OPEN_QUESTIONS. */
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
  /** Statement inclusion policy; recognition in the books is always per stay-night. */
  statementInclusion: z.enum(["CHECK_OUT_IN_PERIOD", "CHECK_IN_IN_PERIOD", "NIGHTS_IN_PERIOD"]).default("CHECK_OUT_IN_PERIOD"),
});
export type AgreementTerms = z.infer<typeof AgreementTermsV1>;

export function parseTerms(input: unknown): AgreementTerms {
  return AgreementTermsV1.parse(input);
}
