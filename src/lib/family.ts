import type { Db } from "./db";
import { audit, type Actor } from "./audit";
import { recordConsent } from "./consent";

/**
 * Several patients on one phone (docs/superpowers/specs/2026-10-16-family-members-on-one-phone-design.md).
 *
 * The one place that decides which patient a (phone, name) is. The first
 * patient on a number is its account holder — the WhatsApp conversation is
 * theirs; everyone else on the number is a family member. Voice, desk, the
 * WhatsApp agent and the refile script all come through here.
 */

export class FamilyError extends Error {
  constructor(message: string) { super(message); this.name = "FamilyError"; }
}

/** Whitespace and ASCII punctuation, as in name_key() (db/014_family_name_key.sql). */
const WS = /[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+/g;
const EDGES = /^[ !-/:-@[-`{-~]+|[ !-/:-@[-`{-~]+$/g;
const HONORIFIC = /^(mr|mrs|ms|miss|dr|shri|smt|kumari|master|baby)(\. ?| )/;

/**
 * The name as matched, for display and tests. Matching itself uses the SQL
 * name_key() — the one definition — because lower() differs between JS and
 * Postgres on rare letters ("İ").
 */
export const nameKey = (name: string) =>
  name.toLowerCase().replace(WS, " ").replace(EDGES, "").replace(HONORIFIC, "").replace(EDGES, "");

type Member = {
  id: string; name: string | null; consent_status: string;
  is_account_holder: boolean; deleted_at: Date | null;
};

/** Everyone on the number; `match` is whether their name key is `name`'s. */
const members = (db: Db, clinicId: string, phone: string, name: string | null = null) =>
  db<(Member & { match: boolean })[]>`
    select id, name, consent_status, is_account_holder, deleted_at,
           coalesce(name_key = name_key(${name}::text), false) as match
      from patients where clinic_id = ${clinicId} and phone = ${phone}
     order by created_at`;

export async function holderOf(db: Db, clinicId: string, phone: string) {
  const [h] = await db<{ id: string; name: string | null; consent_status: string }[]>`
    select id, name, consent_status from patients
     where clinic_id = ${clinicId} and phone = ${phone} and is_account_holder`;
  return h ?? null;
}

/**
 * The number's holder, created nameless if the number is new. `do nothing`
 * rather than `do update`, so the agent needs no UPDATE grant on identity
 * columns (docs/08).
 */
export async function ensureHolder(db: Db, clinicId: string, phone: string) {
  const [made] = await db<{ id: string; name: string | null; consent_status: string }[]>`
    insert into patients (clinic_id, phone, is_account_holder) values (${clinicId}, ${phone}, true)
    on conflict (clinic_id, phone) where is_account_holder do nothing
    returning id, name, consent_status`;
  if (made) return { ...made, created: true };
  return { ...(await holderOf(db, clinicId, phone))!, created: false };
}

/** Everyone on the number, soft-deleted included, oldest first. */
export async function familyOf(db: Db, clinicId: string, phone: string) {
  return (await members(db, clinicId, phone))
    .map(({ id, name, is_account_holder, deleted_at }) => ({ id, name, is_account_holder, deleted_at }));
}

/**
 * Who on the number a (phone, name) already is — the one rule desk.ts also
 * checks before writing: the patient with that name key; else the number's
 * only patient if they have no name yet (`naming`: they take the name); with
 * no name, the only patient, or FamilyError("name needed"). Undefined: someone new.
 */
export function pickExisting<T extends { name: string | null; match: boolean | null }>(
  all: T[], name: string | null,
): { patient: T; naming: boolean } | undefined {
  const hit = all.find(p => p.match);
  if (hit) return { patient: hit, naming: false };
  if (!name) {
    if (all.length > 1) throw new FamilyError("name needed");
    return all[0] && { patient: all[0], naming: false };
  }
  if (all.length === 1 && all[0].name === null) return { patient: all[0], naming: true };
  return undefined;
}

/**
 * Which patient on `phone` this is, creating them if need be:
 * - nobody on the number → a new holder;
 * - a name → the patient with that name key (soft-deleted too: revived on
 *   consent); else the number's only patient if they have no name yet (they get
 *   it); else a new family member;
 * - no name → the number's only patient, or FamilyError("name needed").
 *
 * `consent` records consent for the resolved patient when they need it, given
 * on their behalf by the holder when they are not the holder.
 *
 * Races (two bookings for the same new name) never throw 23505 — that would
 * abort a caller's transaction — the insert does nothing, or the rename rolls
 * back to its savepoint, and we look again.
 */
export async function resolvePatient(
  db: Db, actor: Actor, clinicId: string,
  input: { phone: string; name?: string | null;
           consent?: { channel: "voice" | "whatsapp" | "desk"; givenBy?: string | null } },
): Promise<{ id: string; created: boolean; isHolder: boolean }> {
  // A name with an empty key ("...") says nothing: treat it as no name.
  let name = input.name?.trim() || null;
  if (name) {
    const [{ k }] = await db<{ k: string | null }[]>`select name_key(${name}::text) as k`;
    if (!k) name = null;
  }

  for (let attempt = 0; attempt < 3; attempt++) {
    const all = await members(db, clinicId, input.phone, name);
    const holder = all.find(p => p.is_account_holder);
    const pick = pickExisting(all, name);
    const naming = pick?.naming ?? false;
    let found: Member | undefined = pick?.patient;
    // A withdrawn record is not reopened, or renamed, without fresh consent.
    if (found?.deleted_at && !input.consent) throw new FamilyError("consent required");
    let created = false;

    if (naming && found) {
      // In a transaction the rename gets a savepoint: a concurrent family member
      // taking this name (23505 on the name index) must not abort the caller's
      // transaction — we look again and find them instead.
      const id = found.id;
      const rename = (q: Db) => q`update patients set name = ${name}
                                   where id = ${id} and name is null returning id`;
      let named;
      try {
        named = "savepoint" in db ? await db.savepoint(rename) : await rename(db);
      } catch (e) {
        if ((e as { code?: string }).code === "23505") continue;
        throw e;
      }
      if (!named.length) continue;          // someone named them first
      await audit(db, actor, "set_patient_name", "patients", found.id);
    } else if (!found && name) {
      const [row] = await db<Member[]>`
        insert into patients (clinic_id, phone, name, is_account_holder)
        values (${clinicId}, ${input.phone}, ${name}, ${!holder})
        on conflict do nothing
        returning id, name, consent_status, is_account_holder, deleted_at`;
      if (!row) continue;                   // a concurrent insert won; look again
      await audit(db, actor, "register_patient", "patients", row.id);
      found = row; created = true;
    } else if (!found) {
      const h = await ensureHolder(db, clinicId, input.phone);
      if (h.created) await audit(db, actor, "register_patient", "patients", h.id);
      found = { ...h, is_account_holder: true, deleted_at: null };
      created = h.created;
    }

    if (!created) await audit(db, actor, "read_patient", "patients", found.id);
    if (input.consent && (found.consent_status !== "granted" || found.deleted_at)) {
      const givenBy = found.is_account_holder ? null : input.consent.givenBy ?? holder?.id ?? null;
      await recordConsent(db, actor, found.id, "granted", input.consent.channel, givenBy);
    }
    return { id: found.id, created, isHolder: found.is_account_holder };
  }
  throw new FamilyError("could not resolve the patient, try again");
}
