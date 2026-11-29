import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import { errCode } from "./errors.js";
import { validateDatabase, validateDetails } from "./task-store-validation.js";

/** @typedef {Record<string, any>} TaskRecord */
/** @typedef {{exec: Function, prepare: Function, close: Function}} Database */
/** @typedef {{id: string, keys: number, dirty: Map<string, any>, getters: Map<string, Function>}} LazyState */

const require = createRequire(import.meta.url);
const DETAIL_FIELDS = ["prompt", "originalPrompt", "resumeEnv"];
const VERSION = 1;
const MARKER = ".tasks.sqlite-migrated";
const PENDING_PREFIX = "taskferry-migration-v1:";
const TEMP_NAME = /^\.tasks\.sqlite-([1-9]\d*)-[a-f0-9]{32}$/;
const INVALID_METADATA = "Invalid task metadata in task store";
/** @param {object} object @param {string} key */
const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

function databaseConstructor() {
  try {
    return require("node:sqlite").DatabaseSync;
  } catch (error) {
    if (errCode(error) !== "ERR_UNKNOWN_BUILTIN_MODULE" && errCode(error) !== "MODULE_NOT_FOUND") throw error;
    return require("better-sqlite3");
  }
}

/** @param {string} text @param {string} label @returns {TaskRecord} */
function parseObject(text, label) {
  let value;
  try { value = JSON.parse(text); } catch { throw new Error(`Invalid ${label} JSON in task store`); }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Invalid ${label} object in task store`);
  }
  return value;
}

/** @param {unknown} id @returns {id is string} */
function validId(id) {
  return typeof id === "string" && id.length > 0;
}

/** @param {TaskRecord} task */
function splitTask(task) {
  if (!task || typeof task !== "object" || Array.isArray(task) || !validId(task.id)) {
    throw new Error("Task must be an object with a nonempty string id");
  }
  const metadata = Object.create(null);
  for (const key of Object.keys(task)) {
    if (!DETAIL_FIELDS.includes(key)) metadata[key] = task[key];
  }
  return metadata;
}

/** @param {TaskRecord} task */
function detailsOf(task) {
  const details = Object.create(null);
  for (const field of DETAIL_FIELDS) if (own(task, field)) details[field] = task[field];
  const text = JSON.stringify(details);
  const normalized = parseObject(text, "details");
  return { text, keys: detailKeys(normalized) };
}

/** @param {TaskRecord} details */
function detailKeys(details) {
  return DETAIL_FIELDS.reduce((bits, field, index) => bits | (own(details, field) ? 1 << index : 0), 0);
}

/** @param {string} file */
function syncFile(file) {
  const fd = fs.openSync(file, "r");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

/** @template T @param {Database} db @param {() => T} action @returns {T} */
function transaction(db, action) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = action();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* Preserve the original failure. */ }
    throw error;
  }
}

/** @param {any} Database @param {string} filename @param {TaskRecord[]} records */
function createDatabase(Database, filename, records) {
  const db = new Database(filename);
  try {
    db.exec(`PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL;
      CREATE TABLE tasks (id TEXT PRIMARY KEY, metadata TEXT NOT NULL, details TEXT NOT NULL, detail_keys INTEGER NOT NULL);
      PRAGMA user_version = ${VERSION};`);
    const insert = db.prepare("INSERT INTO tasks (id, metadata, details, detail_keys) VALUES (?, ?, ?, ?)");
    transaction(db, () => {
      for (const record of records) {
        const metadata = splitTask(record);
        const details = detailsOf(record);
        insert.run(record.id, JSON.stringify(metadata), details.text, details.keys);
      }
      if (db.prepare("SELECT count(*) AS count FROM tasks").get().count !== records.length) throw new Error("Task migration count mismatch");
      const verify = db.prepare("SELECT metadata, details, detail_keys FROM tasks WHERE id = ?");
      for (const record of records) {
        const row = verify.get(record.id);
        const details = detailsOf(record);
        if (!row || row.metadata !== JSON.stringify(splitTask(record)) ||
            row.details !== details.text || row.detail_keys !== details.keys) {
          throw new Error("Task migration verification failed");
        }
      }
    });
  } finally {
    db.close();
  }
}

/** @param {string} filename */
function unlinkIfPresent(filename) {
  try { fs.unlinkSync(filename); } catch (error) {
    if (errCode(error) !== "ENOENT") throw error;
  }
}

/** @param {string} stateDir */
function ensureMarker(stateDir) {
  const marker = path.join(stateDir, MARKER);
  try {
    const fd = fs.openSync(marker, "wx", 0o600);
    fs.closeSync(fd);
  } catch (error) {
    if (errCode(error) !== "EEXIST") throw error;
  }
  syncFile(marker);
  syncFile(stateDir);
}

/** @param {string} stateDir @returns {TaskRecord[]} */
function readLegacy(stateDir) {
  let source;
  try { source = fs.readFileSync(path.join(stateDir, "tasks.json"), "utf8"); } catch (error) {
    if (errCode(error) === "ENOENT") return [];
    throw error;
  }
  let records;
  try { records = JSON.parse(source); } catch { throw new Error("Invalid legacy task JSON"); }
  if (!Array.isArray(records)) throw new Error("Legacy tasks must be an array");
  const ids = new Set();
  for (const record of records) {
    splitTask(record);
    if (ids.has(record.id)) throw new Error("Duplicate legacy task id");
    ids.add(record.id);
  }
  return records;
}

/** @param {string} base */
function abandonedTemporaryFile(base) {
  const match = TEMP_NAME.exec(base);
  if (!match) return false;
  const pid = Number(match[1]);
  if (!Number.isSafeInteger(pid) || pid > 2147483647) return false;
  // Older initializers did not take the SQLite lock; PID reuse also fails safe.
  try { process.kill(pid, 0); return false; } catch (error) {
    return errCode(error) === "ESRCH";
  }
}

/** @param {string} stateDir @param {string} [keep] */
function cleanTemporaryFiles(stateDir, keep) {
  for (const name of fs.readdirSync(stateDir)) {
    const base = name.replace(/-(?:journal|wal|shm)$/, "").replace(/\.marker$/, "");
    if (base !== keep && abandonedTemporaryFile(base)) unlinkIfPresent(path.join(stateDir, name));
  }
}

/** @param {string} stateDir */
function finalizeMarker(stateDir) {
  const marker = path.join(stateDir, MARKER);
  const temp = path.join(stateDir, `.tasks.sqlite-${process.pid}-${crypto.randomBytes(16).toString("hex")}.marker`);
  try {
    fs.closeSync(fs.openSync(temp, "wx", 0o600));
    syncFile(temp);
    fs.renameSync(temp, marker);
    syncFile(stateDir);
  } finally { unlinkIfPresent(temp); }
}

/** @param {string} stateDir @param {string} candidate @param {string} filename */
function publishCandidate(stateDir, candidate, filename) {
  // Once publication is possible the candidate must never be recovered again:
  // a competing, non-cooperating initializer may win the destination.
  finalizeMarker(stateDir);
  try {
    fs.linkSync(candidate, filename);
    syncFile(stateDir);
  } catch (error) {
    if (errCode(error) !== "EEXIST") throw error;
  }
  unlinkIfPresent(candidate);
  unlinkIfPresent(`${candidate}-journal`);
}

/** @param {string} stateDir */
function sealExistingMarker(stateDir) {
  const marker = path.join(stateDir, MARKER);
  ensureMarker(stateDir);
  if (fs.readFileSync(marker, "utf8").startsWith(PENDING_PREFIX)) finalizeMarker(stateDir);
}

/** @param {any} Database @param {string} stateDir @param {string} filename */
function initializeLocked(Database, stateDir, filename) {
  if (fs.existsSync(filename)) {
    sealExistingMarker(stateDir);
    cleanTemporaryFiles(stateDir);
    return;
  }
  const marker = path.join(stateDir, MARKER);
  let pending;
  try { pending = fs.readFileSync(marker, "utf8"); } catch (error) {
    if (errCode(error) !== "ENOENT") throw error;
  }
  if (pending !== undefined) {
    const name = pending.startsWith(PENDING_PREFIX) ? pending.slice(PENDING_PREFIX.length) : "";
    if (!TEMP_NAME.test(name)) throw new Error("Task database is missing after migration");
    const candidate = path.join(stateDir, name);
    cleanTemporaryFiles(stateDir, name);
    if (!fs.existsSync(candidate)) throw new Error("Task database is missing after migration");
    const db = new Database(candidate, { readonly: false, fileMustExist: true, allowExtension: false });
    try {
      validateDatabase(db, VERSION);
      validateDetails(db);
    } finally { db.close(); }
    publishCandidate(stateDir, candidate, filename);
    return;
  }
  cleanTemporaryFiles(stateDir);
  const records = readLegacy(stateDir);
  const name = `.tasks.sqlite-${process.pid}-${crypto.randomBytes(16).toString("hex")}`;
  const temp = path.join(stateDir, name);
  const markerTemp = `${temp}.marker`;
  let markerPublished = false;
  fs.closeSync(fs.openSync(temp, "wx", 0o600));
  try {
    createDatabase(Database, temp, records);
    syncFile(temp);
    fs.writeFileSync(markerTemp, PENDING_PREFIX + name, { flag: "wx", mode: 0o600 });
    syncFile(markerTemp);
    fs.linkSync(markerTemp, marker);
    markerPublished = true;
    syncFile(stateDir);
    publishCandidate(stateDir, temp, filename);
  } finally {
    unlinkIfPresent(markerTemp);
    if (!markerPublished) {
      unlinkIfPresent(temp);
      unlinkIfPresent(`${temp}-journal`);
    }
  }
}

/** @param {any} Database @param {string} stateDir @param {string} filename */
function initialize(Database, stateDir, filename) {
  // SQLite's own process-safe lock survives crashes without stale PID locks.
  const existing = fs.existsSync(filename);
  const lock = new Database(path.join(stateDir, ".tasks.sqlite-init-lock"));
  try {
    lock.exec(`PRAGMA busy_timeout = ${existing ? 0 : 600000}`);
    try {
      transaction(lock, () => initializeLocked(Database, stateDir, filename));
    } catch (error) {
      const code = errCode(error);
      const sqliteBusy = error && typeof error === "object" && "errcode" in error && error.errcode === 5;
      const busy = code === "SQLITE_BUSY" || sqliteBusy;
      if (!busy) throw error;
      if (!existing || !fs.existsSync(filename)) {
        throw new Error("Timed out waiting for task database initialization", { cause: error });
      }
    }
  } finally { lock.close(); }
}


/** @param {number} keys */
function validKeys(keys) { return Number.isInteger(keys) && keys >= 0 && keys <= 7; }

/** @param {Database} db */
function createLazyAccess(db) {
  const statement = db.prepare("SELECT details, detail_keys FROM tasks WHERE id = ?");
  /** @type {WeakMap<object, LazyState>} */
  const tracked = new WeakMap();

  /** @param {string} id */
  function rowDetails(id) {
    const row = statement.get(id);
    if (!row) throw new Error("Task no longer exists in task store");
    const value = parseObject(row.details, "details");
    if (!validKeys(row.detail_keys) || detailKeys(value) !== row.detail_keys) {
      throw new Error("Invalid task details in task store");
    }
    if (Object.keys(value).some((key) => !DETAIL_FIELDS.includes(key))) {
      throw new Error("Invalid task details in task store");
    }
    return value;
  }

  /** @param {TaskRecord} task @param {string} id @param {number} keys */
  function attach(task, id, keys) {
    /** @type {LazyState} */
    const state = { id, keys, dirty: new Map(), getters: new Map() };
    for (let i = 0; i < DETAIL_FIELDS.length; i++) {
      const field = DETAIL_FIELDS[i];
      if (!(keys & (1 << i))) continue;
      const existing = Object.getOwnPropertyDescriptor(task, field);
      const getter = () => {
        if (state.dirty.has(field)) return state.dirty.get(field);
        const value = rowDetails(state.id)[field];
        if (value !== null && typeof value === "object") state.dirty.set(field, value);
        return value;
      };
      Object.defineProperty(task, field, {
        enumerable: existing ? existing.enumerable : true,
        configurable: true,
        get: getter,
        set(value) { state.dirty.set(field, value); },
      });
      state.getters.set(field, getter);
    }
    tracked.set(task, state);
  }
  return { rowDetails, attach, tracked };
}

/** @param {TaskRecord} task @param {LazyState | undefined} state */
function unchangedDetails(task, state) {
  if (!state || state.id !== task.id || state.dirty.size) return false;
  for (let i = 0; i < DETAIL_FIELDS.length; i++) {
    const field = DETAIL_FIELDS[i];
    const descriptor = Object.getOwnPropertyDescriptor(task, field);
    const present = Boolean(state.keys & (1 << i));
    if (present !== Boolean(descriptor)) return false;
    if (present && descriptor?.get !== state.getters.get(field)) return false;
  }
  return true;
}

/** @param {TaskRecord} row */
function metadataFromRow(row) {
  const task = parseObject(row.metadata, "metadata");
  if (!validId(row.id) || task.id !== row.id || !validKeys(row.detail_keys)) {
    throw new Error(INVALID_METADATA);
  }
  if (DETAIL_FIELDS.some((field) => own(task, field))) throw new Error(INVALID_METADATA);
  return task;
}

/** @param {Database} db */
function createStore(db) {
  const lazy = createLazyAccess(db);
  const upsert = db.prepare(`INSERT INTO tasks (id, metadata, details, detail_keys) VALUES (?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET metadata=excluded.metadata, details=excluded.details, detail_keys=excluded.detail_keys`);
  const metadataUpdate = db.prepare("UPDATE tasks SET metadata = ? WHERE id = ?");
  const remove = db.prepare("DELETE FROM tasks WHERE id = ?");

  /** @param {TaskRecord} task @param {string} field @param {LazyState | undefined} state @param {TaskRecord | undefined} durable */
  function detailValue(task, field, state, durable) {
    const descriptor = Object.getOwnPropertyDescriptor(task, field);
    if (!state || !durable) return task[field];
    if (!state.getters.has(field) || descriptor?.get !== state.getters.get(field)) return task[field];
    const value = state.dirty.has(field) ? state.dirty.get(field) : durable[field];
    if (value !== null && typeof value === "object") state.dirty.set(field, value);
    return value;
  }

  /** @param {TaskRecord} task */
  function details(task) {
    const state = lazy.tracked.get(task);
    const durable = state && state.id === task.id ? lazy.rowDetails(state.id) : undefined;
    /** @type {TaskRecord} */
    const result = {};
    for (const field of DETAIL_FIELDS) {
      if (own(task, field)) result[field] = detailValue(task, field, state, durable);
    }
    return result;
  }

  /** @param {TaskRecord} task */
  function saveTask(task) {
    const metadata = JSON.stringify(splitTask(task));
    if (unchangedDetails(task, lazy.tracked.get(task))) {
      const result = metadataUpdate.run(metadata, task.id);
      if (Number(result.changes) !== 1) throw new Error("Task no longer exists in task store");
      return;
    }
    const text = JSON.stringify(details(task));
    const normalized = parseObject(text, "details");
    upsert.run(task.id, metadata, text, detailKeys(normalized));
  }

  return {
    details,
    load() {
      /** @type {TaskRecord[]} */
      const rows = db.prepare("SELECT id, metadata, detail_keys FROM tasks ORDER BY rowid").all();
      return rows.map((row) => {
        const task = metadataFromRow(row);
        lazy.attach(task, row.id, row.detail_keys);
        return task;
      });
    },
    /** @param {Iterable<TaskRecord>} tasks @param {Iterable<string>} deletedIds */
    saveMany(tasks, deletedIds) {
      transaction(db, () => {
        for (const task of tasks) saveTask(task);
        for (const id of deletedIds) {
          if (!validId(id)) throw new Error("Invalid deleted task id");
          remove.run(id);
        }
      });
    },
    snapshot() {
      const result = new Map();
      for (const row of db.prepare("SELECT id, metadata FROM tasks").all()) {
        const task = parseObject(row.metadata, "metadata");
        if (!validId(row.id) || task.id !== row.id) throw new Error(INVALID_METADATA);
        result.set(row.id, { status: task.status });
      }
      return result;
    },
    /** @param {TaskRecord} task */
    compact(task) {
      splitTask(task);
      if (unchangedDetails(task, lazy.tracked.get(task))) return;
      const text = JSON.stringify(details(task));
      const current = { text, keys: detailKeys(parseObject(text, "details")) };
      const durable = lazy.rowDetails(task.id);
      if (current.text !== JSON.stringify(durable)) throw new Error("Cannot compact unsaved task details");
      for (const field of DETAIL_FIELDS) {
        const descriptor = Object.getOwnPropertyDescriptor(task, field);
        if (descriptor && !descriptor.configurable) throw new Error("Cannot compact non-configurable task details");
      }
      lazy.attach(task, task.id, current.keys);
    },
    close() { db.close(); },
  };
}

/** @param {string} stateDir */
export function openTaskStore(stateDir) {
  const Database = databaseConstructor();
  const filename = path.join(stateDir, "tasks.sqlite");
  initialize(Database, stateDir, filename);
  const db = new Database(filename, { readonly: false, fileMustExist: true, allowExtension: false });
  try {
    validateDatabase(db, VERSION);
    sealExistingMarker(stateDir);
    db.exec("PRAGMA synchronous = FULL");
    return createStore(db);
  } catch (error) {
    db.close();
    throw error;
  }
}
