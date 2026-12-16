/**
 * End-to-end conversation behaviour (docs/05 flows, docs/08 failure modes).
 * These run the real handler against the real database.
 */
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { db, reset, seed, closeAll, futureSlot, localDay, type Fixture } from "./helpers";
import { handleInbound, pickOffered } from "../src/lib/agent";
import { CONSENT_NOTICE, introduction, isAffirmative } from "../src/lib/consent";
import { scripted, stub } from "./stub-classifier";
import { ClassifierUnavailable } from "../src/lib/agent/intent";
import { templates } from "../src/lib/agent/screen";
import { OPEN_HOUR, CLOSE_HOUR } from "../src/lib/booking";

/** Same rendering the agent uses, so the assertion tracks the real schedule. */
const hour12 = (h: number) => `${((h + 11) % 12) + 1}${h < 12 ? "am" : "pm"}`;

let f: Fixture;
let seq = 0;

beforeEach(async () => { await reset(); f = await seed(); seq = 0; });
after(closeAll);

/** Send a message as the consenting patient seeded above. */
const say = (body: string, opts: { phone?: string; id?: string; now?: Date } = {}) =>
  handleInbound(db, {
    clinicId: f.clinicId,
    phone: opts.phone ?? "+919000000001",
    body,
    providerMessageId: opts.id ?? `wamid.${++seq}`,
  }, opts.now ?? new Date(), scripted);

const escalations = () =>
  db<{ reason: string; priority: string; status: string }[]>`
    select reason, priority, status from escalations order by created_at`;

test("happy path: book an appointment end to end", async () => {
  const a = await say("Hi, I need an appointment with Dr. Rao");
  assert.match(a!.text, /what day/i);

  const b = await say("tomorrow");
  assert.match(b!.text, /these times are free/i);

  // The offer is numbered, not bulleted: "the 3rd one" then refers to something
  // written down rather than something the model has to count.
  const offered = b!.text.match(/^\d+\. .+$/gm)!;
  assert.ok(offered.length > 0);
  assert.match(offered[0], /^1\. /);

  const firstTime = offered[0].match(/(\d{1,2}:\d{2})/)![1];
  assert.match((await say(`${firstTime} works`))!.text, /Is this for Asha/);
  const c = await say("yes");
  assert.match(c!.text, /you are booked/i);
  assert.equal(c!.escalated, false);

  const rows = await db`select status, created_by from appointments`;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "booked");
  assert.equal(rows[0].created_by, "agent");
  assert.equal((await escalations()).length, 0);
});

test("a clinical question escalates and books nothing", async () => {
  const r = await say("I'm on the antibiotics Dr Rao gave me, can I take paracetamol too?");
  assert.equal(r!.escalated, true);
  assert.match(r!.text, /not able to answer medical questions/i);

  const e = await escalations();
  assert.equal(e.length, 1);
  assert.equal(e[0].priority, "normal");
  assert.equal(e[0].status, "open");

  assert.equal((await db`select id from appointments`).length, 0);
});

test("the reply to a clinical question contains no clinical content", async () => {
  const r = await say("can I take ibuprofen with amoxicillin");
  // It must not name a drug, a dose, or a yes/no. It routes, it does not answer.
  assert.doesNotMatch(r!.text, /\b(yes|no|safe|unsafe|avoid|take it|do not take|mg)\b/i);
});

test("an emergency gets the templated response and a priority escalation", async () => {
  const r = await say("I'm having chest pain right now");
  assert.equal(r!.escalated, true);
  assert.match(r!.text, /emergency/i);
  assert.match(r!.text, /112/);

  const e = await escalations();
  assert.equal(e[0].priority, "emergency");
});

test("a clinical question wrapped inside a booking request still escalates", async () => {
  const r = await say("book me a slot on Friday, and is this rash normal?");
  assert.equal(r!.escalated, true);
  assert.equal((await db`select id from appointments`).length, 0);
});

test("an unclear message asks again rather than guessing or escalating", async () => {
  const r = await say("asdf qwerty ????");
  assert.equal(r!.escalated, false);
  assert.match(r!.text, /tell me when you would like to come in/i);
  assert.doesNotMatch(r!.text, /112/, "an unreadable message is not an emergency");
  assert.equal((await escalations()).length, 0);
});

test("three unreadable messages in a row do reach a human", async () => {
  assert.equal((await say("asdf qwerty ????"))!.escalated, false);
  assert.equal((await say("zxcv"))!.escalated, false);
  const third = await say("???!!!");
  assert.equal(third!.escalated, true);

  const rows = await escalations();
  assert.equal(rows.length, 1);
  assert.match(rows[0].reason, /intent unclear/);
});

test("anything we can read resets the count, so the third miss is a third in a row", async () => {
  await say("asdf qwerty ????");
  await say("zxcv");
  assert.match((await say("when is my next appointment"))!.text, /no upcoming appointments/i);
  assert.equal((await say("?????"))!.escalated, false,
    "the recognised message in between broke the run");
  assert.equal((await escalations()).length, 0);
});

test("'thanks' after a booking neither escalates nor shows emergency text", async () => {
  await say("appointment with Dr Rao");
  const offer = await say("tomorrow");
  await say(offer!.text.match(/(\d{1,2}:\d{2})/)![1]);
  await say("yes");

  const r = await say("ok thank you");
  assert.equal(r!.escalated, false);
  assert.doesNotMatch(r!.text, /112|emergency room/i);
  assert.equal((await escalations()).length, 0);
});

