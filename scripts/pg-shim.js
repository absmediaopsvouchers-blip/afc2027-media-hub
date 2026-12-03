'use strict';

/**
 * Map the slice of the node-postgres API that src/store/pg-store.js actually
 * uses onto PGlite, which is real PostgreSQL compiled to WASM (it reports
 * itself as PostgreSQL 19.0).
 *
 * pg-store requires 'pg' lazily inside init(), so injecting this into
 * require.cache before the first init() call makes the production adapter talk
 * to a genuine Postgres parser, planner, transaction engine and constraint
 * machinery. Nothing about SQL semantics is emulated here -- only the socket is
 * replaced -- which is what lets scripts/verify-pg.js check the migration and
 * every method for real without a database server.
 *
 * The used surface is small: new Pool({...}), pool.query(text, params),
 * pool.connect() -> client.query / client.release().
 */

const { PGlite } = require('@electric-sql/pglite');

let db = null;
let ready = null;
const log = [];

async function open() {
  if (!ready) ready = PGlite.create().then((d) => { db = d; return d; });
  return ready;
}

/** PGlite answers with { rows, fields, affectedRows }; pg callers read rowCount. */
function shape(res) {
  if (!res) return { rows: [], rowCount: 0, fields: [] };
  return {
    rows: res.rows || [],
    rowCount: res.affectedRows != null ? res.affectedRows : (res.rows ? res.rows.length : 0),
    fields: res.fields || [],
  };
}

async function run(text, params) {
  await open();
  const sql = String(text);
  log.push(sql);
  // node-postgres sends a parameterless query over the SIMPLE protocol, which
  // allows several statements in one string -- and the migration relies on
  // that, passing whole DDL blocks. PGlite's query() speaks the EXTENDED
  // protocol and refuses multiple commands, so parameterless calls go through
  // exec(), which is the simple protocol and returns one result per statement.
  if (params === undefined || params === null) {
    const all = await db.exec(sql);
    return shape(all && all.length ? all[all.length - 1] : null);
  }
  return shape(await db.query(sql, params));
}

// PGlite is a single connection, so a "pooled client" is the same database.
// That is fine here: the adapter only uses a client to hold one transaction.
class Client {
  query(text, params) { return run(text, params); }
  release() {}
  end() { return Promise.resolve(); }
}

class Pool {
  constructor(config) { this.config = config || {}; }
  query(text, params) { return run(text, params); }
  connect() { return Promise.resolve(new Client()); }
  end() { return db ? db.close() : Promise.resolve(); }
}

module.exports = { Pool, Client, __log: log, __raw: () => db, __open: open };
