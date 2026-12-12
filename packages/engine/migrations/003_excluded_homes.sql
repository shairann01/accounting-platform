-- A home Lumina lists but whose money is not Lumina's business at all (for example a family home where
-- every payout goes to a relative and Lumina takes nothing). Nothing from it is ever posted.
ALTER TABLE management_agreement DROP CONSTRAINT management_agreement_operating_model_check;
ALTER TABLE management_agreement ADD CONSTRAINT management_agreement_operating_model_check
  CHECK (operating_model IN ('CUSTODIAL','NON_CUSTODIAL_SPLIT','NON_CUSTODIAL_INVOICE','ARBITRAGE','EXCLUDED'));
