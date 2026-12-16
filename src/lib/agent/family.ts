import type { Db } from "../db";
import { audit } from "../audit";
import { nameKey } from "../family";
import { requirePermission } from "../rbac";

export type Action = "cancel" | "reschedule" | "check_prescription_record";
export type Choice = { action: Action; ids: string[]; day?: string };
type Visit = {
  id: string; patient_id: string; name: string | null;
  doctor_id: string; doctor_name: string; starts_at: Date;
};
type Patient = { id: string; name: string | null };

// The list is re-read after a selection. A deleted, withdrawn or moved record
// must never cause the next row to be selected in its place.
export async function familyVisits(db: Db, clinic: string, phone: string, now: Date) {
  requirePermission("agent", "appointments:read");
  const rows = await db<Visit[]>`
    select a.id, p.id as patient_id, p.name, a.doctor_id, d.name as doctor_name, a.starts_at
    from patients p join appointments a on a.patient_id = p.id and a.clinic_id = p.clinic_id
    join doctors d on d.id = a.doctor_id
    where p.clinic_id = ${clinic} and p.phone = ${phone} and p.deleted_at is null
      and p.consent_status = 'granted' and a.status = 'booked' and a.starts_at > ${now}
    order by a.starts_at, a.id`;
  for (const id of new Set(rows.map(row => row.patient_id))) {
    await audit(db, { kind: "agent" }, "read_appointments", "patients", id);
  }
  return rows;
}

export async function familyRecords(db: Db, clinic: string, phone: string) {
  requirePermission("agent", "prescriptions:read");
  const rows = await db<Patient[]>`
    select p.id, p.name from patients p
    where p.clinic_id = ${clinic} and p.phone = ${phone} and p.deleted_at is null
      and p.consent_status = 'granted' and exists (
        select 1 from prescriptions r where r.patient_id = p.id and r.status = 'active')
    order by p.created_at, p.id`;
  for (const row of rows) await audit(db, { kind: "agent" }, "read_prescriptions", "patients", row.id);
  return rows;
}

export function choose<T extends Patient>(rows: T[], choice: Choice | undefined, input: string) {
  if (!choice) return rows.length === 1 ? rows[0] : undefined;
  if (choice.ids.length !== rows.length || rows.some((r, i) => r.id !== choice.ids[i])) return;
  if (/^[1-9]\d*$/.test(input.trim())) return rows[Number(input) - 1];
  const key = nameKey(input);
  const matches = rows.filter(row => row.name && nameKey(row.name) === key);
  return matches.length === 1 ? matches[0] : undefined;
}
