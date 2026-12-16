-- Donations that were imported into Monday by hand (subitems) but are not in
-- `transactions`, e.g. PayPal history from before the 3-year API window.
-- Added to Total Donated; stored in the donor's currency.
ALTER TABLE donor_map ADD COLUMN IF NOT EXISTS history_total NUMERIC(12, 2);
