import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { openTaskStore } from "./task-store.js";

const DATABASE = "tasks.sqlite";
const LEGACY = "tasks.json";
const STALE_HISTORY = '[{"id":"stale"}]';
const PROMPT = "prompt";
const RESUME_ENV = "resumeEnv";
const MARKER = ".tasks.sqlite-migrated";
const UPDATE_DETAILS = "UPDATE tasks SET details = ? WHERE id = ?";
const require = createRequire(import.meta.url);
function sqlite() {
  try { return require("node:sqlite").DatabaseSync; } catch (error) {
    if (error.code !== "ERR_UNKNOWN_BUILTIN_MODULE" && error.code !== "MODULE_NOT_FOUND") throw error;
    return require("better-sqlite3");
  }
}

function directory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "taskferry-store-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("migration retains every field and legacy file and reopening uses database", (t) => {
  const dir = directory(t);
  const records = [
    { id: "a", status: "done", prompt: "x".repeat(10000), originalPrompt: null, extra: { nested: [1, null] } },
    { id: "b", resumeEnv: { A: "b" }, extra: false },
  ];
  const legacy = JSON.stringify(records, null, 2);
  fs.writeFileSync(path.join(dir, LEGACY), legacy);
  let store = openTaskStore(dir);
  const loaded = store.load();
  assert.deepEqual(JSON.parse(JSON.stringify(loaded)), records);
  assert.equal(fs.readFileSync(path.join(dir, LEGACY), "utf8"), legacy);
  assert.equal(fs.statSync(path.join(dir, DATABASE)).mode & 0o777, 0o600);
  assert.equal(Object.hasOwn(loaded[0], RESUME_ENV), false);
  assert.equal(Object.getOwnPropertyDescriptor(loaded[0], PROMPT).enumerable, true);
  assert.equal(Object.getOwnPropertyDescriptor(loaded[0], PROMPT).configurable, true);
  store.close();
  fs.writeFileSync(path.join(dir, LEGACY), "broken");
  store = openTaskStore(dir);
  assert.deepEqual(JSON.parse(JSON.stringify(store.load())), records);
  store.close();
});

test("load, snapshot and metadata updates do not read details", (t) => {
  const dir = directory(t);
  const store = openTaskStore(dir);
  store.saveMany([{ id: "one", status: "queued", prompt: "secret" }], []);
  const db = new (sqlite())(path.join(dir, DATABASE));
  db.prepare(UPDATE_DETAILS).run("not JSON", "one");
  db.close();
  const task = store.load()[0];
  assert.deepEqual(store.snapshot(), new Map([["one", { status: "queued" }]]));
  task.status = "done";
  store.saveMany([task], []);
  assert.throws(() => task.prompt, /Invalid details/);
  store.close();
  const reopened = openTaskStore(dir);
  assert.throws(() => reopened.load()[0].prompt, /Invalid details/);
  reopened.close();
});


test("updates, removals, deletions and compact preserve detail presence", (t) => {
  const dir = directory(t);
  const store = openTaskStore(dir);
  const original = { id: "one", prompt: "old", originalPrompt: null };
  store.saveMany([original, { id: "two", prompt: "delete" }], []);
  store.compact(original);
  assert.equal(typeof Object.getOwnPropertyDescriptor(original, PROMPT).get, "function");
  original.prompt = "new";
  delete original.originalPrompt;
  original.resumeEnv = { A: "1" };
  assert.throws(() => store.compact(original));
  store.saveMany([original], ["two"]);
  store.compact(original);
  assert.deepEqual(JSON.parse(JSON.stringify(store.load())), [{ id: "one", prompt: "new", resumeEnv: { A: "1" } }]);
  store.close();
});

test("object-valued lazy details retain nested mutations through save and compact", (t) => {
  const dir = directory(t);
  const store = openTaskStore(dir);
  store.saveMany([{ id: "nested", resumeEnv: { A: "before", nested: { key: "old" } } }], []);
  const task = store.load()[0];
  const environment = task.resumeEnv;
  environment.A = "after";
  environment.nested.key = "new";
  assert.equal(task.resumeEnv, environment);
  assert.throws(() => store.compact(task), /unsaved/);
  store.saveMany([task], []);
  store.compact(task);
  assert.deepEqual(task.resumeEnv, { A: "after", nested: { key: "new" } });
  task.resumeEnv = { replaced: "yes" };
  store.saveMany([task], []);
  delete task.resumeEnv;
  store.saveMany([task], []);
  assert.equal(Object.hasOwn(store.load()[0], RESUME_ENV), false);
  store.close();
});

test("missing authoritative database cannot reimport retained legacy JSON", (t) => {
  const dir = directory(t);
  const legacy = '[{"id":"legacy","status":"old"}]';
  fs.writeFileSync(path.join(dir, LEGACY), legacy);
  const store = openTaskStore(dir);
  store.saveMany([{ id: "legacy", status: "new" }], []);
  store.close();
  fs.unlinkSync(path.join(dir, DATABASE));
  assert.throws(() => openTaskStore(dir), /missing|migration/i);
  assert.equal(fs.readFileSync(path.join(dir, LEGACY), "utf8"), legacy);
  assert.equal(fs.existsSync(path.join(dir, DATABASE)), false);
});