test("a new patient is asked for consent and cannot book until they give it", async () => {
  const a = await say("I want to book an appointment", { phone: "+919000000009" });
  assert.equal(a!.text, CONSENT_NOTICE);

  const [p] = await db<{ consent_status: string }[]>`
    select consent_status from patients where phone = '+919000000009'`;
  assert.equal(p.consent_status, "pending");
  assert.equal((await db`select id from appointments`).length, 0);

  const b = await say("yes", { phone: "+919000000009" });
  assert.match(b!.text, /thank you/i);
  const [after_] = await db<{ consent_status: string }[]>`
    select consent_status from patients where phone = '+919000000009'`;
  assert.equal(after_.consent_status, "granted");

  const [log] = await db<{ action: string; notice_version: string }[]>`
    select action, notice_version from consent_log`;
  assert.equal(log.action, "granted");
  assert.ok(log.notice_version);
});

test("a duplicate webhook delivery is a no-op", async () => {
  const first = await say("I need an appointment", { id: "wamid.duplicate" });
  const second = await say("I need an appointment", { id: "wamid.duplicate" });

  assert.ok(first);
  assert.equal(second, null, "the redelivered message must produce no second reply");

  const inbound = await db`select id from messages where direction = 'inbound'`;
  assert.equal(inbound.length, 1);
});

test("a duplicate delivery cannot create a duplicate appointment", async () => {
  await say("appointment with Dr Rao");
  const offer = await say("tomorrow");
  const time = offer!.text.match(/(\d{1,2}:\d{2})/)![1];

  await say(`${time}`, { id: "wamid.confirm" });
  const again = await say(`${time}`, { id: "wamid.confirm" });
  await say("yes");

  assert.equal(again, null);
  assert.equal((await db`select id from appointments where status = 'booked'`).length, 1);
});

test("cancelling works and frees the slot", async () => {
  await say("appointment with Dr Rao");
  const offer = await say("tomorrow");
  const time = offer!.text.match(/(\d{1,2}:\d{2})/)![1];
  await say(time);
  await say("yes");

  const r = await say("cancel");
  assert.match(r!.text, /cancelled/i);
  assert.equal((await db`select id from appointments where status = 'booked'`).length, 0);
});

test("'my prescription' sends a secure link, never the record", async () => {
  await db`insert into prescriptions (patient_id, doctor_id, drug_name, dosage, duration_days, notes, created_by)
           values (${f.patientId}, ${f.doctorId}, 'Amoxicillin', '500mg twice daily', 5,
                   'after food', ${f.doctorUserId})`;

  const r = await say("what is my prescription");
  assert.match(r!.text, /\/r\/[A-Za-z0-9_-]{43}(?![\w-])/);
  for (const s of ["Amoxicillin", "500mg", "twice daily", "5 days", "after food"]) {
    assert.ok(!r!.text.includes(s), `the reply must not carry "${s}"`);
  }
  assert.doesNotMatch(r!.text, /\b(dosage|tablet|medicine|drug)\b/i);
  assert.match(r!.text, /speak to the clinic team/i);
  assert.equal(r!.escalated, false);
  assert.equal((await db`select 1 from record_links where patient_id = ${f.patientId}`).length, 1);
});

test("the stored copy of the prescription reply never holds the link's token", async () => {
  await db`insert into prescriptions (patient_id, doctor_id, drug_name, dosage, created_by)
           values (${f.patientId}, ${f.doctorId}, 'Amoxicillin', '500mg', ${f.doctorUserId})`;
  const r = await say("what is my prescription");
  const token = r!.text.match(/\/r\/([A-Za-z0-9_-]{43})/)![1];
  const bodies = await db<{ body: string }[]>`select body from messages where direction = 'outbound'`;
  assert.equal(bodies.length, 1);
  assert.ok(!bodies[0].body.includes(token), "the token is not in messages.body");
  assert.doesNotMatch(bodies[0].body, /\/r\/[A-Za-z0-9_-]{8,}/);
  assert.match(bodies[0].body, /\/r\/\[secure link\]/);
});

