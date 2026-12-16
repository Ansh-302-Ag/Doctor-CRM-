import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { handleInbound } from "../src/lib/agent";
import { mergePatients } from "../src/lib/merge";
import { relatedPatients } from "../src/lib/patients";
import { refileAppointment } from "../src/lib/refile";
import { db, agentDb, closeAll, reset, seed, futureSlot, localDay, type Fixture } from "./helpers";
import { scripted } from "./stub-classifier";

let f: Fixture;
let sequence = 0;
const phone = "+919000000001";
const desk = () => ({ kind: "staff" as const, id: f.receptionistId });
beforeEach(async () => { await reset(); f = await seed(); });
after(closeAll);

async function say(body: string) {
  const result = await handleInbound(agentDb, {
    clinicId: f.clinicId, phone, body, providerMessageId: "family-" + sequence++,
  }, new Date(), async input => {
    const parsed = await scripted(input);
    if (input.step === "awaiting_patient" && body === "Ravi") {
      return { ...parsed, intent: "provide_name", name: body };
    }
    return parsed;
  });
  assert.ok(result);
  return result.text;
}

async function addMember() {
  const [row] = await db`insert into patients (clinic_id, phone, name, consent_status, consent_recorded_at)
    values (${f.clinicId}, ${phone}, 'Ravi', 'granted', now()) returning id`;
  return row.id as string;
}

async function visit(id: string, hour: number) {
  const at = futureSlot(hour);
  const [row] = await db`insert into appointments (clinic_id, doctor_id, patient_id, starts_at, ends_at, created_by)
    values (${f.clinicId}, ${f.doctorId}, ${id}, ${at}, ${new Date(+at + 1800000)}, 'agent') returning id`;
  return row.id as string;
}

test("refiling previews without changes, moves reminders and is idempotent", async () => {
  const id = await visit(f.patientId, 10);
  await db`insert into reminders (patient_id, type, related_id, send_at)
    values (${f.patientId}, 'appointment', ${id}, now())`;
  const refile = (apply = false) => refileAppointment(db, desk(), "receptionist", f.clinicId, id, "Ravi", apply);
  assert.equal((await refile()).changed, false);
  assert.equal((await db`select 1 from patients where phone = ${phone}`).length, 1);
  assert.equal((await refile(true)).changed, true);
  assert.equal((await refile(true)).changed, false);
  const [row] = await db`select p.name from appointments a join patients p on p.id = a.patient_id
    join reminders r on r.patient_id = p.id where a.id = ${id}`;
  assert.equal(row.name, "Ravi");
});

test("a new family booking uses the named patient and records who consented", async () => {
  await say("book Dr Rao " + localDay(futureSlot(10)));
  assert.match(await say("1"), /Is this for Asha/);
  assert.match(await say("Ravi"), /Ravi, you are booked/);
  const [row] = await db`select p.name, c.given_by_patient_id from appointments a
    join patients p on p.id = a.patient_id join consent_log c on c.patient_id = p.id`;
  assert.equal(row.name, "Ravi");
  assert.equal(row.given_by_patient_id, f.patientId);
  assert.match(await say("when is my next appointment"), /Ravi/);
  assert.match(await say("cancel"), /Cancelled: Ravi/);
});

for (const reply of ["2", "Ravi"]) {
  test("select a family appointment by " + reply, async () => {
    await visit(f.patientId, 10);
    const id = await visit(await addMember(), 11);
    assert.match(await say("cancel"), /1\. Asha[\s\S]*2\. Ravi/);
    assert.match(await say(reply), /Cancelled: Ravi/);
    assert.equal((await db`select status from appointments where id = ${id}`)[0].status, "cancelled");
  });
}

test("a stale list cannot cancel the wrong visit", async () => {
  const first = await visit(f.patientId, 10);
  await visit(await addMember(), 11);
  await say("cancel");
  await db`update appointments set status = 'cancelled' where id = ${first}`;
  assert.match(await say("1"), /Which appointment/);
  assert.equal((await db`select 1 from appointments where status = 'booked'`).length, 1);
});

test("a reschedule retains the member, then DELETE covers only this number", async () => {
  const member = await addMember();
  await visit(member, 10);
  await say("move to " + localDay(futureSlot(11, 6)));
  assert.match(await say("1"), /Ravi, you are booked/);
  assert.equal((await db`select patient_id from appointments where status = 'booked'`)[0].patient_id, member);
  await say("DELETE");
  assert.equal((await db`select id from patients where deleted_at is not null`).length, 2);
  assert.equal((await db`select id from appointments where status = 'booked'`).length, 0);
});

test("the record picker issues only one link for the chosen member", async () => {
  const member = await addMember();
  for (const id of [member, f.patientId]) {
    await db`insert into prescriptions (patient_id, doctor_id, drug_name, dosage, created_by)
      values (${id}, ${f.doctorId}, 'Example', 'Example', ${f.doctorUserId})`;
  }
  assert.match(await say("my prescription"), /Whose record/);
  assert.match(await say("Ravi"), /Ravi.*\/r\//);
  assert.deepEqual((await db`select patient_id from record_links`).map(r => r.patient_id), [member]);
});

test("merge on one number keeps the conversation and promotes the surviving member", async () => {
  const member = await addMember();
  await mergePatients(db, desk(), "receptionist", f.clinicId, member, f.patientId);
  await say("when is my next appointment");
  const [r] = await db`select p.is_account_holder, c.id from patients p
    join conversations c on c.patient_id = p.id where p.id = ${member}`;
  assert.equal(r.is_account_holder, true);
  assert.equal(r.id, f.conversationId);
});

test("merging across numbers promotes a remaining member and preserves doctor scope", async () => {
  const member = await addMember();
  await visit(f.patientId, 10);
  assert.equal((await relatedPatients(db, desk(), "receptionist", f.clinicId, f.patientId, null)).length, 1);
  assert.equal((await relatedPatients(db, { kind: "staff", id: f.doctorUserId },
    "doctor", f.clinicId, f.patientId, f.doctorId)).length, 0);
  await mergePatients(db, desk(), "receptionist", f.clinicId, f.otherPatientId, f.patientId);
  assert.equal((await db`select is_account_holder from patients where id = ${member}`)[0].is_account_holder, true);
});
