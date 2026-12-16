import { agentSql, sql } from "@/lib/db";

export const dynamic = "force-dynamic";

// Railway calls this before switching traffic. Keep the response generic and
// independent of Meta so an expired WhatsApp token cannot take down the CRM.
export async function GET() {
  const unavailable = () => new Response("unavailable", { status: 503 });
  const { CLINIC_ID, SESSION_SECRET, APP_URL } = process.env;
  if (!CLINIC_ID || !SESSION_SECRET || SESSION_SECRET.length < 32 || !APP_URL) return unavailable();
  try {
    const url = new URL(APP_URL);
    if (url.protocol !== "https:" || url.origin !== APP_URL) return unavailable();
    const [app, agent] = await Promise.all([
      sql`select 1 from clinics where id = ${CLINIC_ID}`,
      agentSql`select 1 from clinics where id = ${CLINIC_ID}
               and current_user = 'clinic_agent'
               and not has_table_privilege(current_user, 'prescriptions', 'INSERT')`,
    ]);
    if (!app.length || !agent.length) return unavailable();
    return new Response("ok");
  } catch {
    return unavailable();
  }
}