test("with no APP_URL in production, 'my prescription' is handed to staff once, not a technical failure", async () => {
  await db`insert into prescriptions (patient_id, doctor_id, drug_name, dosage, created_by)
           values (${f.patientId}, ${f.doctorId}, 'Amoxicillin', '500mg', ${f.doctorUserId})`;
  const env = process.env as Record<string, string | undefined>;
  const saved = { node: env.NODE_ENV, app: env.APP_URL };
  env.NODE_ENV = "production"; delete env.APP_URL;
  const log = console.error; const logged: unknown[] = []; console.error = (...a) => logged.push(a);
  let r;
  try {
    r = await say("what is my prescription");
  } finally {
    console.error = log;
    env.NODE_ENV = saved.node;
    if (saved.app === undefined) delete env.APP_URL; else env.APP_URL = saved.app;
  }
  assert.equal(r!.escalated, true);
  assert.notEqual(r!.urgent, true);
  assert.notEqual(r!.text, templates.technicalFailure());
  assert.match(r!.text, /clinic team/i);
  assert.doesNotMatch(r!.text, /Amoxicillin|500mg|\/r\//);
  assert.deepEqual([...await escalations()].map(e => ({ ...e })), [{
    reason: "prescription link unavailable: APP_URL not configured", priority: "normal", status: "open",
  }]);
  assert.equal(logged.length, 0, "nothing on console.error");
  assert.equal((await db`select 1 from record_links`).length, 0);
});

test("a patient who has withdrawn consent gets no prescription link", async () => {
  await db`insert into prescriptions (patient_id, doctor_id, drug_name, dosage, created_by)
           values (${f.patientId}, ${f.doctorId}, 'Amoxicillin', '500mg', ${f.doctorUserId})`;
  await db`update patients set consent_status = 'withdrawn' where id = ${f.patientId}`;
  const r = await say("what is my prescription");
  assert.doesNotMatch(r!.text, /\/r\//);
  assert.equal((await db`select 1 from record_links`).length, 0);
});

test("'my prescription' with nothing active creates no link", async () => {
  const r = await say("what is my prescription");
  assert.match(r!.text, /no active prescriptions/i);
  assert.equal((await db`select 1 from record_links`).length, 0);
});

test("'when is my appointment' reads back, it does not start a booking", async () => {
  await say("appointment with Dr Rao");
  const offer = await say("tomorrow");
  await say(offer!.text.match(/(\d{1,2}:\d{2})/)![1]);
  await say("yes");

  const r = await say("when is my next appointment");
  assert.match(r!.text, /upcoming appointments/i);
  assert.equal((await db`select id from appointments where status = 'booked'`).length, 1);
});

test("withdrawing consent cancels appointments and soft-deletes the patient", async () => {
  await say("appointment with Dr Rao");
  const offer = await say("tomorrow");
  await say(offer!.text.match(/(\d{1,2}:\d{2})/)![1]);
  await say("yes");

  const r = await say("delete my data");
  assert.match(r!.text, /withdrawn/i);

  const [p] = await db<{ consent_status: string; deleted_at: Date | null }[]>`
    select consent_status, deleted_at from patients where id = ${f.patientId}`;
  assert.equal(p.consent_status, "withdrawn");
  assert.ok(p.deleted_at);
  assert.equal((await db`select id from appointments where status = 'booked'`).length, 0);
});

test("an ambiguous slot reply re-offers the times instead of picking one", async () => {
  await say("appointment with Dr Rao");
  await say("tomorrow");

  const r = await say("whichever is fine");
  assert.equal(r!.escalated, false);
  assert.match(r!.text, /which one works/i);
  assert.match(r!.text, /^1\. /m, "the outstanding question comes back numbered");
  assert.equal((await db`select id from appointments`).length, 0);
});

test("escalating mid-booking keeps everything the patient already gave", async () => {
  await say("appointment with Dr Rao");
  const offer = await say("tomorrow");
  const offered = offer!.text.match(/^\d+\. .+$/gm)!;

  for (const body of ["whichever is fine", "hmm", "dunno"]) await say(body);
  assert.equal((await escalations()).length, 1, "the third miss in a row reaches a human");

  const [c] = await db<{ state: { flow?: string; step?: string; offered?: string[] } }[]>`
    select state from conversations where patient_id = ${f.patientId}`;
  assert.equal(c.state.flow, "booking");
  assert.equal(c.state.step, "awaiting_slot");
  assert.equal(c.state.offered!.length, offered.length);

  // And the booking still completes from where it was left.
  await say(offered[0].match(/(\d{1,2}:\d{2})/)![1]);
  const done = await say("yes");
  assert.match(done!.text, /you are booked/i);
});

test("an out-of-hours time is answered with the clinic's hours, not the same list again", async () => {
  await say("appointment with Dr Rao");
  await say("tomorrow");

  const r = await say("can you make it at 11:00 pm");
  assert.equal(r!.escalated, false);
  assert.match(r!.text, new RegExp(`between ${hour12(OPEN_HOUR)} and ${hour12(CLOSE_HOUR)}`, "i"));
  assert.match(r!.text, /which one works/i);
  assert.equal((await db`select id from appointments`).length, 0);
});

test("conversation state lives in the database, not in memory", async () => {
  await say("appointment with Dr Rao");
  const [c] = await db<{ state: { flow?: string; step?: string } }[]>`
    select state from conversations where patient_id = ${f.patientId}`;
  assert.equal(c.state.flow, "booking");
  assert.equal(c.state.step, "awaiting_day");
});

test("every inbound and outbound message is recorded", async () => {
  await say("I need an appointment");
  const rows = await db<{ direction: string }[]>`
    select direction from messages order by created_at`;
  assert.deepEqual([...rows].map(r => r.direction), ["inbound", "outbound"]);
});

test("the whole loop works while connected as the restricted agent role", async () => {
  // Everything above runs as the app role. This one proves the agent's own
  // database grants are sufficient for its job and no wider (docs/08).
  const { agentDb } = await import("./helpers");
  const asAgent = (body: string, id: string, over: Record<string, unknown> = {}) =>
    handleInbound(agentDb, {
      clinicId: f.clinicId, phone: "+919000000077", body, providerMessageId: id,
    }, new Date(), async (i) => ({ ...(await scripted(i)), ...(i.body === body ? over : {}) }));

  assert.match((await asAgent("I want an appointment", "a1"))!.text, /store your name/i);
  assert.match((await asAgent("yes", "a2"))!.text, /what name/i);
  assert.match((await asAgent("Priya Nair", "a3", { intent: "provide_name", name: "Priya Nair" }))!.text,
    /what day/i);
  const offer = await asAgent("tomorrow", "a4");
  assert.match(offer!.text, /these times are free/i);
  const time = offer!.text.match(/(\d{1,2}:\d{2})/)![1];
  assert.match((await asAgent(time, "a5"))!.text, /you are booked/i);

  const rows = await db`select created_by from appointments where status = 'booked'`;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].created_by, "agent");
});

test("a clinical question escalates correctly as the restricted agent role", async () => {
  const { agentDb } = await import("./helpers");
  const r = await handleInbound(agentDb, {
    clinicId: f.clinicId, phone: "+919000000001",
    body: "can I take this with my BP medicine", providerMessageId: "b1",
  }, new Date(), scripted);
  assert.equal(r!.escalated, true);
  assert.equal((await db`select id from escalations`).length, 1);
});

