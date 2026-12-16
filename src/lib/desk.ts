/**
 * Front-desk actions: register a walk-in, mark an arrival, record the outcome.
 *
 * Arrival is `arrived_at` on a still-`booked` appointment; the outcome moves it
 * to `completed` or `no_show`, after which it is no longer the desk's to change.
 */
import type { Db } from "./db";
import { audit, type Actor } from "./audit";
import { BookingError } from "./booking";
import { ConsentRequired } from "./consent";
import { FamilyError, pickExisting, resolvePatient } from "./family";
import { Forbidden, requirePermission, type Role } from "./rbac";
import { cancelReminders } from "./reminders";
import { normalisePhone, VoiceInputError } from "./voice";

export class DeskError extends Error {
  constructor(message: string) { super(message); this.name = "DeskError"; }
}

/** The message a desk screen shows for a refused action, or null for a real
 *  fault the caller should rethrow (production hides thrown messages). */
export function refusal(e: unknown): string | null {
  if (e instanceof DeskError) {
    return e.message === "not_active" ? "that appointment is no longer active" : e.message;
  }
  if (e instanceof BookingError || e instanceof Forbidden || e instanceof ConsentRequired) {
    return e.message;
  }
  return null;
}

/** Ids posted from forms or URLs: Postgres throws on a malformed uuid. */
export const isId = (s: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

export async function registerPatient(
  db: Db, actor: Actor, role: Role, clinicId: string,
  input: { name: string; phone: string; consent: boolean },
  doctorId?: string | null,
): Promise<{ id: string; existing: boolean }> {
  requirePermission(role, "patients:write");
  let phone: string;
  try { phone = normalisePhone(input.phone); } catch (e) {
    if (e instanceof VoiceInputError) throw new DeskError("invalid phone number");
    throw e;
  }

  const name = input.name.trim();
  const [{ k }] = await db<{ k: string | null }[]>`select name_key(${name}::text) as k`;
  if (!k) throw new DeskError("name required");

  // Identity is (phone, name): who resolvePatient will pick (family.ts),
  // checked here so a refusal below writes nothing. No pick: someone new.
  const family = await db<{ id: string; name: string | null; match: boolean | null }[]>`
    select id, name, name_key = name_key(${name}::text) as match
      from patients where clinic_id = ${clinicId} and phone = ${phone}`;
  const known = pickExisting(family, name)?.patient;
  // A doctor only learns of, or acts on, a record he has an appointment on.
  // ponytail: checked before resolvePatient, so a same-name record another desk
  // creates in between opens unchecked — it is brand new, nothing to leak.
  if (known && doctorId) {
    const [mine] = await db`
      select 1 from appointments where patient_id = ${known.id} and doctor_id = ${doctorId} limit 1`;
    if (!mine) throw new DeskError("patient not found");
  }
  if (!known && !input.consent) throw new DeskError("consent required");

  // A known patient opens unchanged — unless they had withdrawn or never
  // agreed and now agree at the desk (revived, as WhatsApp re-consent does).
  try {
    const r = await resolvePatient(db, actor, clinicId,
      { phone, name, consent: input.consent ? { channel: "desk" } : undefined });
    return { id: r.id, existing: !r.created };
  } catch (e) {
    if (e instanceof FamilyError) throw new DeskError(e.message);
    throw e;
  }
}

/** The appointment, if it is still `booked`, in this clinic and (for a doctor) his. */
async function activeAppointment(
  db: Db, clinicId: string, appointmentId: string, doctorId?: string | null,
) {
  const [a] = await db<{ starts_at: Date; doctor_id: string }[]>`
    select starts_at, doctor_id from appointments
     where id = ${appointmentId} and clinic_id = ${clinicId} and status = 'booked'`;
  if (!a) throw new DeskError("not_active");
  if (doctorId && a.doctor_id !== doctorId) throw new DeskError("not your appointment");
  return a;
}

/** The check above can race another desk; repeat it in the write itself. */
const stillBooked = (rows: readonly unknown[]) => {
  if (rows.length === 0) throw new DeskError("not_active");
};

export async function markArrived(
  db: Db, actor: Actor, role: Role, clinicId: string, appointmentId: string,
  doctorId?: string | null,
): Promise<void> {
  requirePermission(role, "appointments:write");
  await activeAppointment(db, clinicId, appointmentId, doctorId);
  stillBooked(await db`update appointments set arrived_at = now(), updated_at = now()
                        where id = ${appointmentId} and status = 'booked' returning id`);
  await audit(db, actor, "mark_arrived", "appointments", appointmentId);
}

export async function setOutcome(
  db: Db, actor: Actor, role: Role, clinicId: string, appointmentId: string,
  outcome: "completed" | "no_show", doctorId?: string | null,
): Promise<void> {
  requirePermission(role, "appointments:write");
  const a = await activeAppointment(db, clinicId, appointmentId, doctorId);
  // A patient seen early is completed; one who has not missed anything yet is not a no-show.
  if (outcome === "no_show" && a.starts_at.getTime() > Date.now()) {
    throw new DeskError("not started yet");
  }
  stillBooked(await db`
    update appointments set status = ${outcome}::appointment_status, updated_at = now()
     where id = ${appointmentId} and status = 'booked' returning id`);
  await cancelReminders(db, appointmentId);
  await audit(db, actor, `appointment_${outcome}`, "appointments", appointmentId);
}
