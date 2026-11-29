import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createTaskManager } from "./tasks.js";
import { AXI_TASKS_TEST_DIR, mkdtempTracked, trackManager } from "./tasks.test-helpers.js";

test("daemon migrates legacy task history to SQLite at startup", () => {
  const stateDir = mkdtempTracked(AXI_TASKS_TEST_DIR);
  const legacy = [{ id: "oc_legacy_sqlite", status: "done", prompt: "preserve me" }];
  fs.writeFileSync(path.join(stateDir, "tasks.json"), JSON.stringify(legacy));
  const manager = trackManager(createTaskManager({ stateDir, sandboxEnabled: false }));
  assert.ok(fs.existsSync(path.join(stateDir, "tasks.sqlite")), "migration publishes the SQLite database");
  assert.equal(manager.status("oc_legacy_sqlite").status, "done");
});
