/** @typedef {{prepare: Function}} Database */

/** @param {Database} db @param {number} expectedVersion */
export function validateDatabase(db, expectedVersion) {
  const version = db.prepare("PRAGMA user_version").get().user_version;
  if (version !== expectedVersion) throw new Error("Unsupported or incomplete task database schema");
  /** @type {Array<{name: string, type: string, notnull: number, pk: number}>} */
  const columns = db.prepare("PRAGMA table_info(tasks)").all();
  const expected = [["id", "TEXT", 0, 1], ["metadata", "TEXT", 1, 0], ["details", "TEXT", 1, 0], ["detail_keys", "INTEGER", 1, 0]];
  if (columns.length !== expected.length || columns.some((col, i) =>
    col.name !== expected[i][0] || col.type.toUpperCase() !== expected[i][1] ||
    col.notnull !== expected[i][2] || col.pk !== expected[i][3])) {
    throw new Error("Invalid task database schema");
  }
  const invalid = db.prepare(`SELECT 1 AS invalid FROM tasks
    WHERE CASE WHEN json_valid(metadata) THEN
      id IS NULL OR typeof(id) != 'text' OR length(id) = 0
      OR json_type(metadata) != 'object'
      OR json_type(metadata, '$.id') IS NOT 'text' OR json_extract(metadata, '$.id') IS NOT id
      OR json_type(metadata, '$.prompt') IS NOT NULL
      OR json_type(metadata, '$.originalPrompt') IS NOT NULL
      OR json_type(metadata, '$.resumeEnv') IS NOT NULL
      OR typeof(detail_keys) != 'integer' OR detail_keys < 0 OR detail_keys > 7
    ELSE 1 END LIMIT 1`).get();
  if (invalid) throw new Error("Invalid task record in task store");
}

/** @param {Database} db */
export function validateDetails(db) {
  const check = db.prepare("PRAGMA quick_check").all();
  if (check.length !== 1 || Object.values(check[0])[0] !== "ok") throw new Error("Corrupt task database");
  const invalid = db.prepare(`SELECT 1 AS invalid FROM tasks
    WHERE CASE WHEN json_valid(details) THEN
      json_type(details) != 'object'
      OR detail_keys != ((json_type(details, '$.prompt') IS NOT NULL)
        + 2 * (json_type(details, '$.originalPrompt') IS NOT NULL)
        + 4 * (json_type(details, '$.resumeEnv') IS NOT NULL))
      OR EXISTS (SELECT 1 FROM json_each(details)
        WHERE key NOT IN ('prompt', 'originalPrompt', 'resumeEnv'))
    ELSE 1 END LIMIT 1`).get();
  if (invalid) throw new Error("Invalid task record in task store");
}
