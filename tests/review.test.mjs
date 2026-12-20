// Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { findSecrets } from "../scripts/gemini/secrets.mjs";

// ---------- secrets ----------
// Samples are joined from pieces, so this file holds no token-shaped text itself.
test("findSecrets finds known kinds and reports no value", () => {
  const cases = { "private-key": "-----BEGIN RSA " + "PRIVATE KEY-----", "aws-key": "AKIA" + "Q".repeat(16), "github-token": "ghp_" + "a1B2".repeat(9),
    "google-key": "AIza" + "a1B2c".repeat(7), "slack-token": "xoxb-" + "1234567890-abcdef", "stripe-key": "sk_live_" + "a1B2".repeat(6),
    "anthropic-key": "sk-ant-" + "a1B2".repeat(8), "openai-key": "sk-proj-" + "a1B2".repeat(8), "password": 'db_password = "hunter2-Kx9!"' };
  for (const [kind, text] of Object.entries(cases)) assert.deepEqual(findSecrets(`ok\n${text}\n`), [{ line: 2, kind }], kind);
});

test("findSecrets ignores placeholders and lookups", () => {
  for (const t of ['password = "changeme"', 'password = "xxxxxxxx"', 'api_key: "<your-key>"', 'token = "${TOKEN}"', "password = process.env.DB_PASSWORD",
    'password = os.environ["DB"]', 'password = ""', 'password_label = "Password"', "const token = readToken()", 'secret = "your_secret_here"',
    "password: string", 'type="password" name="user1234"', "token = nextToken2", 'password = "Enter your password"', 'password: "Password is required"', 'token: "Invalid token given"']) assert.deepEqual(findSecrets(t), [], t);
});

test("findSecrets accepts JSON, YAML, .ini and C defines", () => {
  for (const t of ['"apiKey": "Zk39-fjQ2-77ab"', "password: Zk39fjQ277ab", "secret=Zk39fjQ277ab", '#define WIFI_PASSWORD "Zk39fjQ2"',
    'const char* password = "Zk39fjQ2";', "DB_PASSWORD='correct horse 9'"]) assert.equal(findSecrets(t)[0]?.kind, "password", t);
});

test("findSecrets is quick on one very long line", () => {
  const t0 = Date.now();
  findSecrets("password".repeat(40000) + " ".repeat(40000));
  assert.ok(Date.now() - t0 < 2000);
});