test("missing empty database cannot be silently recreated", (t) => {
  const dir = directory(t);
  const store = openTaskStore(dir);
  store.close();
  fs.unlinkSync(path.join(dir, DATABASE));
  assert.throws(() => openTaskStore(dir), /missing|migration/i);
});

test("interrupted migration marker preserves source and requires recovery", (t) => {
  const dir = directory(t);
  const legacy = '[{"id":"pending"}]';
  fs.writeFileSync(path.join(dir, LEGACY), legacy);
  fs.writeFileSync(path.join(dir, MARKER), "");
  assert.throws(() => openTaskStore(dir), /missing|migration/i);
  assert.equal(fs.readFileSync(path.join(dir, LEGACY), "utf8"), legacy);
  assert.equal(fs.existsSync(path.join(dir, DATABASE)), false);
});

test("interrupted publication recovers the durable candidate, not legacy JSON", (t) => {
  const dir = directory(t);
  const store = openTaskStore(dir);
  store.saveMany([{ id: "durable", prompt: "kept" }], []);
  store.close();
  const candidate = `.tasks.sqlite-${process.pid}-${"a".repeat(32)}`;
  fs.renameSync(path.join(dir, DATABASE), path.join(dir, candidate));
  fs.writeFileSync(path.join(dir, MARKER), `taskferry-migration-v1:${candidate}`);
  fs.writeFileSync(path.join(dir, LEGACY), STALE_HISTORY);
  const recovered = openTaskStore(dir);
  assert.deepEqual(JSON.parse(JSON.stringify(recovered.load())), [{ id: "durable", prompt: "kept" }]);
  recovered.close();
  fs.unlinkSync(path.join(dir, DATABASE));
  assert.throws(() => openTaskStore(dir), /missing|migration/i);
});

test("recovery rejects a corrupt durable candidate without using legacy JSON", (t) => {
  const dir = directory(t);
  const store = openTaskStore(dir);
  store.saveMany([{ id: "durable", prompt: "kept" }], []);
  store.close();
  const db = new (sqlite())(path.join(dir, DATABASE));
  db.prepare(UPDATE_DETAILS).run("broken", "durable");
  db.close();
  const candidate = `.tasks.sqlite-${process.pid}-${"c".repeat(32)}`;
  fs.renameSync(path.join(dir, DATABASE), path.join(dir, candidate));
  fs.writeFileSync(path.join(dir, MARKER), `taskferry-migration-v1:${candidate}`);
  fs.writeFileSync(path.join(dir, LEGACY), STALE_HISTORY);
  assert.throws(() => openTaskStore(dir), /Invalid task record/);
  assert.equal(fs.existsSync(path.join(dir, DATABASE)), false);
  assert.equal(fs.existsSync(path.join(dir, candidate)), true);
});

test("a competing publication is never overwritten or later replaced by the pending candidate", (t) => {
  const dir = directory(t);
  const competingDir = directory(t);
  const competing = openTaskStore(competingDir);
  competing.saveMany([{ id: "winner", status: "committed" }], []);
  competing.close();
  fs.writeFileSync(path.join(dir, LEGACY), STALE_HISTORY);
  const link = fs.linkSync;
  fs.linkSync = function (source, destination) {
    if (destination === path.join(dir, DATABASE)) {
      fs.copyFileSync(path.join(competingDir, DATABASE), destination, fs.constants.COPYFILE_EXCL);
    }
    return link.call(this, source, destination);
  };
  t.after(() => { fs.linkSync = link; });
  const store = openTaskStore(dir);
  assert.deepEqual(store.load(), [{ id: "winner", status: "committed" }]);
  store.close();
  fs.linkSync = link;
  fs.unlinkSync(path.join(dir, DATABASE));
  assert.throws(() => openTaskStore(dir), /missing|migration/i);
});

test("an interruption after sealing the marker cannot resurrect the unpublished candidate", (t) => {
  const dir = directory(t);
  fs.writeFileSync(path.join(dir, LEGACY), '[{"id":"pending"}]');
  const link = fs.linkSync;
  fs.linkSync = function (source, destination) {
    if (destination === path.join(dir, DATABASE)) throw new Error("publication interrupted");
    return link.call(this, source, destination);
  };
  t.after(() => { fs.linkSync = link; });
  assert.throws(() => openTaskStore(dir), /publication interrupted/);
  fs.linkSync = link;
  assert.throws(() => openTaskStore(dir), /missing|migration/i);
  assert.equal(fs.existsSync(path.join(dir, DATABASE)), false);
});

test("initialization cleans abandoned temporary databases and journals", (t) => {
  const dir = directory(t);
  const orphan = `.tasks.sqlite-2147483647-${"b".repeat(32)}`;
  fs.writeFileSync(path.join(dir, orphan), "abandoned");
  fs.writeFileSync(path.join(dir, `${orphan}-journal`), "abandoned");
  fs.writeFileSync(path.join(dir, ".tasks.sqlite-unrelated"), "keep");
  const store = openTaskStore(dir);
  store.close();
  assert.equal(fs.existsSync(path.join(dir, orphan)), false);
  assert.equal(fs.existsSync(path.join(dir, `${orphan}-journal`)), false);
  assert.equal(fs.readFileSync(path.join(dir, ".tasks.sqlite-unrelated"), "utf8"), "keep");
});

