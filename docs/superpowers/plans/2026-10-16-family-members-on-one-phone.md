# Family members on one phone — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Several patients can share one phone number in a clinic; every booking (voice, WhatsApp, desk) is filed under the person who is coming in.

**Architecture:** Migration 013 drops the one-patient-per-phone key, adds an account-holder flag and a normalised-name key. One new module `src/lib/family.ts` owns identity resolution (phone + name → patient) and is the only place that decides holder vs family member; voice, desk, the WhatsApp agent and the repair script call it. Messaging looks up the 24-hour window by the number, not the patient.

**Tech Stack:** Next.js 16.3.4, TypeScript, `postgres` raw SQL, `node:test` via `bash .superpowers/runtests.sh` (neondb_test only).

**Spec:** `docs/superpowers/specs/2026-10-16-family-members-on-one-phone-design.md` (read it, including "Calls made after the builder check").

## Global Constraints

- Branch `front-desk`; commit per task with the Co-Authored-By trailer; do not push.
- Existing behaviour unchanged except where the spec changes it; existing tests stay green except where the spec changes asserted behaviour — list every changed assertion in the task report.
- No hardcoded data; no console errors/warnings; `audit()` on every read/write; `requirePermission` in new lib functions; doctor scope on new reads.
- `clinic_agent` gets only `insert (is_account_holder) on patients` (column grant) — nothing else.
- Name key: lowercase, trim, collapse whitespace, strip surrounding punctuation, strip one leading honorific from {mr, mrs, ms, miss, dr, shri, smt, kumari, master, baby} with optional dot. Same function in SQL and TS must agree (test both).
- Tests only against neondb_test; never neondb.

## Review Focus

- Two concurrent bookings for the same new name on one number create one patient (unique name key + retry).
- A WhatsApp message to a number whose holder was merged away still finds the conversation (holder flag moves with it).
- A family member's appointment can be cancelled/rescheduled from WhatsApp (agent passes the appointment's own patient id).
- `inWindow` true for a family member when the number messaged within 24 h.
- Template parameters never empty (nameless holder → "you").

---

### Task 1: Migration 013 and `src/lib/family.ts`

**Files:** Create `db/013_family_members.sql`, `src/lib/family.ts`, `tests/family.test.ts`. Modify `src/lib/consent.ts` (`recordConsent(db, actor, patientId, action, channel = "whatsapp", givenBy?: string | null)`; new `withdrawFamily(db, actor, clinicId, phone)` that runs `withdrawAndDelete` for every non-deleted patient on the number), `tests/helpers.ts` if fixtures need `is_account_holder`.

**Interfaces (produces):**
- `nameKey(name: string): string` (TS) and the SQL generated column `patients.name_key` (same rules).
- `holderOf(db, clinicId, phone): Promise<{ id; name; consent_status } | null>`
- `ensureHolder(db, clinicId, phone): Promise<{ id; name; consent_status; created: boolean }>` — insert-or-get the holder (`on conflict` on the partial holder index); used by the WhatsApp context.
- `familyOf(db, clinicId, phone): Promise<{ id; name; is_account_holder; deleted_at }[]>`
- `resolvePatient(db, actor, clinicId, input: { phone: string; name?: string | null; consent?: { channel: "voice" | "whatsapp" | "desk"; givenBy?: string | null } }): Promise<{ id: string; created: boolean; isHolder: boolean }>` — rules: no patients on number → create holder (with name); name given → match by name key among the number's patients (including soft-deleted → revive via consent); else if the number's only patient has no name → name it; else create a family member; name absent → exactly one patient → it, else throw `FamilyError("name needed")`. Consent (when given) recorded for the resolved patient with `givenBy` = holder id when the resolved patient isn't the holder. Concurrency: on 23505 from the name-key index, re-read and return the existing row. Audits `register_patient` / `read_patient` / `set_patient_name` as appropriate.
- `class FamilyError extends Error`.
- Migration: `alter table patients drop constraint patients_clinic_id_phone_key` (check exact name in 001); `add column is_account_holder boolean not null default false`; `update patients set is_account_holder = true`; `create unique index patients_one_holder on patients (clinic_id, phone) where is_account_holder`; `add column name_key text generated always as (<sql of the rule>) stored`; `create unique index patients_family_name on patients (clinic_id, phone, name_key) where name_key is not null`; `alter table consent_log add column given_by_patient_id uuid references patients(id) on delete set null`; `grant insert (is_account_holder) on patients to clinic_agent`. Apply to neondb_test only.

- [ ] Failing tests: nameKey cases (honorifics, spaces, punctuation, case); SQL name_key equals TS nameKey for the same inputs; resolvePatient: first contact creates holder; same name (other format) → same patient; new name → family member (not holder) with on-behalf consent (`given_by_patient_id` = holder, channel); nameless only-patient gets the name; no name + several → FamilyError; soft-deleted match revived; concurrent Promise.all same new name → one row; withdrawFamily soft-deletes all on the number; agent role can insert a holder (grant).
- [ ] RED → implement → GREEN; full suite; tsc. Commit `feat(family): several patients per phone — migration 013 and identity resolution`.