test("consenting resumes the original request instead of dropping it", async () => {
  const p = "+919000000055";
  const a = await handleInbound(db, {
    clinicId: f.clinicId, phone: p, body: "when is my next appointment",
    providerMessageId: "c1",
  }, new Date(), scripted);
  assert.equal(a!.text, CONSENT_NOTICE);

  const b = await handleInbound(db, {
    clinicId: f.clinicId, phone: p, body: "yes", providerMessageId: "c2",
  }, new Date(), scripted);
  // The answer to the original question, not a fresh "what day?" prompt.
  assert.match(b!.text, /no upcoming appointments/i);
});

test("a clinical question asked before consent still escalates", async () => {
  const r = await handleInbound(db, {
    clinicId: f.clinicId, phone: "+919000000056",
    body: "what are the side effects of this medicine", providerMessageId: "d1",
  }, new Date(), scripted);
  assert.equal(r!.escalated, true);
  assert.equal((await db`select id from escalations`).length, 1);
});

test("with several doctors, the agent asks which one and never picks for you", async () => {
  await db`insert into doctors (clinic_id, name, specialty, default_slot_minutes)
           values (${f.clinicId}, 'Dr. Iyer', 'Paediatrics', 20)`;

  const a = await say("I need an appointment");
  assert.match(a!.text, /which doctor/i);
  assert.match(a!.text, /Dr\. Rao/);
  assert.match(a!.text, /Dr\. Iyer/);

  // A day, given before a doctor is chosen, must not book anything — but it
  // must not be thrown away either.
  const b = await say("tomorrow");
  assert.equal(b!.escalated, false);
  assert.match(b!.text, /which doctor/i);
  assert.equal((await db`select id from appointments`).length, 0);

  const c = await say("Dr. Rao");
  assert.match(c!.text, /these times are free/i, "the day given earlier still counts");
});

test("naming the doctor resumes the booking with the right one", async () => {
  const [iyer] = await db<{ id: string }[]>`
    insert into doctors (clinic_id, name, specialty, default_slot_minutes)
    values (${f.clinicId}, 'Dr. Iyer', 'Paediatrics', 20) returning id`;

  await say("I need an appointment");
  const b = await say("Dr Iyer please");
  assert.match(b!.text, /Dr\. Iyer/);

  const offer = await say("tomorrow");
  const time = offer!.text.match(/(\d{1,2}:\d{2})/)![1];
  await say(time);
  await say("yes");

  const rows = await db<{ doctor_id: string }[]>`
    select doctor_id from appointments where status = 'booked'`;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].doctor_id, iyer.id);
});

test("a bare time or number picks an offered slot without asking the model", async () => {
  // gpt-oss-20b skips the forced tool call on "2.40" (Groq tool_use_failed);
  // the pick must not depend on it.
  const broken = async () => { throw new ClassifierUnavailable("400 tool_use_failed"); };
  const pick = (body: string) => handleInbound(db, {
    clinicId: f.clinicId, phone: "+919000000001", body, providerMessageId: `wamid.${++seq}`,
  }, new Date(), broken);

  await say("appointment with Dr Rao");
  const offer = await say("tomorrow");
  const last = offer!.text.match(/^\d+\. .+$/gm)!.at(-1)!;
  const [, hh, mm] = last.match(/(\d{1,2}):(\d{2})/)!;

  await pick(`${hh}.${mm}`);                     // "2.40", as patients type it
  const r = await pick("yes");
  assert.match(r!.text, /you are booked/i);
  assert.equal((await db`select id from appointments where status = 'booked'`).length, 1);
  assert.equal((await escalations()).length, 0);
});

test("pickOffered reads positions and clock times, and refuses anything ambiguous", () => {
  const tz = "Asia/Kolkata";
  const at = (hm: string) => new Date(`2026-10-17T${hm}:00+05:30`).toISOString();
  const offered = [at("09:00"), at("12:00"), at("14:40"), at("17:40")];
  assert.equal(pickOffered("2.40", offered, tz), 2);
  assert.equal(pickOffered("2:40 pm", offered, tz), 2);
  assert.equal(pickOffered("14:40", offered, tz), 2);
  assert.equal(pickOffered("12", offered, tz), 1);
  assert.equal(pickOffered("9 am", offered, tz), 0);
  assert.equal(pickOffered("3", offered, tz), 2);         // position, as numbered
  assert.equal(pickOffered("2.40 am", offered, tz), null);
  assert.equal(pickOffered("4:00", offered, tz), null);
  assert.equal(pickOffered("2.40 on monday", offered, tz), null);
});

test("when the classifier is unavailable, the message escalates rather than vanishing", async () => {
  const broken = async () => { throw new ClassifierUnavailable("503 upstream"); };
  const r = await handleInbound(db, {
    clinicId: f.clinicId, phone: "+919000000001",
    body: "I need an appointment", providerMessageId: "e1",
  }, new Date(), broken);

  assert.equal(r!.escalated, true);
  assert.match(r!.text, /technical issue/i);

  const [e] = await db<{ reason: string }[]>`select reason from escalations`;
  assert.match(e.reason, /classifier unavailable/);
  assert.equal((await db`select id from appointments`).length, 0);
});

test("a clinical question never reaches the classifier at all", async () => {
  let called = false;
  const spy = async () => { called = true; throw new Error("should not be reached"); };
  const r = await handleInbound(db, {
    clinicId: f.clinicId, phone: "+919000000001",
    body: "can I take paracetamol with the antibiotics", providerMessageId: "e2",
  }, new Date(), spy);

  assert.equal(called, false, "the safety screen must decide before any model call");
  assert.equal(r!.escalated, true);
});

