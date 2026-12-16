import type { Db } from "./db";
import { TEMPLATES, type TemplateName } from "./templates";

/**
 * Outbound messaging. Talks to the WhatsApp Cloud API when it is configured,
 * and otherwise records the message and returns — which is what lets the whole
 * loop be exercised locally (scripts/sim.ts) with no Meta account.
 *
 * Swapping in real credentials is an env change, not a code change.
 */
export type Outbound = { to: string; text: string };

/** WhatsApp allows free-form text only within 24 hours of the patient's own
 *  last message (docs/10); outside it, only an approved template. */
export const WINDOW_MS = 24 * 60 * 60 * 1000;

/** Whether the patient's number last wrote to us inside the 24-hour window.
 *  The window is the number's: a family member's messages go to the phone
 *  whose WhatsApp conversation is the account holder's. */
export async function inWindow(db: Db, patientId: string, now = new Date()): Promise<boolean> {
  const [row] = await db<{ last: Date | null }[]>`
    select max(m.created_at) as last
      from patients me
      join patients p       on p.clinic_id = me.clinic_id and p.phone = me.phone
      join conversations cv on cv.patient_id = p.id
      join messages m       on m.conversation_id = cv.id
     where me.id = ${patientId} and m.direction = 'inbound'`;
  return row.last !== null && now.getTime() - row.last.getTime() < WINDOW_MS;
}

const configured = () =>
  Boolean(process.env.WHATSAPP_TOKEN && process.env.WHATSAPP_PHONE_NUMBER_ID);

/** Graph API versions expire roughly two years after release; v26.0 was
 *  released 2026-07-29. Bump this when Meta announces its end of life. */
const API_BASE = "https://graph.facebook.com/v26.0";

export async function sendMessage(msg: Outbound): Promise<{ delivered: boolean }> {
  if (!configured()) {
    // The body is health-adjacent and the number identifies the patient
    // (docs/02); logs are the easiest place for both to leak. `npm run sim`
    // prints the conversation itself, so nothing is lost here.
    console.log(`[channel:simulated] → ${mask(msg.to)} (${msg.text.length} chars)`);
    return { delivered: false };
  }
  const res = await fetch(
    `${API_BASE}/${process.env.WHATSAPP_PHONE_NUMBER_ID}/messages`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${process.env.WHATSAPP_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        to: msg.to,
        type: "text",
        text: { body: msg.text },
      }),
    },
  );
  if (!res.ok) throw await rejected("whatsapp send failed", res);
  return { delivered: true };
}

/** Meta's error, reduced to its HTTP status and error code. The body can echo
 *  what was sent — a code, a link token — and errors end up in logs. */
async function rejected(what: string, res: Response) {
  const code = await res.json().then(b => b?.error?.code, () => undefined);
  return new Error(`${what}: ${res.status}${typeof code === "number" ? ` (code ${code})` : ""}`);
}

/** Keep the last two digits, so a log line can be tied to a conversation
 *  by someone who already has the record, and to nobody else. */
export const mask = (phone: string) => `${"*".repeat(Math.max(0, phone.length - 2))}${phone.slice(-2)}`;

/**
 * Tell the on-duty staff number that something needs a human (docs/03).
 *
 * Without STAFF_NOTIFY_PHONE an escalation reaches the CRM inbox but pings
 * nobody, so an emergency waits until someone happens to look. That is a
 * deployment gap worth shouting about, not a quiet default.
 */
export type StaffAlert = { clinicName: string; urgent: boolean; note: string };

/** Pages through the approved template (works outside the 24-hour window); if
 *  that is rejected — e.g. not yet approved, 132001 — falls back to free text.
 *  `note` must carry no patient message text. Never throws. */
export async function notifyStaff(alert: StaffAlert) {
  const to = process.env.STAFF_NOTIFY_PHONE;
  if (!to) {
    console.warn("[staff-notify] STAFF_NOTIFY_PHONE is not set — escalation " +
                 "is visible in the CRM inbox only, and nobody has been paged.");
    return;
  }
  try {
    await sendTemplate({
      to, name: "staff_alert",
      parameters: [alert.clinicName, alert.urgent ? "urgent" : "routine"],
    });
  } catch {
    await sendMessage({ to, text: alert.note })
      .catch(e => console.error("[staff-notify] could not page staff", e));
  }
}

/**
 * Send a pre-approved template. This is the ONLY way to message a patient
 * outside the 24-hour window WhatsApp allows after their last message, so every
 * reminder goes through here — never through sendMessage.
 */
export async function sendTemplate(msg: {
  to: string; name: TemplateName; parameters: string[];
}): Promise<{ delivered: boolean }> {
  const spec = TEMPLATES[msg.name];
  if (msg.parameters.length !== spec.params.length) {
    throw new Error(
      `template '${msg.name}' needs ${spec.params.length} parameters, got ${msg.parameters.length}`);
  }
  if (!configured()) {
    console.log(`[channel:simulated template] -> ${mask(msg.to)} (${msg.name})`);
    return { delivered: false };
  }

  const res = await fetch(
    `${API_BASE}/${process.env.WHATSAPP_PHONE_NUMBER_ID}/messages`,
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${process.env.WHATSAPP_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        to: msg.to,
        type: "template",
        template: {
          name: msg.name,
          language: { code: spec.language },
          components: [
            {
              type: "body",
              parameters: msg.parameters.map(text => ({ type: "text", text })),
            },
            // Meta's copy-code authentication template: the code goes in the
            // body AND as the button's parameter (verified against Meta's
            // "copy code button authentication templates" docs, 2026-10-16).
            ...(spec.category === "authentication" ? [{
              type: "button", sub_type: "url", index: "0",
              parameters: [{ type: "text", text: msg.parameters[0] }],
            }] : []),
          ],
        },
      }),
    },
  );
  if (!res.ok) throw await rejected("whatsapp template send failed", res);
  return { delivered: true };
}
