// Local operator utility. Read one password on stdin, never in argv or logs.
import postgres from "postgres";
import { hashPassword } from "../src/lib/password";

async function main() {
  const email = process.argv[2]?.trim();
  const { DATABASE_URL, CLINIC_ID } = process.env;
  if (!email || !DATABASE_URL || !CLINIC_ID || process.stdin.isTTY) {
    throw new Error("Provide a staff email, clinic database settings and a password on stdin");
  }
  let input = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) input += chunk;
  const password = input.replace(/\r?\n$/, "");
  if (password.trim().length < 16 || /[\r\n]/.test(password)) {
    throw new Error("Use a unique single-line password of at least 16 characters");
  }
  delete process.env.SCRYPT_COST;
  const hash = await hashPassword(password);
  const db = postgres(DATABASE_URL, { max: 1, onnotice: () => {} });
  try {
    const result = await db`update staff_users set password_hash = ${hash}
      where clinic_id = ${CLINIC_ID} and lower(email) = lower(${email})`;
    if (result.count !== 1) throw new Error("Staff account not found in this clinic");
    console.log("Staff password updated");
  } finally { await db.end(); }
}

main().catch(error => {
  console.error(error.code ? "Password update failed (" + error.code + ")" : error.message);
  process.exitCode = 1;
});
