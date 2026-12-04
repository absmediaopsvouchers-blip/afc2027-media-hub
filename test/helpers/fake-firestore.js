'use strict';

/**
 * A small in-memory stand-in for the firebase-admin Firestore API — just the
 * calls src/meo-tickets.js makes — so the MEO link can be tested (and run
 * locally) without the MEO service account. Equality filters only.
 */

const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));

function snapOf(path, data) {
  const id = path.split('/').pop();
  return {
    id,
    ref: path,
    exists: data !== undefined,
    data: () => clone(data),
    get: (f) => (data ? data[f] : undefined),
  };
}

class FakeFirestore {
  constructor(seed = {}) {
    this.docs = new Map();
    for (const [path, data] of Object.entries(seed)) this.docs.set(path, clone(data));
  }

  doc(path) { return new DocRef(this, path); }
  collection(path) { return new Query(this, path, []); }

  _queryDocs(collPath, filters) {
    const prefix = collPath + '/';
    const out = [];
    for (const [path, data] of this.docs) {
      if (!path.startsWith(prefix) || path.slice(prefix.length).includes('/')) continue;
      if (filters.every(([f, , v]) => data[f] === v)) out.push(snapOf(path, data));
    }
    out.sort((a, b) => a.id.localeCompare(b.id));
    return { docs: out, empty: out.length === 0, size: out.length };
  }

  async runTransaction(fn) {
    const writes = [];
    const tx = {
      get: async (refOrQuery) => refOrQuery.get(),
      create: (ref, data) => writes.push(['create', ref.path, data]),
      set: (ref, data) => writes.push(['set', ref.path, data]),
      update: (ref, data) => writes.push(['update', ref.path, data]),
      delete: (ref) => writes.push(['delete', ref.path]),
    };
    const result = await fn(tx);
    for (const [op, path, data] of writes) {
      if (op === 'create' && this.docs.has(path)) {
        const e = new Error(`Document already exists: ${path}`);
        e.code = 6; // ALREADY_EXISTS
        throw e;
      }
    }
    for (const [op, path, data] of writes) {
      if (op === 'delete') this.docs.delete(path);
      else if (op === 'update') this.docs.set(path, { ...(this.docs.get(path) || {}), ...clone(data) });
      else this.docs.set(path, clone(data));
    }
    return result;
  }
}

class DocRef {
  constructor(db, path) { this.db = db; this.path = path; this.id = path.split('/').pop(); }
  collection(name) { return new Query(this.db, `${this.path}/${name}`, []); }
  async get() { return snapOf(this.path, this.db.docs.get(this.path)); }
  async set(data) { this.db.docs.set(this.path, clone(data)); }
  async delete() { this.db.docs.delete(this.path); }
}

class Query {
  constructor(db, path, filters) { this.db = db; this.path = path; this.filters = filters; }
  doc(id) { return new DocRef(this.db, `${this.path}/${id}`); }
  where(field, op, value) {
    if (op !== '==') throw new Error('fake-firestore supports == only');
    return new Query(this.db, this.path, [...this.filters, [field, op, value]]);
  }
  async get() { return this.db._queryDocs(this.path, this.filters); }
}

module.exports = { FakeFirestore };
