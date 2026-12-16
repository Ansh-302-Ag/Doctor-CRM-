/**
 * Patient lookup for the CRM.
 *
 * Every query is scoped by clinic and excludes soft-deleted patients — an id
 * arriving from a URL is not proof of anything (docs/08).
 */
import type { Db } from "./db";
import { audit, type Actor } from "./audit";
import { requirePermission, type Role } from "./rbac";

/**
 * Which patients a signed-in staff member may see. A doctor is limited to his
 * own — people who have an appointment with him here; reception and admin see
 * the whole clinic. Returning null means "the whole clinic".
 */
export const patientScope = (staff: { role: Role; doctorId: string | null }) =>
  staff.role === "doctor" ? staff.doctorId : null;

/** The doctor-scope filter on alias `p`, as a SQL fragment so each query stays one
 *  statement. Empty when the caller sees the whole clinic. */
export const ownedBy = (db: Db, doctorId: string | null | undefined) =>
  doctorId
    ? db`and exists (select 1 from appointments a
                      where a.patient_id = p.id and a.doctor_id = ${doctorId})`
    : db``;

/** Saved lists ("views") over the patient table. Unknown names are ignored. */
export const PATIENT_LISTS = ["consent-pending", "upcoming", "recall", "on-medication", "ai-booked"] as const;
export type PatientList = (typeof PATIENT_LISTS)[number];
export const isPatientList = (s: unknown): s is PatientList =>
  (PATIENT_LISTS as readonly unknown[]).includes(s);

/** A patient is due for recall once his last visit is this many days old. */
export const RECALL_AFTER_DAYS = 180;

/** The saved-list filter on alias `p`, as a SQL fragment like `ownedBy`.
 *  Empty for no list or a name we do not know. */
export const inList = (db: Db, list: string | null | undefined) => {
  switch (isPatientList(list) ? list : null) {
    case "consent-pending":
      return db`and p.consent_status = 'pending'`;
    case "upcoming":
      return db`and exists (select 1 from appointments a
                             where a.patient_id = p.id and a.status = 'booked' and a.starts_at > now())`;
    case "recall":
      // The latest appointment of any kind being that old also rules out
      // anything booked in the future.
      return db`and exists (select 1 from appointments a
                             where a.patient_id = p.id and a.status = 'completed')
                and (select max(a.starts_at) from appointments a where a.patient_id = p.id)
                    < now() - make_interval(days => ${RECALL_AFTER_DAYS})`;
    case "on-medication":
      return db`and exists (select 1 from prescriptions r
                             where r.patient_id = p.id and r.status = 'active')`;
    case "ai-booked":
      return db`and exists (select 1 from appointments a
                             where a.patient_id = p.id and a.created_by = 'agent')`;
    default:
      return db``;
  }
};

export type PatientSummary = {
  id: string; name: string | null; phone: string;
  consent_status: "pending" | "granted" | "withdrawn";
  next_appointment: Date | null; active_prescriptions: number;
};

export async function relatedPatients(
  db: Db, actor: Actor, role: Role, clinicId: string, id: string, doctorId: string | null,
) {
  requirePermission(role, "patients:read");
  if (role === "doctor" && !doctorId) return [];
  const rows = await db<{ id: string; name: string | null }[]>`
    select p.id, p.name from patients p
      where p.clinic_id = ${clinicId} and p.id <> ${id} and p.deleted_at is null
        and p.phone = (select p.phone from patients p where p.id = ${id}
          and p.clinic_id = ${clinicId} and p.deleted_at is null ${ownedBy(db, doctorId)})
        ${ownedBy(db, doctorId)} order by p.name, p.id`;
  for (const row of rows) await audit(db, actor, "read_patient", "patients", row.id);
  return rows;
}

export async function searchPatients(
  db: Db, actor: Actor, role: Role, clinicId: string, query: string,
  doctorId?: string | null, list?: string | null,
): Promise<PatientSummary[]> {
  requirePermission(role, "patients:read");
  const q = query.trim();
  const like = `%${q}%`;
  // Phones are typed as "+91 90000-00001", "090000 00001" or bare: compare the
  // last 10 digits only. Fewer than 4 digits would match half the clinic.
  // A partial number keeps its prefix ("098765", "+91 98765"), which the last-10
  // rule cannot drop, so also try it without a trunk 0 or a 91 country code.
  // "91…" can also start a real mobile, so that is an extra try, not a rewrite.
  const digits = q.replace(/\D/g, "");
  const byDigits = digits.length >= 4;
  const bare = digits.replace(/^0+/, "");
  const tails = [...new Set([digits, bare, bare.replace(/^91/, "")])]
    .filter(t => t.length >= 4).map(t => t.slice(-10));
  // Digits only, so safe inside a regex.
  const tailPattern = `(${tails.join("|") || "$^"})`;

  // The audit row does not depend on what the search returns, so it goes out
  // with the read instead of after it — one round trip to Neon rather than two.
  // `db` may be a transaction handle; postgres.js pipelines concurrent queries
  // down the one connection, so both still land inside that transaction.
  const [rows] = await Promise.all([
    db<PatientSummary[]>`
      select p.id, p.name, p.phone, p.consent_status,
             (select min(a.starts_at) from appointments a
               where a.patient_id = p.id and a.status = 'booked' and a.starts_at > now()
             ) as next_appointment,
             (select count(*) from prescriptions r
               where r.patient_id = p.id and r.status = 'active'
             )::int as active_prescriptions
        from patients p
       where p.clinic_id = ${clinicId} and p.deleted_at is null
         and (${q === ""} or p.name ilike ${like} or p.phone ilike ${like}
              or (${byDigits} and right(regexp_replace(p.phone, '[^0-9]', '', 'g'), 10) ~ ${tailPattern}))
         ${ownedBy(db, doctorId)}
         ${inList(db, list)}
       order by p.name nulls last, p.created_at desc
       limit 100`,
    audit(db, actor, "search_patients", "patients", null),
  ]);
  return rows;
}

export async function getPatient(
  db: Db, actor: Actor, role: Role, clinicId: string, patientId: string,
  doctorId?: string | null,
): Promise<PatientSummary | null> {
  requirePermission(role, "patients:read");
  // Same as above: read and audit go out together. The audit row is written
  // whether or not the id resolves — an attempt to open a record that is not
  // this clinic's is exactly the thing an audit trail exists to record.
  const [[row]] = await Promise.all([
    db<PatientSummary[]>`
      select p.id, p.name, p.phone, p.consent_status,
             (select min(a.starts_at) from appointments a
               where a.patient_id = p.id and a.status = 'booked' and a.starts_at > now()
             ) as next_appointment,
             (select count(*) from prescriptions r
               where r.patient_id = p.id and r.status = 'active'
             )::int as active_prescriptions
        from patients p
       where p.id = ${patientId} and p.clinic_id = ${clinicId} and p.deleted_at is null
         ${ownedBy(db, doctorId)}`,
    audit(db, actor, "read_patient", "patients", patientId),
  ]);
  return row ?? null;
}

/** Record a name the patient gave us. Never blanks out one we already have. */
export async function setPatientName(
  db: Db, actor: Actor, patientId: string, name: string,
): Promise<void> {
  const trimmed = name.trim();
  if (!trimmed) return;
  await db`update patients set name = ${trimmed} where id = ${patientId}`;
  await audit(db, actor, "set_patient_name", "patients", patientId);
}
