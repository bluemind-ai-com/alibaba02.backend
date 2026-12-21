import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

test("isolated report command logs PDF and never sends without the explicit flag", () => {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL("../accounting-send-test.mjs", import.meta.url))], { encoding: "utf8", env: { ...process.env, RESEND_API_KEY: "", MAIL_FROM: "" } });
  assert.equal(result.status, 0, result.stderr);
  const stages = result.stdout.trim().split("\n").map(line => JSON.parse(line).stage);
  assert.deepEqual(stages, ["started", "fixture_verified", "pdf_created", "not_sent"]);
});

test("legacy send command reports missing Resend configuration and exits nonzero", () => {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL("../accounting-test-run.mjs", import.meta.url)), "--send-test-email"], { encoding: "utf8", env: { ...process.env, RESEND_API_KEY: "", MAIL_FROM: "" } });
  assert.equal(result.status, 1);
  const stages = result.stdout.trim().split("\n").map(line => JSON.parse(line).stage);
  assert.deepEqual(stages, ["started", "fixture_verified", "pdf_created", "environment_checked", "fatal"]);
});