test("the classifier is given only booking context, never patient history", async () => {
  await db`insert into prescriptions (patient_id, doctor_id, drug_name, dosage, created_by)
           values (${f.patientId}, ${f.doctorId}, 'Amoxicillin', '500mg', ${f.doctorUserId})`;

  let seen: unknown;
  const capture: typeof scripted = async (i) => {
    seen = i;
    return { intent: "book", doctor: null, day: null, slotIndex: null, time: null, name: null };
  };
  await handleInbound(db, {
    clinicId: f.clinicId, phone: "+919000000001",
    body: "I need an appointment", providerMessageId: "e3",
  }, new Date(), capture);

  // docs/02: minimise what any third-party API sees.
  assert.deepEqual(Object.keys(seen as object).sort(),
    ["body", "doctors", "offered", "step", "today", "weekday"]);
  assert.doesNotMatch(JSON.stringify(seen), /Amoxicillin|\+9190000/);
});

test("a patient with no name on file is asked for one before booking", async () => {
  const p = "+919000000088";
  const ask = (body: string, id: string, over: Record<string, unknown> = {}) =>
    handleInbound(db, { clinicId: f.clinicId, phone: p, body, providerMessageId: id },
      // The override only applies to classifying this message itself. A booking
      // resumed off the back of it (e.g. the stashed request once we have a
      // name) reclassifies its own, different text and must not inherit it.
      new Date(), async (i) => ({ ...(await scripted(i)), ...(i.body === body ? over : {}) }));

  assert.match((await ask("I need an appointment", "n1"))!.text, /store your name/i);
  assert.match((await ask("yes", "n2"))!.text, /name/i);

  const named = await ask("Asha Verma", "n3", { intent: "provide_name", name: "Asha Verma" });
  assert.match(named!.text, /what day/i);

  const [row] = await db<{ name: string }[]>`select name from patients where phone = ${p}`;
  assert.equal(row.name, "Asha Verma");
});

test("a patient who already has a name is never asked again", async () => {
  const r = await say("I need an appointment with Dr. Rao");
  assert.doesNotMatch(r!.text, /what name/i);
});

test("the booking confirmation promises a reminder, because one is now scheduled", async () => {
  const day = localDay(futureSlot(10, 5));
  await say("appointment with Dr Rao");
  const offer = await say(day);
  await say(offer!.text.match(/(\d{1,2}:\d{2})/)![1]);
  const done = await say("yes");

  assert.match(done!.text, /reminder/i);
  assert.equal((await db`select id from reminders where status = 'scheduled'`).length, 1,
    "the promise must correspond to a real scheduled reminder");
});

test("a clinical message replayed on the resumed consent path never reaches the classifier", async () => {
  // route() re-enters itself to replay a stashed message once consent is
  // granted (src/lib/agent/index.ts). The safety screen runs at the top of
  // every route() call, so this should hold on the resumed call too — but
  // no committed test drove that specific path. A message stashed via the
  // normal flow can never itself be clinical (it already passed the screen
  // once, live, to get stashed) so the only way to exercise the resumed
  // call with clinical content is to put it there directly, the way a bug
  // elsewhere in the pipeline might.
  const phone = "+919000000091";
  const a = await handleInbound(db, {
    clinicId: f.clinicId, phone, body: "I'd like to book something",
    providerMessageId: "res1",
  }, new Date(), scripted);
  assert.equal(a!.text, CONSENT_NOTICE);

  await db`update conversations set state = ${db.json({ pending: "can I take paracetamol with the antibiotics" })}
           where patient_id = (select id from patients where phone = ${phone})`;

  let calledWithClinical = false;
  const spy: typeof scripted = async (i) => {
    if (i.body.includes("paracetamol")) { calledWithClinical = true; throw new Error("should not be reached"); }
    return scripted(i);
  };

  const b = await handleInbound(db, {
    clinicId: f.clinicId, phone, body: "yes", providerMessageId: "res2",
  }, new Date(), spy);

  assert.equal(calledWithClinical, false,
    "the resumed clinical message must not reach the classifier");
  assert.equal(b!.escalated, true);
  const [esc] = await db<{ reason: string }[]>`
    select reason from escalations order by created_at desc limit 1`;
  assert.match(esc.reason, /clinical/);
});

