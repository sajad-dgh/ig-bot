import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const directory = mkdtempSync(join(tmpdir(), "ig-bot-db-authorization-"));
process.on("exit", () => rmSync(directory, { recursive: true, force: true }));

function seedLegacyDatabase(path) {
  const legacy = new DatabaseSync(path);
  legacy.exec(`CREATE TABLE conversations (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, sender_id TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'idle', cart TEXT NOT NULL DEFAULT '[]', history TEXT NOT NULL DEFAULT '[]');
    INSERT INTO conversations(id,project_id,sender_id,history) VALUES ('legacy:300','old','300','["legacy"]');`);
  legacy.close();
}

function databaseSnapshot(path) {
  return [path, `${path}-wal`, `${path}-shm`].filter(existsSync)
    .map((file) => [file, createHash("sha256").update(readFileSync(file)).digest("hex")]);
}

function runStartup(databasePath, migrationOptIn = false) {
  const script = "await import('./src/index.ts'); const { retentionEnabled } = await import('./src/models/store.ts'); console.log('retentionEnabled=' + retentionEnabled);";
  const env = {
    PATH: process.env.PATH,
    DB_PATH: databasePath,
    SKIP_LISTEN: "1",
    VERIFY_TOKEN: "fixture-verify",
    META_APP_SECRET: "fixture-secret",
    OPENAI_API_KEY: "fixture-openai",
    PUBLIC_BASE_URL: "https://support.example.test",
    ...(migrationOptIn ? { ALLOW_EXISTING_DB_MIGRATIONS: "1" } : {}),
  };
  return spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: process.cwd(), env, encoding: "utf8",
  });
}

test("unapproved legacy startup leaves database and SQLite sidecars byte-identical", () => {
  const original = join(directory, "legacy.db");
  const authorizedCopy = join(directory, "authorized-copy.db");
  seedLegacyDatabase(original);
  copyFileSync(original, authorizedCopy);

  const before = databaseSnapshot(original);
  const refused = runStartup(original);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /ALLOW_EXISTING_DB_MIGRATIONS=1/);
  assert.deepEqual(databaseSnapshot(original), before);

  const untouched = new DatabaseSync(original, { readOnly: true });
  assert.equal(untouched.prepare("SELECT history FROM conversations WHERE id='legacy:300'").get().history, '["legacy"]');
  untouched.close();

  const migrated = runStartup(authorizedCopy, true);
  assert.equal(migrated.status, 0, migrated.stderr);
  assert.match(migrated.stdout, /retentionEnabled=false/);
  const migratedDb = new DatabaseSync(authorizedCopy, { readOnly: true });
  assert.ok(migratedDb.prepare("PRAGMA table_info(conversations)").all().some(({ name }) => name === "account"));
  assert.equal(migratedDb.prepare("SELECT history FROM conversations WHERE id='legacy:300'").get().history, '["legacy"]');
  migratedDb.close();
});

test("subscribe check and inspect avoid the writable store", () => {
  const guarded = join(directory, "diagnostic.db");
  seedLegacyDatabase(guarded);
  const before = databaseSnapshot(guarded);
  for (const mode of ["--check", "--inspect"]) {
    const script = `globalThis.fetch = async () => Response.json({ user_id: "123", username: "penguin.132550" }); process.argv.push(${JSON.stringify(mode)}); await import('./src/subscribe.ts');`;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: process.cwd(),
      env: { PATH: process.env.PATH, DB_PATH: guarded, ACCESS_TOKEN: "IG-fixture-token" },
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
  }
  assert.deepEqual(databaseSnapshot(guarded), before);
});

test("new and in-memory databases initialize without migration approval", () => {
  for (const path of [join(directory, "new.db"), ":memory:"]) {
    const initialized = runStartup(path);
    assert.equal(initialized.status, 0, initialized.stderr);
    assert.match(initialized.stdout, /retentionEnabled=true/);
  }
});
