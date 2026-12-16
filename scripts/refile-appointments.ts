// Feed a private JSON array of { appointmentId, name } on stdin. Never run in CI.
import postgres from "postgres";
import { refileAppointment } from "../src/lib/refile";
import { z } from "zod";

async function main() {
  const { CLINIC_ID, DATABASE_URL, OPERATOR_ID } = process.env;
  if (!CLINIC_ID || !DATABASE_URL || !OPERATOR_ID) throw new Error("Missing operator or database");
  const apply = process.argv.slice(2).join(" ") === "--apply";
  let input = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) input += chunk;
  const pairs = z.array(z.object({ appointmentId: z.uuid(), name: z.string().trim().min(1).max(80) }))
    .min(1).parse(JSON.parse(input));
  const db = postgres(DATABASE_URL, { max: 1, onnotice: () => {} });
  try {
    const [staff] = await db`select id, role from staff_users where id = ${OPERATOR_ID} and clinic_id = ${CLINIC_ID}`;
    if (!staff) throw new Error("Unknown operator");
    for (const [index, pair] of pairs.entries()) {
      const result = await refileAppointment(db, { kind: "staff", id: staff.id }, staff.role,
        CLINIC_ID, pair.appointmentId, pair.name, apply);
      console.log(index + 1, apply ? (result.changed ? "updated" : "unchanged") : "preview",
        result.from, "→", result.to);
    }
  } finally { await db.end(); }
}

main().catch(() => { console.error("Refile stopped. Check inputs and operator access."); process.exitCode = 1; });
