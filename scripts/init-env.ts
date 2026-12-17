// Create .env from .env.example with generated secrets, ready for a local run against the fake Zid.
// For a real Zid app, replace ZID_CLIENT_ID, ZID_CLIENT_SECRET, ZID_APP_ID and APP_BASE_URL afterwards.
//   npm run init-env
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

if (existsSync(".env")) {
  console.error(".env already exists: edit it, or delete it to start again.");
  process.exit(1);
}

const values: Record<string, string> = {
  ZID_CLIENT_ID: "local-client",
  ZID_CLIENT_SECRET: randomBytes(24).toString("base64url"),
  APP_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
  STATE_SECRET: randomBytes(32).toString("base64url"),
  WEBHOOK_SECRET: randomBytes(24).toString("base64url"),
};

const text = readFileSync(".env.example", "utf8")
  .split("\n")
  .map((line) => {
    const key = line.split("=")[0];
    return key in values && line.startsWith(`${key}=`) ? `${key}=${values[key]}` : line;
  })
  .join("\n");

writeFileSync(".env", text, { mode: 0o600 });
console.log("Created .env with generated secrets and local placeholder credentials.");
console.log("Local run: npm run build && npm run local");
console.log("Real Zid app: set APP_BASE_URL, ZID_CLIENT_ID, ZID_CLIENT_SECRET and ZID_APP_ID in .env first.");
