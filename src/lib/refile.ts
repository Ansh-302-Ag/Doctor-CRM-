import { audit, type Actor } from "./audit";
import type { Pool } from "./db";
import { resolvePatient } from "./family";
import { requirePermission, type Role } from "./rbac";

// Operator-only correction for a verified voice booking. A name cannot move
// a visit to another number or clinic. Clinical records are never refiled.
export async function refileAppointment(
  pool: Pool, actor: Actor, role: Role, clinicId: string,
  appointmentId: string, name: string, apply = false,
) {
  requirePermission(role, "patients:merge");
  return pool.begin(async tx => {
    const [row] = await tx`
      select p.id, p.phone, p.name, p.name_key = name_key(${name}) as same,
             name_key(${name}) as wanted
        from appointments a join patients p on p.id = a.patient_id
       where a.id = ${appointmentId} and a.clinic_id = ${clinicId} and p.clinic_id = a.clinic_id
         and p.deleted_at is null and a.created_by = 'agent' for update of a, p`;
    if (!row || !row.wanted || name.length > 80) throw new Error("Check the booking and patient name");
    const preview = { from: row.name, to: name, changed: false };
    if (!apply || row.same) return preview;
    const target = await resolvePatient(tx, actor, clinicId, { phone: row.phone, name, consent: { channel: "voice" } });
    await tx`update appointments set patient_id = ${target.id}, updated_at = now() where id = ${appointmentId}`;
    await tx`update reminders set patient_id = ${target.id}
             where type = 'appointment' and related_id = ${appointmentId} and patient_id = ${row.id}`;
    await audit(tx, actor, "refile_appointment", "appointments", appointmentId);
    return { ...preview, changed: true };
  });
}