test("cleanup does not remove a live initializer's temporary database or journal", (t) => {
  const dir = directory(t);
  const live = `.tasks.sqlite-${process.pid}-${"d".repeat(32)}`;
  fs.writeFileSync(path.join(dir, live), "live");
  fs.writeFileSync(path.join(dir, `${live}-journal`), "live journal");
  const store = openTaskStore(dir);
  store.close();
  assert.equal(fs.readFileSync(path.join(dir, live), "utf8"), "live");
  assert.equal(fs.readFileSync(path.join(dir, `${live}-journal`), "utf8"), "live journal");
});

test("concurrent initializers publish a single complete database", async (t) => {
  const dir = directory(t);
  const records = [{ id: "one", prompt: "preserved" }];
  fs.writeFileSync(path.join(dir, LEGACY), JSON.stringify(records));
  const program = `
    import { openTaskStore } from ${JSON.stringify(new URL("./task-store.js", import.meta.url).href)};
    process.send("ready");
    process.on("message", () => {
      try {
        const store = openTaskStore(${JSON.stringify(dir)});
        process.send({ records: JSON.parse(JSON.stringify(store.load())) });
        store.close();
      } catch (error) { process.send({ error: String(error.stack || error) }); }
      process.disconnect();
    });
  `;
  const children = Array.from({ length: 2 }, () =>
    spawn(process.execPath, ["--input-type=module", "-e", program], { stdio: ["ignore", "ignore", "inherit", "ipc"] }));
  t.after(() => { for (const child of children) child.kill(); });
  await Promise.all(children.map((child) => once(child, "message")));
  const results = children.map((child) => once(child, "message"));
  for (const child of children) child.send("go");
  for (const [result] of await Promise.all(results)) assert.deepEqual(result, { records });
});

test("compact does not read unchanged lazy details", (t) => {
  const dir = directory(t);
  const store = openTaskStore(dir);
  store.saveMany([{ id: "one", prompt: "secret" }], []);
  const task = store.load()[0];
  const db = new (sqlite())(path.join(dir, DATABASE));
  db.prepare(UPDATE_DETAILS).run("not JSON", "one");
  db.close();
  store.compact(task);
  assert.throws(() => task.prompt, /Invalid details/);
  store.close();
});

test("details combines persisted and modified lazy fields", (t) => {
  const dir = directory(t);
  const store = openTaskStore(dir);
  store.saveMany([{ id: "one", prompt: "a", originalPrompt: "b", resumeEnv: { A: "1" } }], []);
  const task = store.load()[0];
  task.prompt = "changed";
  delete task.originalPrompt;
  task.resumeEnv.A = "2";
  assert.deepEqual(store.details(task), { prompt: "changed", resumeEnv: { A: "2" } });
  store.close();
});

test("details preserves missing, undefined and null fields on unsaved and tracked tasks", (t) => {
  const dir = directory(t);
  const store = openTaskStore(dir);
  const missing = Reflect.get({}, "missing");
  assert.deepEqual(store.details({ id: "new", prompt: missing, originalPrompt: null }), {
    prompt: missing, originalPrompt: null,
  });
  store.saveMany([{ id: "one", prompt: "persisted" }], []);
  const task = store.load()[0];
  task.originalPrompt = missing;
  task.resumeEnv = null;
  delete task.prompt;
  assert.deepEqual(store.details(task), { originalPrompt: missing, resumeEnv: null });
  store.close();
});

test("failed saves roll back both upserts and deletions", (t) => {
  const dir = directory(t);
  const store = openTaskStore(dir);
  store.saveMany([{ id: "one", status: "before" }], []);
  assert.throws(() => store.saveMany([{ id: "one", status: "after" }, { id: "" }], ["one"]));
  assert.deepEqual(store.load(), [{ id: "one", status: "before" }]);
  store.close();
});

test("malformed legacy data fails closed without publishing a database", (t) => {
  for (const input of ["{", "{}", '[{"id":"a"},{"id":"a"}]', '[{"id":""}]', '[null]']) {
    const dir = directory(t);
    const file = path.join(dir, LEGACY);
    fs.writeFileSync(file, input);
    assert.throws(() => openTaskStore(dir));
    assert.equal(fs.readFileSync(file, "utf8"), input);
    assert.equal(fs.existsSync(path.join(dir, DATABASE)), false);
  }
});

test("corrupt existing database never falls back to legacy data", (t) => {
  const dir = directory(t);
  fs.writeFileSync(path.join(dir, DATABASE), "invalid");
  fs.writeFileSync(path.join(dir, LEGACY), '[{"id":"legacy"}]');
  assert.throws(() => openTaskStore(dir));
  assert.equal(fs.readFileSync(path.join(dir, DATABASE), "utf8"), "invalid");
});
