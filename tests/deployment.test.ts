import test, { after } from "node:test";
import assert from "node:assert/strict";
import { closeAll, reset, seed } from "./helpers";
import { sql, agentSql } from "../src/lib/db";
import { GET as health } from "../src/app/api/health/route";
import { GET as handshake } from "../src/app/api/webhook/whatsapp/route";

after(async () => { await Promise.all([closeAll(), sql.end(), agentSql.end()]); });

test("readiness checks both clinic connections and deployment settings", async () => {
  await reset();
  const { clinicId } = await seed();
  const saved = process.env;
  try {
    process.env = { ...saved, APP_URL: "https://example.org", SESSION_SECRET: "x".repeat(32), CLINIC_ID: clinicId };
    assert.equal((await health()).status, 200);
    process.env.CLINIC_ID = "00000000-0000-0000-0000-000000000000";
    assert.equal((await health()).status, 503);
    process.env.CLINIC_ID = clinicId;
    process.env.SESSION_SECRET = "short";
    assert.equal((await health()).status, 503);
    process.env.SESSION_SECRET = "x".repeat(32);
    process.env.APP_URL = "http://localhost:3000";
    assert.equal((await health()).status, 503);
  } finally { process.env = saved; }
});

test("Meta handshake requires a configured, matching token and echoes the challenge", async () => {
  const saved = process.env;
  const request = (token: string) => new Request(
    "https://example.org/api/webhook/whatsapp?hub.mode=subscribe&hub.challenge=123&hub.verify_token=" + token);
  try {
    process.env = { ...saved, WHATSAPP_VERIFY_TOKEN: "" };
    assert.equal(handshake(request("")).status, 403);
    process.env.WHATSAPP_VERIFY_TOKEN = "test";
    assert.equal(handshake(request("wrong")).status, 403);
    assert.equal(await handshake(request("test")).text(), "123");
  } finally { process.env = saved; }
});