### Task 2: Voice and desk use `resolvePatient`

**Files:** `src/lib/voice.ts` (`voiceBook`), `src/lib/desk.ts` (`registerPatient`), `src/app/(crm)/patients/new/page.tsx` (23505 comment/retry), tests `tests/voice.test.ts`, `tests/desk.test.ts`.

- [ ] Tests: voice booking for a new name on a known number → new family member gets the appointment, existing patient untouched (the 2026-10-16 bug); same name → existing; no name + several → `ERROR, nothing was done: …` asking for the name; reply prefixes unchanged. Desk: known number + new name → family member (consent channel desk, givenBy holder); same name → existing (`existing: true`); nameless only-patient → named; doctor scope unchanged (out-of-scope existing name → "patient not found").
- [ ] Implement; voice keeps its single transaction; full suite. Commit `feat(family): voice and desk book the named family member`.

### Task 3: Messaging by number

**Files:** `src/lib/channel.ts` (`inWindow` by the number's holder conversation), `src/lib/reminders.ts` (`claimDue` selects patient name), `src/lib/templates.ts` (`appointment_reminder`, `prescription_ready` gain `patient_name`; wording "for {{n}}"; null → "you"), `src/lib/doctor.ts`, `src/lib/record-links.ts` (name in messages), `docs/10-whatsapp-templates.md`, tests `channel`, `reminders`, `templates`, `doctor`, `record-links`.

- [ ] Tests: inWindow true for a family member when the holder's conversation had an inbound message < 24 h; reminder and prescription_ready render the member's name, and "you" for a nameless holder; no empty parameter. Implement; full suite. Commit `feat(family): messages go to the shared number and name the patient`.

### Task 4: WhatsApp agent — holder context, "who is it for", family-wide flows

**Files:** `src/lib/agent/index.ts`, `src/lib/agent/tools.ts`, `src/lib/agent/intent.ts` (only if a new intent/field is needed for "who is it for" answers — prefer reusing `provide_name`/`name`), `src/lib/inbound.ts` (flag → holder), tests `tests/agent.test.ts`, `tests/inbound.test.ts`.

**Behaviour (spec):** context uses `ensureHolder`. Booking: ask "who is this appointment for?" — offer the only named patient first ("Is this for Deepak Das, or someone else?"); yes/that name → them; another name → `resolvePatient(..., consent: { channel: "whatsapp", givenBy: holder })`; the chosen patient id rides in the booking state (survives consent/name detours like other stashed state) and the appointment is booked for it. Nameless holder: the existing name question names the booking's patient per spec call 1 and skips "who is it for". Check: list all family upcoming appointments with names. Cancel/reschedule: across the family; one → proceed (pass the appointment's own patient id); several → numbered list with names, reply (number or name) picks, unreadable → existing reask rule. "My prescription": pick-one over family members with active prescriptions. DELETE: `withdrawFamily`. Escalations about a member's booking filed under the member when known.

- [ ] Tests for each bullet, including: the 2026-10-16 bug (holder books for brother → appointment on brother); cancel a family member's appointment; several upcoming → list → pick by number and by name; reschedule a member's; DELETE withdraws the family; existing agent tests stay green (list changed assertions). Implement; full suite. Commit `feat(family): WhatsApp asks who the visit is for and works across the family`.

### Task 5: Merge and the CRM

**Files:** `src/lib/merge.ts` (holder flag rules, name-clash → DeskError), `src/app/(crm)/patients/[id]/page.tsx` ("Family on this number": names + links, doctor-scoped), merge page (clash message), `tests/merge.test.ts`.

- [ ] Tests: merge holder into a member on the same number → kept is holder, WhatsApp context finds the conversation; across numbers → earliest remaining patient on the old number becomes holder; name clash → DeskError. Implement; browser check of the family list; full suite. Commit `feat(family): merge keeps one holder per number; family list on the record`.

### Task 6: Data repair script and docs

**Files:** Create `scripts/refile-appointments.ts` (args: `--apply` optional; pairs `<appointmentId>=<name>`; dry-run prints from → to; on apply, per pair in one transaction: `resolvePatient` on the appointment's phone with the name and on-behalf voice consent, move the appointment and its reminders, audit `refile_appointment`), `tests/refile.test.ts`, update `docs/09`, `docs/02` (on-behalf consent, family withdrawal), `docs/04` (013), `docs/11`, `WORK_TO_DO.md`, `README.md`.

- [ ] Test the script's core function on fixtures (dry-run changes nothing; apply moves appointment + reminder; idempotent). Docs. Commit `feat(family): refile script; docs`. Do NOT run against neondb — the controller does that after Ansh confirms.