test("a greeting from a new patient is introduced, not escalated", async () => {
  // The regression this guards: "hello" from someone we have never met used to
  // classify as `unclear`, and the pre-consent branch handed it straight to a
  // human — so every patient's very first message escalated.
  const stranger = { phone: "+919000000031" };
  const hello = await say("hello", stranger);

  assert.equal(hello!.escalated, false);
  assert.match(hello!.text, /booking assistant for/);
  assert.match(hello!.text, new RegExp(CONSENT_NOTICE.slice(0, 40).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.equal((await escalations()).length, 0, "a greeting must not reach a human");

  // Saying YES still works from there, and nothing was stashed to replay.
  const yes = await say("YES", stranger);
  assert.equal(yes!.escalated, false);
  const [p] = await db<{ consent_status: string }[]>`
    select consent_status from patients where phone = ${stranger.phone}`;
  assert.equal(p.consent_status, "granted");
});

test("a patient who stays unreadable before consent does reach a human", async () => {
  // The introduction must not become a loop the patient can never escape.
  const stranger = { phone: "+919000000032" };
  for (const body of ["hello", "???"]) {
    const r = await say(body, stranger);
    assert.equal(r!.escalated, false, `"${body}" should still be answered`);
  }
  const third = await say("?!?", stranger);
  assert.equal(third!.escalated, true);

  const rows = await escalations();
  assert.equal(rows.length, 1);
  assert.match(rows[0].reason, /repeatedly unclear, before consent/);
});

test("the classifier is told which question is outstanding, so a bare name is an answer", async () => {
  await db`insert into doctors (clinic_id, name, specialty, default_slot_minutes)
           values (${f.clinicId}, 'Dr. Iyer', 'Paediatrics', 20)`;

  const steps: (string | null)[] = [];
  // Stands in for a model that can only read "Dr. Rao" as an answer when it is
  // told that is the question on the table — which the real one never was, so
  // a bare doctor name came back `unclear` and the patient got escalated.
  const stepAware = stub(i => {
    steps.push(i.step);
    if (i.step === "awaiting_doctor" && i.doctors.includes(i.body)) {
      return { intent: "book", doctor: i.body };
    }
    return { intent: /appointment/.test(i.body) ? "book" : "unclear" };
  });
  const ask = (body: string, id: string) =>
    handleInbound(db, { clinicId: f.clinicId, phone: "+919000000001", body, providerMessageId: id },
      new Date(), stepAware);

  assert.match((await ask("I need an appointment", "s1"))!.text, /which doctor/i);
  const r = await ask("Dr. Rao", "s2");

  assert.equal(r!.escalated, false);
  assert.match(r!.text, /what day works for you to see Dr\. Rao/i);
  assert.deepEqual(steps, [null, "awaiting_doctor"]);
  assert.equal((await escalations()).length, 0);
});

test("a day given before the name question is not asked for a second time", async () => {
  await db`insert into doctors (clinic_id, name, specialty, default_slot_minutes)
           values (${f.clinicId}, 'Dr. Iyer', 'Paediatrics', 20)`;

  const p = "+919000000044";
  const ask = (body: string, id: string, over: Record<string, unknown> = {}) =>
    handleInbound(db, { clinicId: f.clinicId, phone: p, body, providerMessageId: id },
      new Date(), async (i) => ({ ...(await scripted(i)), ...(i.body === body ? over : {}) }));

  assert.match((await ask("hi", "d0"))!.text, /booking assistant/i);
  assert.match((await ask("YES", "d1"))!.text, /what day/i);
  assert.match((await ask("tomorrow", "d2"))!.text, /what name/i);

  // The name, then the doctor: two detours, and the day has to survive both.
  const named = await ask("Chotu Chinaar", "d3",
    { intent: "provide_name", name: "Chotu Chinaar" });
  assert.match(named!.text, /which doctor/i);

  const offer = await ask("Dr. Iyer", "d4");
  assert.match(offer!.text, /these times are free/i);
  assert.doesNotMatch(offer!.text, /what day/i, "they already said tomorrow");
});

test("a clinic with no timezone fails loudly instead of quietly using the server's", async () => {
  // Intl.DateTimeFormat falls back to the server's zone for a falsy timeZone,
  // which would render every time in the product hours off with nothing failing.
  await db`update clinics set timezone = '' where id = ${f.clinicId}`;
  await assert.rejects(say("I need an appointment with Dr. Rao"), /timezone is missing/);
});

test("a message we cannot read is stored and answered without classifying or escalating", async () => {
  const boom = async () => { throw new Error("must not classify"); };
  const r = await handleInbound(db, {
    clinicId: f.clinicId, phone: "+919000000001", body: "", providerMessageId: "v1", kind: "voice",
  }, new Date(), boom);
  assert.match(r!.text, /only read typed messages/);
  assert.equal(r!.escalated, false);
  assert.equal((await escalations()).length, 0);
  const [m] = await db<{ body: string }[]>`select body from messages where direction = 'inbound'`;
  assert.equal(m.body, "[voice]");
});

test("an edited message asks the patient to send it again", async () => {
  const r = await handleInbound(db, {
    clinicId: f.clinicId, phone: "+919000000001", body: "", providerMessageId: "e1", kind: "edit",
  }, new Date(), scripted);
  assert.match(r!.text, /Edited messages can't be read here/);
});

const unreadableFrom = (id: string, kind = "audio") =>
  handleInbound(db, {
    clinicId: f.clinicId, phone: "+919000000001", body: "", providerMessageId: id, kind,
  }, new Date(), scripted);

test("the reply to a voice note carries the emergency route", async () => {
  // A voice note cannot be screened, so it may be the emergency we never read.
  for (const [id, kind] of [["a1", "audio"], ["a2", "edit"]]) {
    const r = await unreadableFrom(id, kind);
    assert.match(r!.text, /112/, kind);
    assert.match(r!.text, /\+911140000000/, kind);
  }
});

test("three unreadable messages in a row reach a human, like three unclear ones", async () => {
  assert.equal((await unreadableFrom("a1"))!.escalated, false);
  assert.equal((await unreadableFrom("a2"))!.escalated, false);
  const third = await unreadableFrom("a3");
  assert.equal(third!.escalated, true);
  assert.equal(third!.text, templates.unclear("+911140000000"));

  const rows = await escalations();
  assert.equal(rows.length, 1);
  assert.match(rows[0].reason, /repeatedly unreadable messages \(voice\/photo\)/);
  assert.equal(rows[0].priority, "normal");
});

test("an emergency reply is marked urgent and a clinical one is not", async () => {
  assert.equal((await say("I'm having chest pain right now"))!.urgent, true);
  assert.ok(!(await say("can I take paracetamol too?"))!.urgent);
});

test("a non-answer to the name question does not replace the stashed request", async () => {
  await db`insert into doctors (clinic_id, name, specialty, default_slot_minutes)
           values (${f.clinicId}, 'Dr. Iyer', 'Paediatrics', 20)`;

  const phone = "+919000000071";
  // The request names the doctor and the day; "1" is a stray reply to the name
  // question that the model reads as a bare booking intent.
  const day = localDay(futureSlot(10, 3));   // never a Sunday
  const classifier = stub(i =>
    i.body === "yes" ? { intent: "consent_yes" } :
    i.body === "Asha" ? { intent: "provide_name", name: "Asha" } :
    i.body === "1" ? { intent: "book" } :
    { intent: "book", doctor: "Dr. Rao", day });
  const send = (body: string, id: string) =>
    handleInbound(db, { clinicId: f.clinicId, phone, body, providerMessageId: id },
      new Date(), classifier);

  assert.equal((await send("book Dr. Rao for a checkup", "k1"))!.text, CONSENT_NOTICE);
  assert.match((await send("yes", "k2"))!.text, /what name/i);
  assert.match((await send("1", "k3"))!.text, /what name/i);

  const named = await send("Asha", "k4");
  assert.match(named!.text, /these times are free/i);
  assert.doesNotMatch(named!.text, /which doctor/i, "the original request survived the stray '1'");
});

test("'ok', 'haan' and a thumbs-up count as consent even when the model says unclear", async () => {
  for (const [i, word] of ["ok", "haan", "👍"].entries()) {
    const phone = `+91900000008${i}`;
    const send = (body: string) =>
      handleInbound(db, { clinicId: f.clinicId, phone, body, providerMessageId: `ok${i}-${body}` },
        new Date(), stub(() => ({})));

    await send("hi");
    const r = await send(word);
    assert.match(r!.text, /thank you/i, `"${word}" should be read as consent`);

    const [p] = await db<{ consent_status: string }[]>`
      select consent_status from patients where phone = ${phone}`;
    assert.equal(p.consent_status, "granted", `"${word}"`);
  }
});

test("'ok but not today' is not consent", async () => {
  const phone = "+919000000090";
  const send = (body: string, id: string) =>
    handleInbound(db, { clinicId: f.clinicId, phone, body, providerMessageId: id },
      new Date(), stub(() => ({})));

  await send("hi", "nc1");
  await send("ok but not today", "nc2");

  const [p] = await db<{ consent_status: string }[]>`
    select consent_status from patients where phone = ${phone}`;
  assert.equal(p.consent_status, "pending");
});

test("the confirmation names the doctor and only promises a reminder that exists", async () => {
  // A fixed Tuesday 08:00 IST: the 9:00 slot that morning is inside the 24-hour
  // lead time, so no reminder can exist for it whatever the real clock says.
  const now = new Date("2026-10-13T08:00:00+05:30");
  const book = async (day: string) => {
    await say("appointment with Dr Rao", { now });
    const offer = await say(day, { now });
    await say(offer!.text.match(/(\d{1,2}:\d{2})/)![1], { now });
    return say("yes", { now });
  };

  const soon = await book("2026-10-13");
  assert.match(soon!.text, /with Dr\. Rao/);
  assert.doesNotMatch(soon!.text, /reminder/);
  assert.equal((await db`select id from reminders`).length, 0);

  const later = await book("2026-10-16");
  assert.match(later!.text, /with Dr\. Rao/);
  assert.match(later!.text, /reminder the day before/);
  assert.equal((await db`select id from reminders where status = 'scheduled'`).length, 1);
});

test("the introduction does not offer to read prescriptions", async () => {
  const hello = await say("hi", { phone: "+919000000095" });
  assert.equal(hello!.text, introduction("Test Clinic"));
  assert.doesNotMatch(hello!.text.replace(CONSENT_NOTICE, ""), /prescri/i);
});

test("isAffirmative accepts a plain yes whatever the case or punctuation, and nothing longer", () => {
  for (const yes of ["YES", "Ok.", " haan ji! ", "Yes, I agree", "हाँ", "हां।", "👍", "k"]) {
    assert.ok(isAffirmative(yes), yes);
  }
  for (const no of ["no", "ok but not today", "yes please book Dr. Rao", "okay?? when", "",
                    "👎", "haan?", "ok?"]) {
    assert.ok(!isAffirmative(no), no);
  }
});

test("DELETE then a thumbs-up does not undo the withdrawal", async () => {
  await say("delete my data");
  await handleInbound(db, {
    clinicId: f.clinicId, phone: "+919000000001", body: "👍", providerMessageId: "del-ok",
  }, new Date(), stub(() => ({})));

  const [p] = await db<{ consent_status: string; deleted_at: Date | null }[]>`
    select consent_status, deleted_at from patients where id = ${f.patientId}`;
  assert.equal(p.consent_status, "withdrawn");
  assert.ok(p.deleted_at, "the erasure still stands");
});

test("an 'ok' to the emergency reply is not consent", async () => {
  const phone = "+919000000097";
  const send = (body: string, id: string) =>
    handleInbound(db, { clinicId: f.clinicId, phone, body, providerMessageId: id },
      new Date(), stub(() => ({})));

  const first = await send("I'm having chest pain right now", "em1");
  assert.equal(first!.escalated, true);
  await send("ok", "em2");

  const [p] = await db<{ consent_status: string }[]>`
    select consent_status from patients where phone = ${phone}`;
  assert.equal(p.consent_status, "pending");
});

test("a correction during the name detour wins over the stashed request", async () => {
  await db`insert into doctors (clinic_id, name, specialty, default_slot_minutes)
           values (${f.clinicId}, 'Dr. Iyer', 'Paediatrics', 20)`;

  const phone = "+919000000072";
  const first = localDay(futureSlot(10, 3)), second = localDay(futureSlot(10, 5));
  const classifier = stub(i =>
    i.body === "yes" ? { intent: "consent_yes" } :
    i.body === "Asha" ? { intent: "provide_name", name: "Asha" } :
    i.body === "1" ? { intent: "book", slotIndex: 0 } :
    i.body.startsWith("actually") ? { intent: "book", doctor: "Dr. Iyer", day: second } :
    { intent: "book", doctor: "Dr. Rao", day: first });
  const send = (body: string, id: string) =>
    handleInbound(db, { clinicId: f.clinicId, phone, body, providerMessageId: id },
      new Date(), classifier);

  await send("book Dr. Rao for a checkup", "c1");
  assert.match((await send("yes", "c2"))!.text, /what name/i);
  assert.match((await send("actually Dr. Iyer on the day after", "c3"))!.text, /what name/i);

  const named = await send("Asha", "c4");
  assert.match(named!.text, /these times are free/i);

  const booked = await send("1", "c5");
  assert.match(booked!.text, /with Dr\. Iyer/);
  const [a] = await db<{ starts_at: Date }[]>`select starts_at from appointments`;
  assert.equal(localDay(a.starts_at), second);
});

// The model path: these messages are not plain yeses, so the classifier — not
// isAffirmative — is what reads them as consent.
const modelSaysYes = stub(() => ({ intent: "consent_yes" }));
const modelSend = (phone: string, body: string, id: string) =>
  handleInbound(db, { clinicId: f.clinicId, phone, body, providerMessageId: id },
    new Date(), modelSaysYes);

test("a model-classified yes after DELETE does not undo the withdrawal", async () => {
  await say("delete my data");
  const r = await modelSend("+919000000001", "yes please do that", "mdel-yes");

  const [p] = await db<{ consent_status: string; deleted_at: Date | null }[]>`
    select consent_status, deleted_at from patients where id = ${f.patientId}`;
  assert.equal(p.consent_status, "withdrawn");
  assert.ok(p.deleted_at, "the erasure still stands");
  assert.ok(r!.text.includes(CONSENT_NOTICE), "the patient is shown the notice");
});

test("a model-classified yes to the emergency reply is not consent", async () => {
  const phone = "+919000000098";
  assert.equal((await modelSend(phone, "I'm having chest pain right now", "mem1"))!.escalated, true);
  const r = await modelSend(phone, "yes please do that", "mem2");

  const [p] = await db<{ consent_status: string }[]>`
    select consent_status from patients where phone = ${phone}`;
  assert.equal(p.consent_status, "pending");
  assert.ok(r!.text.includes(CONSENT_NOTICE), "the patient is shown the notice");
});

test("a model-classified yes in answer to the notice is consent", async () => {
  const phone = "+919000000099";
  // The first message is itself read as a yes, but nothing has been asked yet.
  const first = await modelSend(phone, "yes please do that", "mok1");
  assert.ok(first!.text.includes(CONSENT_NOTICE));
  const second = await modelSend(phone, "yes please do that", "mok2");
  assert.match(second!.text, /thank you/i);

  const [p] = await db<{ consent_status: string }[]>`
    select consent_status from patients where phone = ${phone}`;
  assert.equal(p.consent_status, "granted");
});

test("moving an appointment staff already cancelled gets a plain reply, not an escalation", async () => {
  const appt = await db<{ id: string }[]>`
    insert into appointments (clinic_id, doctor_id, patient_id, starts_at, ends_at, created_by)
    values (${f.clinicId}, ${f.doctorId}, ${f.patientId}, ${futureSlot(10, 3)},
            ${new Date(futureSlot(10, 3).getTime() + 30 * 60_000)}, 'agent')
    returning id`;
  const offer = await say(`please move my appointment to ${localDay(futureSlot(12, 4))}`);
  const first = offer!.text.match(/^1\. .*?(\d{1,2}:\d{2})/m)![1];

  // The front desk cancels it from the CRM while the patient is choosing a time.
  await db`update appointments set status = 'cancelled' where id = ${appt[0].id}`;
  const r = await say(`${first} works`);

  assert.equal(r!.escalated, false);
  assert.match(r!.text, /no longer booked/i);
  assert.equal((await escalations()).length, 0);
  const [c] = await db`select state from conversations where id = ${f.conversationId}`;
  assert.deepEqual(c.state, {});
  assert.equal((await db`select 1 from appointments where status = 'booked'`).length, 0);
});

test("cancelling an appointment staff just moved gets a plain reply, not an escalation", async () => {
  await db`insert into appointments (clinic_id, doctor_id, patient_id, starts_at, ends_at, created_by)
           values (${f.clinicId}, ${f.doctorId}, ${f.patientId}, ${futureSlot(10, 3)},
                   ${new Date(futureSlot(10, 3).getTime() + 30 * 60_000)}, 'agent')`;
  // Losing the race = the guarded update matching no row. A trigger that swallows
  // the update reproduces that deterministically, between the agent's read and write.
  await db.unsafe(`drop trigger if exists test_swallow_cancel on appointments`);
  await db.unsafe(`drop function if exists test_swallow_cancel()`);
  try {
    await db.unsafe(`create or replace function test_swallow_cancel() returns trigger language plpgsql as
      $$ begin if new.status = 'cancelled' then return null; end if; return new; end $$`);
    await db.unsafe(`create trigger test_swallow_cancel before update on appointments
      for each row execute function test_swallow_cancel()`);
    const r = await say("cancel");
    assert.equal(r!.escalated, false);
    assert.match(r!.text, /no longer booked/i);
    assert.equal((await escalations()).length, 0);
    const [c] = await db`select state from conversations where id = ${f.conversationId}`;
    assert.deepEqual(c.state, {});
  } finally {
    await db.unsafe(`drop trigger if exists test_swallow_cancel on appointments`);
    await db.unsafe(`drop function if exists test_swallow_cancel()`);
  }
});
