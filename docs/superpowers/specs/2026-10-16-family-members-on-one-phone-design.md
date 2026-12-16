# Family members on one phone — design

Date: 2026-10-16. Approved by Ansh in chat ("go with your guesses and implement it").

## Why

In Indian clinics one phone number books for the whole family. When phone alone determines identity, a booking can be filed under the wrong patient. The visit, its reminders, prescriptions and history then belong to the wrong
person. Success: every appointment is filed under the person who is coming in,
and the family shares the number without anyone's record being overwritten.

## Decisions (Ansh's and Claude's calls, approved)

- **Identity = (phone, name).** Several patients may share one phone in a
  clinic. Each is a full patient (own timeline, prescriptions, consent).
- **Account holder.** The first patient on a number is its *account holder*
  — the person who owns the WhatsApp conversation. At most one holder per
  (clinic, phone). Other patients on the number are *family members* linked to
  the number, not to each other.
- **Voice:** the agent already asks the patient's name. `voiceBook` resolves
  (phone, name): a matching patient on that number gets the appointment; no
  match → a new family member is created and booked. Exception kept from today:
  if the number's only patient has no name yet, that patient gets the name.
- **WhatsApp:** at every booking the bot asks who the appointment is for. If
  the number has exactly one named patient it offers them first ("Is this for
  Deepak Das, or someone else?"); a reply of yes/that name picks them, any
  other name creates/uses that family member. The existing one-time "what name
  should I put on the appointment?" for a holder with no name stays.
- **Name matching** ignores case, repeated spaces, surrounding punctuation and
  a leading honorific (Mr, Mrs, Ms, Miss, Dr, Shri, Smt, Kumari, Master, Baby —
  case-insensitive, optional trailing dot). No fuzzy matching: "Deepak" and
  "Dipak" are two people; staff merge them with the existing merge feature.
  Concurrency-safe: two simultaneous bookings for the same new name on one
  number must not create two patients.
- **Consent:** booking for a family member records consent for *that* person,
  given by the caller on their behalf: `consent_log` gains a nullable
  `given_by_patient_id` (the account holder, when known) and the channel
  (`voice` / `whatsapp` / `desk`). The holder's own consent gate on WhatsApp
  is unchanged.
- **Withdrawal ("DELETE" on WhatsApp):** withdraws and soft-deletes the account
  holder AND every family member on that number (the holder manages the
  family's data on this number) — Claude's call.
- **Messages to the family** (reminders, prescription-ready link, code) go to
  the shared number and name the patient they are about. Template changes:
  `appointment_reminder` and `prescription_ready` gain a `patient_name`
  parameter (none are approved by Meta yet, so this is free now; update
  docs/10). The record-link page and PDF already belong to one patient.
- **Check / cancel / reschedule on WhatsApp** look across the whole family on
  the number. Exactly one upcoming appointment → proceed as today. Several →
  the bot lists them with names and times ("1. Deepak Das — Sat 17 Oct,
  9:30 with Dr. Rao …") and the reply (number or name) picks one; an
  unreadable reply follows the existing re-ask/escalate rule. "My
  appointments" lists all family appointments with names.
- **CRM:** patient record shows "Family on this number" (names, links);
  phone search returns all family members; desk registration with a known
  number and a different name creates a family member (same name → that
  patient, as today); merge works between family members (and keeps working
  across numbers).
- **Data repair:** a one-off, reviewed script moves today's three mis-filed
  appointments onto new family members — run on neondb only after Ansh
  confirms the list it prints (dry-run first).

## Constraints

- Branch `front-desk`; migration `013_family_members.sql` (forward-only, live-safe):
  drop `patients_clinic_id_phone_key`; add `is_account_holder boolean not null
  default false`; backfill every existing patient as holder; partial unique
  index (clinic_id, phone) where is_account_holder; a normalised-name key
  (generated column or expression index) unique per (clinic_id, phone) where
  name is not null; `consent_log.given_by_patient_id uuid references patients(id)
  on delete set null`. Grants: clinic_agent needs INSERT on the new
  columns it writes — nothing broader.
- Every place that looks a patient up by phone must say which: the WhatsApp
  context (holder), inbound failure flag (holder), voice (phone+name), desk
  (phone+name). Known sites: src/lib/agent/index.ts ~720-724, src/lib/inbound.ts
  ~46, src/lib/voice.ts ~189-193, src/lib/desk.ts ~51/74.
- Everything else that worked must keep working; existing tests stay green
  except where this design changes asserted behaviour (list them).
- No hardcoded data, no console errors, audit every read/write, doctor scope
  on new reads, TDD on neondb_test, full suite + build + browser check, review
  per task, final review — then merge PR #3.

## Non-goals

Fuzzy/transliteration name matching (Devanagari vs Latin), relationships
("brother", "mother"), per-member phone numbers, moving a patient between
numbers in the UI.

## Left to the builder

Exact SQL for the name key; WhatsApp copy wording; where the "who is it for"
step sits in the conversation state machine (must survive the consent and
existing name detours like other stashed requests); CRM layout of the family
list.

## Calls made after the builder check (Claude's, under "go with your guesses")

1. **WhatsApp nameless holder:** the answer to "what name should I put on the
   appointment?" names the *patient for this booking*. If the holder is the
   number's only patient and has no name, the holder gets the name (voice
   rule); otherwise the answer finds/creates a family member and the holder
   stays unnamed. That booking then skips "who is it for". Reschedule no
   longer asks for the holder's name.
2. **Merge and the holder flag:** same number → the kept record inherits
   `is_account_holder` (conversation and holder stay together); across numbers
   → the earliest-created remaining patient of the old number becomes holder;
   a name clash on the kept number (23505 on the name index) → a clear
   `DeskError`.
3. **"My prescription" on WhatsApp** uses the pick-one rule over family
   members with active prescriptions: none → "no active prescriptions"; one →
   that person's link, naming them; several → numbered list, reply picks.
4. **Data repair** script takes `appointment-id → correct name` pairs as
   arguments supplied privately by staff, prints the
   plan (dry-run default), moves the appointment and its reminder to the
   found/created family member, records on-behalf consent (channel `voice`,
   given by the holder). Prescriptions are not moved. Runs on neondb only
   after Ansh confirms the printed plan.
5. **Voice with no name** on a number with several patients → `VoiceInputError`
   asking for the patient's name (reply `ERROR, nothing was done: …`); with
   exactly one patient on the number → book them.
6. **Desk with a nameless holder:** same rule as voice — only patient → name
   the holder; else create a family member.
7. **Name matches a soft-deleted family member:** revive with on-behalf
   consent (`given_by_patient_id` = holder), as voice/desk already revive on
   fresh consent.
8. **Templates with no patient name:** wording "an appointment for {{n}}"
   style, filled with "you" when the name is null — never an empty parameter.

Also in scope (code that assumed one patient per phone):
- `channel.ts inWindow` checks the number's WhatsApp conversation (the
  holder's, by phone), not the patient's own.
- The agent passes the appointment's own patient id to cancel/reschedule
  (`ownedAppointment` stays strict).
- Escalations about a family member's booking are filed under that family
  member when known, else the holder; the conversation stays the holder's.
- `consent.ts`: `recordConsent` takes channel + optional `givenBy`;
  family-wide withdrawal is a new function used by the WhatsApp DELETE path.
- `reminders.ts claimDue` selects the patient name for the template.
- patients/new 23505 retry: comment/test updated for the new indexes.
- Timeline: WhatsApp messages stay on the holder's timeline (stated, not changed).
- Grant: `clinic_agent` gets INSERT on `patients.is_account_holder` (column
  grant) — nothing else; `consent_log` already allows INSERT.
