// Read-only. Never send a message, log a token or echo a provider response.
const env = process.env;
const fail = message => { console.error(message); process.exitCode = 1; };
const token = env.WHATSAPP_TOKEN;
const number = env.WHATSAPP_PHONE_NUMBER_ID;
for (const key of ["WHATSAPP_TOKEN", "WHATSAPP_PHONE_NUMBER_ID", "WHATSAPP_APP_SECRET",
  "WHATSAPP_VERIFY_TOKEN", "CLINIC_ID", "APP_URL"]) {
  if (!env[key]?.trim()) fail(key + " is missing");
}

if (number && !/^\d+$/.test(number)) fail("Phone Number ID must be numeric");
if (token && /\s/.test(token)) fail("Use the raw token without spaces or a Bearer prefix");
if (token && !/\s/.test(token) && /^\d+$/.test(number ?? "")) {
  try {
    const response = await fetch("https://graph.facebook.com/v26.0/" + number + "?fields=id", {
      headers: { authorization: "Bearer " + token }, redirect: "error", signal: AbortSignal.timeout(10000),
    });
    const result = await response.json();
    if (response.ok && result.id === number) console.log("Meta can read the configured Phone Number ID");
    else {
      const code = result.error?.code;
      fail("Meta HTTP " + response.status + (Number.isInteger(code) ? ", code " + code : ""));
      if (code === 190) fail("Replace WHATSAPP_TOKEN with a valid System User token");
    }
  } catch { fail("Could not read the Meta Graph response"); }
}

if (env.APP_URL) {
  try {
    // Deliberately invalid token. Do not leak a real verify token to access logs.
    const url = new URL("/api/webhook/whatsapp?hub.mode=subscribe&hub.challenge=1&hub.verify_token=WRONG", env.APP_URL);
    if (url.protocol !== "https:") throw new Error();
    const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(10000) });
    if (response.status === 403 && await response.text() === "forbidden") {
      console.log("Webhook is reachable and rejected the invalid challenge");
    } else fail("Unexpected webhook HTTP " + response.status + " (expected app 403)");
  } catch { fail("Could not reach the HTTPS webhook"); }
}
