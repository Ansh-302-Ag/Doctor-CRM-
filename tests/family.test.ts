import test, { before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { db, agentDb, reset, seed, closeAll, type Fixture } from "./helpers";
import { nameKey, resolvePatient, holderOf, ensureHolder, familyOf, FamilyError } from "../src/lib/family";
import { withdrawFamily } from "../src/lib/consent";

let f: Fixture;
const desk = () => ({ kind: "staff" as const, id: f.receptionistId });
const AGENT = { kind: "agent" as const };
// The seed's Asha: +919000000001, consent granted, account holder.
const ASHA = "+919000000001";
/** The patient-table audit actions recorded against one patient, sorted. */
const audits = async (id: string) =>
  (await db<{ action: string }[]>`select action from audit_log
    where target_id = ${id} and target_table = 'patients' and action not like 'consent_%'
    order by action`).map(a => a.action);

before(async () => { await reset(); });
beforeEach(async () => { await reset(); f = await seed(); });
after(closeAll);

const NAMES: [string, string][] = [
  ["Deepak Das", "deepak das"],
  ["  DEEPAK   das ", "deepak das"],
  ["Mr. Deepak Das", "deepak das"],
  ["mr deepak das.", "deepak das"],
  ["Dr.Rao", "rao"],
  ["Smt Kiran Rao", "kiran rao"],
  ["Shri. Ram", "ram"],
  ["Mrs Sharma", "sharma"],
  ["Baby", "baby"],              // a name that is only an honorific word stays a name
  ["Master Sparsh!", "sparsh"],
  ["(Asha)", "asha"],
  ["आशा राव", "आशा राव"],
  ["Mr.", "mr"],                  // punctuation goes first, so a bare title is kept
  ["Dr. (Rao)", "rao"],           // ends trimmed again after the honorific
  ["\u00a0Asha\u00a0 Rani\u00a0", "asha rani"],
  ["\ufeffAsha", "asha"],
  ["Shri\u00a0Ram", "ram"],
  ["श्री राम", "श्री राम"],
  ["...", ""],
  [" - ", ""],
];

test("nameKey ignores case, spacing, surrounding punctuation and one honorific", () => {
  for (const [input, key] of NAMES) assert.equal(nameKey(input), key, input);
});

test("the SQL name_key() and its generated column agree with nameKey", async () => {
  for (const [i, [input, key]] of NAMES.entries()) {
    const [fn] = await db<{ k: string | null }[]>`select name_key(${input}::text) as k`;
    assert.equal(fn.k ?? "", key, input);
    const [p] = await db<{ name_key: string | null }[]>`
      insert into patients (clinic_id, name, phone)
      values (${f.clinicId}, ${input}, ${`+9180000000${String(i).padStart(2, "0")}`})
      returning name_key`;
    assert.equal(p.name_key ?? "", nameKey(input), input);
  }
});

test("a returning patient whose name lowercases differently in JS is found again", async () => {
  for (const name of ["İpek", "\ufeffİpek"]) {
    const a = await resolvePatient(db, AGENT, f.clinicId, { phone: ASHA, name });
    const b = await resolvePatient(db, AGENT, f.clinicId, { phone: ASHA, name: "İPEK" });
    assert.equal(a.id, b.id, JSON.stringify(name));
  }
});

test("a name with an empty key is no name", async () => {
  const r = await resolvePatient(db, AGENT, f.clinicId, { phone: ASHA, name: "..." });
  assert.equal(r.id, f.patientId);
  await resolvePatient(db, AGENT, f.clinicId, { phone: ASHA, name: "Sparsh" });
  await assert.rejects(resolvePatient(db, AGENT, f.clinicId, { phone: ASHA, name: " - " }), FamilyError);
  const fam = await familyOf(db, f.clinicId, ASHA);
  assert.equal(fam.length, 2);
});

test("a nameless holder with family members is never renamed", async () => {
  const h = await ensureHolder(agentDb, f.clinicId, "+919555555555");
  await db`insert into patients (clinic_id, phone, name) values (${f.clinicId}, '+919555555555', 'Sparsh')`;
  const r = await resolvePatient(db, AGENT, f.clinicId, { phone: "+919555555555", name: "Deepak" });
  assert.notEqual(r.id, h.id);
  assert.equal(r.isHolder, false);
  const [p] = await db`select name from patients where id = ${h.id}`;
  assert.equal(p.name, null);
});

test("a withdrawn nameless only patient is not named without consent", async () => {
  const h = await ensureHolder(agentDb, f.clinicId, "+919666666666");
  await db`update patients set deleted_at = now(), consent_status = 'withdrawn' where id = ${h.id}`;
  await assert.rejects(
    resolvePatient(db, AGENT, f.clinicId, { phone: "+919666666666", name: "Deepak" }), FamilyError);
  const [p] = await db`select name from patients where id = ${h.id}`;
  assert.equal(p.name, null);
});

test("first contact on a number creates its account holder", async () => {
  const r = await resolvePatient(db, desk(), f.clinicId,
    { phone: "+919111111111", name: "Deepak Das", consent: { channel: "desk" } });
  assert.deepEqual({ created: r.created, isHolder: r.isHolder }, { created: true, isHolder: true });
  const [p] = await db`select name, is_account_holder, consent_status from patients where id = ${r.id}`;
  assert.deepEqual({ ...p }, { name: "Deepak Das", is_account_holder: true, consent_status: "granted" });
  const [c] = await db`select channel, given_by_patient_id from consent_log where patient_id = ${r.id}`;
  assert.deepEqual({ ...c }, { channel: "desk", given_by_patient_id: null });
  assert.equal((await holderOf(db, f.clinicId, "+919111111111"))?.id, r.id);
  const [a] = await db`select 1 from audit_log where action = 'register_patient' and target_id = ${r.id}`;
  assert.ok(a);
});

test("the same name in another spelling finds the same patient", async () => {
  const r = await resolvePatient(db, desk(), f.clinicId, { phone: ASHA, name: "  MRS. asha " });
  assert.deepEqual(r, { id: f.patientId, created: false, isHolder: true });
  const [a] = await db`select 1 from audit_log where action = 'read_patient' and target_id = ${f.patientId}`;
  assert.ok(a);
});

test("a new name on a known number is a family member, consented on their behalf", async () => {
  const r = await resolvePatient(db, AGENT, f.clinicId,
    { phone: ASHA, name: "Sparsh Das", consent: { channel: "voice" } });
  assert.deepEqual({ created: r.created, isHolder: r.isHolder }, { created: true, isHolder: false });
  assert.notEqual(r.id, f.patientId);
  const [c] = await db`select channel, given_by_patient_id from consent_log where patient_id = ${r.id}`;
  assert.deepEqual({ ...c }, { channel: "voice", given_by_patient_id: f.patientId });
  assert.deepEqual(await audits(r.id), ["register_patient"]);
  const fam = await familyOf(db, f.clinicId, ASHA);
  assert.deepEqual(fam.map(p => [p.name, p.is_account_holder]).sort(),
    [["Asha", true], ["Sparsh Das", false]]);
  // Asha is untouched.
  const [asha] = await db`select name from patients where id = ${f.patientId}`;
  assert.equal(asha.name, "Asha");
});

test("a nameless only patient gets the name", async () => {
  const h = await ensureHolder(agentDb, f.clinicId, "+919222222222");
  assert.equal(h.created, true);
  const r = await resolvePatient(db, AGENT, f.clinicId, { phone: "+919222222222", name: "Deepak" });
  assert.deepEqual(r, { id: h.id, created: false, isHolder: true });
  const [p] = await db`select name from patients where id = ${h.id}`;
  assert.equal(p.name, "Deepak");
  assert.deepEqual(await audits(h.id), ["read_patient", "set_patient_name"]);
  assert.equal((await ensureHolder(agentDb, f.clinicId, "+919222222222")).created, false);
});

test("no name: one patient is them; several needs a name", async () => {
  assert.equal((await resolvePatient(db, AGENT, f.clinicId, { phone: ASHA })).id, f.patientId);
  await resolvePatient(db, AGENT, f.clinicId, { phone: ASHA, name: "Sparsh" });
  await assert.rejects(resolvePatient(db, AGENT, f.clinicId, { phone: ASHA }), FamilyError);
});

test("a soft-deleted family member by that name is revived with fresh consent", async () => {
  const m = await resolvePatient(db, AGENT, f.clinicId,
    { phone: ASHA, name: "Sparsh", consent: { channel: "voice" } });
  await db`update patients set deleted_at = now(), consent_status = 'withdrawn' where id = ${m.id}`;
  await assert.rejects(resolvePatient(db, AGENT, f.clinicId, { phone: ASHA, name: "sparsh" }), FamilyError);
  const r = await resolvePatient(db, AGENT, f.clinicId,
    { phone: ASHA, name: "sparsh", consent: { channel: "whatsapp" } });
  assert.deepEqual(r, { id: m.id, created: false, isHolder: false });
  assert.ok((await audits(m.id)).includes("read_patient"));
  const [p] = await db`select deleted_at, consent_status from patients where id = ${m.id}`;
  assert.deepEqual({ ...p }, { deleted_at: null, consent_status: "granted" });
  const [c] = await db`select given_by_patient_id from consent_log
                        where patient_id = ${m.id} order by created_at desc limit 1`;
  assert.equal(c.given_by_patient_id, f.patientId);
});

test("two simultaneous bookings for the same new name make one patient", async () => {
  const rs = await Promise.all([1, 2, 3].map(() =>
    resolvePatient(agentDb, AGENT, f.clinicId,
      { phone: ASHA, name: "Kiran Rao", consent: { channel: "voice" } })));
  assert.equal(new Set(rs.map(r => r.id)).size, 1);
  const [n] = await db<{ n: number }[]>`
    select count(*)::int as n from patients where clinic_id = ${f.clinicId} and phone = ${ASHA}`;
  assert.equal(n.n, 2);
});

test("simultaneous bookings, each in its own transaction, make one patient", async () => {
  const rs = await Promise.all([1, 2, 3].map(() =>
    agentDb.begin(tx => resolvePatient(tx, AGENT, f.clinicId,
      { phone: ASHA, name: "Kiran Rao", consent: { channel: "voice" } }))));
  assert.equal(new Set(rs.map(r => r.id)).size, 1);
  const [n] = await db<{ n: number }[]>`
    select count(*)::int as n from patients where clinic_id = ${f.clinicId} and phone = ${ASHA}`;
  assert.equal(n.n, 2);
});

test("two simultaneous first contacts with different names make one holder", async () => {
  const rs = await Promise.all(["Deepak", "Sparsh"].map(name =>
    resolvePatient(agentDb, AGENT, f.clinicId, { phone: "+919333333333", name })));
  assert.equal(rs.filter(r => r.isHolder).length, 1);
  assert.equal(new Set(rs.map(r => r.id)).size, 2);
});

test("resolvePatient works inside a transaction", async () => {
  const r = await db.begin(tx => resolvePatient(tx, AGENT, f.clinicId,
    { phone: ASHA, name: "Deepak", consent: { channel: "voice" } }));
  assert.equal(r.created, true);
});

test("withdrawFamily soft-deletes everyone on the number", async () => {
  const [twin] = await db<{ id: string }[]>`
    insert into patients (clinic_id, phone, name, is_account_holder)
    values (${f.otherClinicId}, ${ASHA}, 'Asha', true) returning id`;
  await resolvePatient(db, AGENT, f.clinicId, { phone: ASHA, name: "Sparsh", consent: { channel: "voice" } });
  await db.begin(tx => withdrawFamily(tx, AGENT, f.clinicId, ASHA));
  const fam = await familyOf(db, f.clinicId, ASHA);
  assert.equal(fam.length, 2);
  assert.ok(fam.every(p => p.deleted_at !== null));
  // Bilal, on another number, is untouched.
  const [b] = await db`select deleted_at from patients where id = ${f.otherPatientId}`;
  assert.equal(b.deleted_at, null);
  // So is the same number in another clinic.
  const [other] = await db`select deleted_at from patients where id = ${twin.id}`;
  assert.equal(other.deleted_at, null);
});

test("the agent role can insert a holder", async () => {
  const h = await ensureHolder(agentDb, f.clinicId, "+919444444444");
  const [p] = await db`select is_account_holder from patients where id = ${h.id}`;
  assert.equal(p.is_account_holder, true);
});

test("a rename that collides with a family member made meanwhile finds them, transaction intact", async () => {
  await db`update patients set name = null where id = ${f.patientId}`;
  // Hold writes to patients (reads still pass) so the rename waits; meanwhile
  // another desk adds "Deepak" to the number and commits.
  let locked!: () => void, release!: () => void;
  const isLocked = new Promise<void>(r => (locked = r));
  const held = new Promise<void>(r => (release = r));
  let deepak = "";
  const other = db.begin(async tx => {
    await tx`lock table patients in exclusive mode`;
    locked();
    await held;
    [{ id: deepak }] = await tx<{ id: string }[]>`
      insert into patients (clinic_id, phone, name) values (${f.clinicId}, ${ASHA}, 'Deepak') returning id`;
  });
  await isLocked;
  const resolving = db.begin(tx => resolvePatient(tx, desk(), f.clinicId,
    { phone: ASHA, name: "Deepak", consent: { channel: "desk" } }));
  try {
    for (let i = 0; ; i++) {
      const [{ n }] = await db<{ n: number }[]>`
        select count(*)::int as n from pg_locks where relation = 'patients'::regclass and not granted`;
      if (n === 1) break;
      assert.ok(i < 200, "the rename should wait on the lock");
      await new Promise(r => setTimeout(r, 50));
    }
  } finally {
    release();
  }
  await other;
  const r = await resolving;
  assert.deepEqual(r, { id: deepak, created: false, isHolder: false });
  const [asha] = await db`select name from patients where id = ${f.patientId}`;
  assert.equal(asha.name, null);
});
