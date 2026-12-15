-- Staff costs per month, from the payroll's FiBu-Journal.
--
-- Payroll leaves the bank as dozens of transfers — wages, the Krankenkassen,
-- the Finanzamt — and none of them is an invoice, so the P&L has carried a
-- typed placeholder for the month instead. The FiBu-Journal from Sage HR is
-- the one document that states the whole cost: page 2 reconciles the wage
-- clearing account 3790, Soll against Haben. That total is a control figure;
-- the cost is added up from the lines (see lib/fibu-journal.ts).
--
-- One row per month. Uploading a corrected journal replaces it — the file
-- name says "nach Korrekturen" for a reason.

create table if not exists staff_costs (
  month        date primary key,           -- first of the month
  total        numeric not null,           -- what the payroll cost, from the expense lines
  -- The control total of account 3790, which the lines must add up to.
  total_haben  numeric,
  filename     text,
  file_path    text,
  uploaded_at  timestamptz not null default now()
);

alter table staff_costs enable row level security;
drop policy if exists staff_costs_all on staff_costs;
create policy staff_costs_all on staff_costs
  for all to authenticated using (true) with check (true);

comment on table staff_costs is
  'Monthly staff cost from the Sage HR FiBu-Journal (sum of its expense lines, less refunds). Replaces the P&L placeholder for its month.';
