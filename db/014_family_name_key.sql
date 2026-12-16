-- Migration 014: one definition of the family name key.
--
-- 013 spelled the rule twice (a generated-column expression and nameKey() in
-- TypeScript), and they disagreed on rare input ("İpek", a leading BOM), so a
-- returning patient could never be found. The rule now lives only here;
-- resolvePatient (src/lib/family.ts) matches with name_key() in SQL.
--
-- The name as matched: lowercase, whitespace collapsed, punctuation and spaces
-- trimmed from both ends, one leading honorific removed, the ends trimmed
-- again ("Dr. (Rao)" is "rao"). Whitespace is an explicit list (with NBSP and
-- BOM) because Postgres's \s does not include them; ASCII punctuation only, so
-- Devanagari is kept whole. "Deepak" and "Dipak" stay two people.
create function name_key(name text) returns text
language sql immutable parallel safe
return nullif(
  regexp_replace(
    regexp_replace(
      regexp_replace(
        regexp_replace(lower(name), '[\t\n\v\f\r    -     　﻿]+', ' ', 'g'),
        '^[ \x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e]+|[ \x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e]+$', '', 'g'),
      '^(mr|mrs|ms|miss|dr|shri|smt|kumari|master|baby)(\. ?| )', ''),
    '^[ \x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e]+|[ \x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e]+$', '', 'g'),
  '');

-- Dropping the column drops patients_family_name with it.
alter table patients drop column name_key;
alter table patients add column name_key text generated always as (name_key(name)) stored;
-- Soft-deleted rows count: the same name revives the old record, never a twin.
create unique index patients_family_name on patients (clinic_id, phone, name_key)
  where name_key is not null;

alter index patients_clinic_id_phone_idx rename to patients_clinic_phone;
