-- A cancelled bill and its Storno stay on file but are not sales.
-- The app has always written 'cancelled'; the check only knew the other two.
ALTER TABLE outgoing_bills DROP CONSTRAINT IF EXISTS outgoing_bills_status_check;
ALTER TABLE outgoing_bills ADD CONSTRAINT outgoing_bills_status_check
  CHECK (status IN ('pending', 'paid', 'cancelled'));
