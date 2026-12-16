-- Migration 013: several patients on one phone (src/lib/family.ts).
--
-- In Indian clinics one number books for the whole family, so a phone is no
-- longer a patient. Identity is (clinic, phone, name). The first patient on a
-- number is its account holder — the person who owns the WhatsApp
-- conversation; everyone else on the number is a family member.

alter table patients drop constraint patients_clinic_id_phone_key;

alter table patients add column is_account_holder boolean not null default false;
-- Until now every patient was alone on their number.
update patients set is_account_holder = true;
create unique index patients_one_holder on patients (clinic_id, phone) where is_account_holder;
-- Phone searches no longer have the old unique index to lean on.
create index on patients (clinic_id, phone);

-- The name as matched: lowercase, whitespace collapsed, ASCII punctuation and
-- spaces trimmed from both ends, then one leading honorific removed.
-- nameKey() in src/lib/family.ts is the same rule; tests/family.test.ts checks
-- they agree. "Deepak" and "Dipak" stay two people — merge is for that.
alter table patients add column name_key text generated always as (
  nullif(
    regexp_replace(
      regexp_replace(
        regexp_replace(lower(name), '\s+', ' ', 'g'),
        '^[\s\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e]+|[\s\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e]+$', '', 'g'),
      '^(mr|mrs|ms|miss|dr|shri|smt|kumari|master|baby)(\.\s*|\s+)', ''),
    '')
) stored;
-- Soft-deleted rows count: the same name revives the old record, never a twin.
create unique index patients_family_name on patients (clinic_id, phone, name_key)
  where name_key is not null;

-- Booking for a family member records their consent, given by the caller.
alter table consent_log
  add column given_by_patient_id uuid references patients(id) on delete set null;

-- The agent creates the holder on a first WhatsApp message.
grant insert (is_account_holder) on patients to clinic_agent;
