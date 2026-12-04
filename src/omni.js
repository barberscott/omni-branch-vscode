// Core of the Omni Branch extension. No VS Code imports here, so it can be tested from plain Node.
// Everything goes through the Omni CLI (`omni`), which holds the sign-in in its own profile.
//
// A folder is connected to one shared model. It shows either the shared model itself (branchId null,
// where saves stay local) or one of its branches (where a save goes to that branch in Omni).
'use strict';
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const layers = require('./layers');

const STATE_DIR = '.omni';
const STATE_FILE = path.join(STATE_DIR, 'state.json');
const BASE_DIR = path.join(STATE_DIR, 'base'); // the shared model's copy of each file, for diffs
const LAYER_DIR = path.join(STATE_DIR, 'layers'); // editable copies of a file as Staged or Merged mode shows it
const LAYER_HEAD = '# [Omni] ';                   // a line starting with this is a note to the reader and is never sent
const LAYER_MODES = {
  staged: { write: 'extension', label: 'Staged', what: 'only what this branch stores for the file' },
  merged: { write: 'merged', label: 'Merged', what: 'the shared model and this branch together, without the schema' },
  combined: { write: 'combined', label: 'Combined', what: 'the file’s own content and the schema, without what extends brings in' },
};

// Files held as the model's own entries only, without what the schema or dbt generates. The agent skill's
// rule for `relationships`: edit it on a branch in merged mode, so generated relationships are not copied in.
const AUTHORED_ONLY = new Set(['relationships']);
const readMode = (api, branchId) => (AUTHORED_ONLY.has(api) ? (branchId ? 'merged' : 'extension') : 'combined');
/** The top-level `sql:` block of a view file, or '' when it has none. */
const sqlBlock = s => ((s || '').match(/^sql:[\s\S]*?(?=\n\S|$(?![\s\S]))/m) || [''])[0].trim();

const hash = s => crypto.createHash('sha256').update(s).digest('hex');
const localName = api => api + '.yaml';
const apiName = local => local.split(path.sep).join('/').replace(/\.yaml$/, '');

class OmniError extends Error {
  constructor(message, { status, body, conflict } = {}) {
    super(message);
    this.status = status; this.body = body; this.conflict = !!conflict;
  }
}

/** Run the Omni CLI. `body` (an object) is sent on stdin as the request body. Resolves with parsed JSON. */
function runCli(cliPath, profile, args, body) {
  return new Promise((resolve, reject) => {
    const full = [...args, '-o', 'json'];
    if (profile) full.push('-p', profile);
    if (body !== undefined) full.push('--body', '-');
    const child = spawn(cliPath, full, { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('error', e => reject(new OmniError(`Could not run the Omni CLI (${cliPath}): ${e.message}`)));
    child.on('close', code => {
      if (code === 0) {
        try { resolve(out.trim() ? JSON.parse(out) : {}); } catch (e) { resolve({ raw: out }); }
        return;
      }
      let parsed = null;
      try { parsed = JSON.parse(err); } catch (e) { /* plain text error */ }
      const b = parsed && parsed.body;
      const msg = (b && (b.saveError || b.error || b.message || b.detail)) || (parsed && parsed.error) || err.trim() || out.trim() || `omni exited with code ${code}`;
      reject(new OmniError(typeof msg === 'string' ? msg : JSON.stringify(msg), { status: parsed && parsed.status, body: b, conflict: b && b.file_conflict_error }));
    });
    if (body !== undefined) child.stdin.write(JSON.stringify(body));
    child.stdin.end();
  });
}

class OmniBranch {
  constructor(dir, { cliPath = 'omni', profile = '' } = {}) {
    this.dir = dir; this.cliPath = cliPath; this.profile = profile;
    this.state = null;
  }

  cli(args, body) { return runCli(this.cliPath, this.profile, args, body); }

  // ---------- state ----------
  hasState() { return fs.existsSync(path.join(this.dir, STATE_FILE)); }
  load() {
    this.state = JSON.parse(fs.readFileSync(path.join(this.dir, STATE_FILE), 'utf8'));
    if (this.state.profile && !this.profile) this.profile = this.state.profile;
    return this.state;
  }
  save() {
    fs.mkdirSync(path.join(this.dir, STATE_DIR), { recursive: true });
    fs.writeFileSync(path.join(this.dir, STATE_FILE), JSON.stringify(this.state, null, 1));
  }
  abs(local) { return path.join(this.dir, local); }
  basePath(local) { return path.join(this.dir, BASE_DIR, local); }
  isModelFile(rel) { return rel.endsWith('.yaml') && !rel.split(path.sep).some(p => p.startsWith('.') || p === 'node_modules'); }
  onBranch() { return !!(this.state && this.state.branchId); }
  /** "Model — branch", or "Model — shared model". */
  label() {
    const s = this.state || {};
    return `${s.modelName || 'Omni model'} — ${s.branchName || 'shared model'}`;
  }
  /** Every model file in the folder, as paths relative to it. */
  localFiles() {
    const out = [];
    const walk = rel => {
      for (const e of fs.readdirSync(path.join(this.dir, rel), { withFileTypes: true })) {
        if (e.name.startsWith('.') || e.name === 'node_modules') continue;
        const r = rel ? path.join(rel, e.name) : e.name;
        if (e.isDirectory()) walk(r); else if (r.endsWith('.yaml')) out.push(r);
      }
    };
    walk('');
    return out;
  }

  // ---------- models ----------
  async listModels() {
    const out = []; let cursor = null;
    do {
      const args = ['models', 'list', '--model-kind', 'SHARED', '--page-size', '100'];
      if (cursor) args.push('--cursor', cursor);
      const r = await this.cli(args);
      for (const m of r.records || []) if (!m.deletedAt) out.push({ id: m.id, name: m.name });
      cursor = r.pageInfo && r.pageInfo.hasNextPage ? r.pageInfo.nextCursor : null;
    } while (cursor);
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  async modelName(modelId) {
    try {
      const r = await this.cli(['models', 'list', '--model-id', modelId]);
      return ((r.records || [])[0] || {}).name || null;
    } catch (e) { return null; }
  }

  // ---------- branches ----------
  async listBranches(modelId = this.state.modelId) {
    const out = []; let cursor = null;
    do {
      const args = ['models', 'list', '--base-model-id', modelId, '--model-kind', 'BRANCH', '--page-size', '100'];
      if (cursor) args.push('--cursor', cursor);
      const r = await this.cli(args);
      for (const m of r.records || []) if (!m.deletedAt) out.push({ id: m.id, name: m.name });
      cursor = r.pageInfo && r.pageInfo.hasNextPage ? r.pageInfo.nextCursor : null;
    } while (cursor);
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  async createBranch(modelId, name) {
    const r = await this.cli(['models', 'create-branch', modelId, '--name', name]);
    const id = (r.model && r.model.id) || r.id;
    if (!id) throw new OmniError('The Omni CLI did not return an id for the new branch.');
    return { id, name };
  }

  /** Connect this folder to a shared model. It starts on the shared model itself, not on a branch. */
  async init({ modelId, modelName }) {
    this.state = { modelId, modelName: modelName || null, branchId: null, branchName: null, profile: this.profile, files: {}, viewNames: {}, ignored: [], pinned: [], counts: {}, schemaDirs: {}, lastPull: null };
    if (!this.state.modelName) this.state.modelName = await this.modelName(modelId);
    this.save();
    return this.pull({ force: true });
  }

  /**
   * Show another branch in this folder, or the shared model itself (branchId null).
   * Local edits that are not in Omni are either brought along (`carry`) or replaced.
   * Bringing them along is refused, as git does, when the target's copy of an edited file differs
   * from the copy the edit started from: returns { switched: false, blocked: [files] }.
   * On arrival at a branch the carried files are saved to it: `carried` holds each result.
   */
  async checkout({ branchId = null, branchName = null }, { carry = false } = {}) {
    const pending = carry ? this.unsynced() : [];
    const fetched = await this.fetchPair(branchId);
    const blocked = pending.filter(local => {
      const api = apiName(local), meta = this.state.files[api], there = fetched.branch.files[api];
      if (!meta) return there !== undefined;                     // a new local file the target already has
      return there === undefined || hash(there) !== meta.hash;    // the target's copy is not the one the edit started from
    });
    if (blocked.length) return { switched: false, blocked };
    this.state.branchId = branchId; this.state.branchName = branchName;
    fs.rmSync(path.join(this.dir, LAYER_DIR), { recursive: true, force: true }); this.state.layers = {}; // Staged and Merged copies belong to the branch they were opened on
    const pull = await this.pull({ force: !carry, fetched });
    const now = Date.now();
    for (const local of pending) {
      const api = apiName(local);
      if (api in fetched.branch.files) this.state.files[api] = { hash: hash(fetched.branch.files[api]), checksum: (fetched.branch.checksums || {})[api], fetchedAtMillis: now };
    }
    this.save();
    const carried = [];
    for (const local of pending) carried.push({ file: local, ...(branchId ? await this.pushFile(local) : { status: 'no-branch' }) });
    return { switched: true, blocked: [], carried, pull };
  }

  // ---------- pull ----------
  async fetch(branchId, fileName, mode = 'combined') {
    const args = ['models', 'yaml-get', this.state.modelId, '--mode', mode, '--include-checksums', 'true'];
    if (branchId) args.push('--branch-id', branchId);
    if (fileName) args.push('--file-name', fileName);
    return this.cli(args);
  }

  /**
   * One file, in the mode this folder holds it in. A view in a schema Omni has not loaded (offloaded, or not
   * yet in use) is missing from a plain read, so it is asked for again with its schema named.
   */
  async fetchFile(branchId, api) {
    if (((this.state.files || {})[api] || {}).resolved) return this.fetchResolvedFile(branchId, api);
    const r = await this.fetch(branchId, api, readMode(api, branchId));
    if ((r.files || {})[api] !== undefined || api.indexOf('/') < 0) return r;
    const dir = api.slice(0, api.indexOf('/'));
    const schema = ((this.state.schemaDirs || {})[dir]) || dir;
    const args = ['models', 'yaml-get', this.state.modelId, '--mode', 'combined', '--include-checksums', 'true', '--include-schemas', schema, '--file-name', api];
    if (branchId) args.push('--branch-id', branchId);
    try { const r2 = await this.cli(args); return (r2.files || {})[api] !== undefined ? r2 : r; } catch (e) { return r; }
  }

  /**
   * Every file, each in the mode this folder holds it in: combined, except the authored-only files.
   * Omni's plain read returns only the schemas it has loaded. After a branch schema refresh, for one, a schema's
   * generated views drop out of that read although they still exist. So a schema that comes back with fewer
   * views than last time is read by name (`--include-schemas`), and from then on always is ("pinned").
   */
  async fetchAll(branchId) {
    const st = this.state; st.pinned = st.pinned || []; st.counts = st.counts || {}; st.schemaDirs = st.schemaDirs || {};
    const key = branchId || 'shared';
    const [all, ...own] = await Promise.all([this.fetch(branchId), ...[...AUTHORED_ONLY].map(api => this.fetchFile(branchId, api).then(r => [api, r]))]);
    all.checksums = all.checksums || {}; all.viewNames = all.viewNames || {};
    for (const [api, r] of own) {
      if (r.files && r.files[api] !== undefined) { all.files[api] = r.files[api]; all.checksums[api] = (r.checksums || {})[api]; }
      else { delete all.files[api]; delete all.checksums[api]; }
    }
    const schemaOf = k => (k.indexOf('/') > 0 ? k.slice(0, k.indexOf('/')) : null);
    const count = files => { const c = {}; for (const k of Object.keys(files)) { const sc = schemaOf(k); if (sc) c[sc] = (c[sc] || 0) + 1; } return c; };
    const got = count(all.files), expect = st.counts[key] || st.counts.shared || {};
    const need = new Set(st.pinned);
    for (const [sc, n] of Object.entries(expect)) if ((got[sc] || 0) < n) need.add(sc);
    const extra = await Promise.all([...need].map(sc => {
      const args = ['models', 'yaml-get', st.modelId, '--mode', 'combined', '--include-checksums', 'true', '--include-schemas', sc];
      if (branchId) args.push('--branch-id', branchId);
      return this.cli(args).then(r => [sc, r], () => [sc, null]);
    }));
    for (const [sc, r] of extra) {
      if (!r) continue;
      let added = 0;
      for (const [k, v] of Object.entries(r.files || {})) {
        if (k in all.files || AUTHORED_ONLY.has(k)) continue;
        all.files[k] = v; all.checksums[k] = (r.checksums || {})[k];
        if (r.viewNames && r.viewNames[k] !== undefined) all.viewNames[k] = r.viewNames[k];
        if (schemaOf(k)) st.schemaDirs[schemaOf(k)] = sc; // which schema a folder came from
        added++;
      }
      if (added && !st.pinned.includes(sc)) st.pinned.push(sc);
    }
    st.counts[key] = count(all.files);
    await this.resolveExtends(branchId, all);
    return all;
  }

  /**
   * Fully resolved mode, applied where `extends` is in play. A Combined read shows a file's own content plus the
   * schema, not what `extends` brings in, and leaves out files only an extended model defines. So when the model
   * uses `extends`, it is also read fully resolved, and each file whose fully resolved content differs is held that
   * way and saved with the `fullyResolved` flag, which makes Omni store only what differs from the inherited
   * definition. Left in Combined: the model file, and a file with `extends` on a field or an inline view, for which
   * Omni refuses a fully resolved save.
   */
  async resolveExtends(branchId, all) {
    all.resolved = {}; all.storeKeys = {}; all.own = {};
    const uses = Object.keys(all.files).some(k => /^extends:/m.test(all.files[k]));
    if (!uses) return;
    let fr; try { fr = await this.fetch(branchId, null, 'fully-resolved'); } catch (e) { return; }
    const byName = {}; for (const [k, n] of Object.entries(all.viewNames || {})) if (n) byName[n] = k;
    for (const [fk, text] of Object.entries(fr.files || {})) {
      if (fk === 'model' || AUTHORED_ONLY.has(fk)) continue;
      const name = (fr.viewNames || {})[fk];
      // The name Omni stores the file under can differ from the fully resolved one (zz.view against zz.query.view),
      // and appears only once this model stores something for the view. The folder uses the fully resolved name,
      // which is the same on every branch, and remembers the stored one for saves.
      const storeKey = fk in all.files ? fk : (name && byName[name]) || null;
      const own = storeKey ? all.files[storeKey] : undefined;
      if (own === text) continue;
      if (own !== undefined && /^[ \t]+extends:/m.test(own)) continue;
      if (storeKey && storeKey !== fk) { delete all.files[storeKey]; delete all.checksums[storeKey]; delete all.viewNames[storeKey]; }
      all.files[fk] = text; all.checksums[fk] = (fr.checksums || {})[fk];
      if (name) all.viewNames[fk] = name;
      all.resolved[fk] = own === undefined ? 'inherited' : 'resolved';
      all.own[fk] = own === undefined ? null : own; // the file's own content, to tell it from what extends brings in
      if (storeKey) all.storeKeys[fk] = storeKey;
    }
  }

  /** One file as fully resolved mode shows it, found by its stored name or its view name. */
  async fetchResolvedFile(branchId, api) {
    const fr = await this.fetch(branchId, null, 'fully-resolved');
    const name = (this.state.viewNames || {})[api];
    const fk = api in (fr.files || {}) ? api : Object.keys(fr.viewNames || {}).find(k => name && fr.viewNames[k] === name);
    if (!fk) return { files: {}, checksums: {}, viewNames: {} };
    return { files: { [api]: fr.files[fk] }, checksums: { [api]: (fr.checksums || {})[fk] }, viewNames: { [api]: (fr.viewNames || {})[fk] } };
  }

  /** The branch's files and the shared model's. On the shared model they are the same fetch. */
  async fetchPair(branchId) {
    // `model` is what the shared model itself stores (the Model read), kept to tell its content from the schema's
    // It is the layer view's one extra read, so it is made only while that view is on.
    const modelRead = () => (this.state.layersOn ? this.fetch(null, null, 'extension') : Promise.resolve({ files: null }));
    if (!branchId) {
      const [shared, ext] = await Promise.all([this.fetchAll(null), modelRead()]);
      return { branch: shared, shared, ignored: [], staged: {}, model: ext.files };
    }
    const [branch, shared, staged, ext] = await Promise.all([this.fetchAll(branchId), this.fetchAll(null), this.fetch(branchId, null, 'staged'), modelRead()]);
    await this.fillSharedCopies(branch, shared);
    // a file the branch deleted is one it stores as ignored; absence from the read alone does not mean that
    const ignored = Object.keys(staged.files || {}).filter(k => /^ignored:\s*true\s*$/m.test(staged.files[k]));
    return { branch, shared, ignored, staged: staged.files || {}, model: ext.files };
  }

  /**
   * A view the branch stores in a schema Omni has not loaded comes back in the branch's read and not in the shared
   * model's (tested). Its shared copy is read by schema name, so the file shows as a change that can be diffed and
   * reverted, and not as a file the branch added.
   */
  async fillSharedCopies(branch, shared) {
    const dirOf = k => (k.indexOf('/') > 0 ? k.slice(0, k.indexOf('/')) : null);
    const sharedDirs = new Set(Object.keys(shared.files).map(dirOf));
    const lone = Object.keys(branch.files).filter(k => dirOf(k) && !(k in shared.files) && !sharedDirs.has(dirOf(k)));
    await Promise.all([...new Set(lone.map(dirOf))].map(async d => {
      try {
        const r = await this.cli(['models', 'yaml-get', this.state.modelId, '--mode', 'combined', '--include-checksums', 'true', '--include-schemas', (this.state.schemaDirs || {})[d] || d]);
        shared.checksums = shared.checksums || {};
        for (const k of lone) if (dirOf(k) === d && (r.files || {})[k] !== undefined) { shared.files[k] = r.files[k]; shared.checksums[k] = (r.checksums || {})[k]; }
      } catch (e) { /* left as a file only the branch has */ }
    }));
  }

  /** Schemas the connection knows, loaded or not. */
  async listSchemas() {
    const args = ['models', 'get-schemas', this.state.modelId];
    if (this.state.branchId) args.push('--branch-id', this.state.branchId);
    return (await this.cli(args)).schemas || [];
  }

  /**
   * Which schemas are virtual, by Omni's own rule: a name that starts with `omni_dbt` (made from dbt models), or one
   * declared under `dynamic_schemas` in the model file (a copy of another schema, chosen per user by a user attribute).
   * The CLI lists and reads them like any other schema (tested).
   */
  virtualSchemas(names) {
    const out = {};
    for (const n of names) if (n.startsWith('omni_dbt')) out[n] = { kind: 'dbt' };
    let text = '';
    try { text = fs.readFileSync(this.abs(localName('model')), 'utf8'); } catch (e) { return out; }
    const lines = text.split(/\r?\n/), at = lines.findIndex(l => /^dynamic_schemas:\s*(#.*)?$/.test(l));
    if (at < 0) return out;
    let indent = null, cur = null;
    for (const l of lines.slice(at + 1)) {
      if (!l.trim() || /^\s*#/.test(l)) continue;
      const m = /^(\s+)(['"]?)([^'":#]+)\2:\s*(.*?)\s*$/.exec(l);
      if (!m) break; // back at the left edge: the block is over
      if (indent === null) indent = m[1].length;
      if (m[1].length === indent) { cur = out[m[3].trim()] = { kind: 'dynamic' }; continue; }
      const v = m[4].replace(/\s+#.*$/, '').replace(/^(['"])(.*)\1$/, '$2');
      if (cur && m[3] === 'from_schema') cur.from = v;
      if (cur && m[3] === 'user_attribute') cur.attribute = v;
    }
    return out;
  }

  /** The dbt environment this branch reads, or null: not on a branch, no dbt on the connection, or not readable. */
  async dbtEnvironment() {
    const st = this.state;
    if (!st.branchId || !st.branchName) return null;
    try {
      const r = await this.cli(['models', 'branch-dbt-get', st.modelId, st.branchName]);
      return r && r.id ? { id: r.id, name: r.name || null, isDefault: !!r.is_default_environment, deferral: !!r.is_deferral_enabled, targetSchema: r.target_schema || null, targetDatabase: r.target_database || null, gitBranch: r.git_branch || null, manifest: r.manifest_status || null } : null;
    } catch (e) { return null; }
  }

  /** The dbt environments of this model's connection: what a branch can be pointed at. Empty when it has no dbt. */
  async dbtEnvironments() {
    const st = this.state;
    if (!st.connectionId) {
      const r = await this.cli(['models', 'list', '--model-id', st.modelId]);
      st.connectionId = ((r.records || [])[0] || {}).connectionId || null;
      this.save();
    }
    if (!st.connectionId) return [];
    const r = await this.cli(['connections', 'dbt-environments-list', st.connectionId]);
    return (r.records || []).map(e => ({ id: e.id, name: e.name || null, isDefault: !!e.isDefaultEnvironment, deferral: !!e.isDeferralEnabled, targetSchema: e.targetSchema || null }));
  }

  /**
   * Point this branch at a dbt environment and, when given, at the dbt git branch it compiles. The two are set
   * together and are separate from the Omni branch: any Omni branch can read any environment and any dbt branch.
   * This is a setting on this branch alone (observed: other branches reading the environment did not move). Nothing
   * is recompiled: the branch reads the environment's models as they were last compiled. The folder is pulled,
   * since the views of the omni_dbt schemas follow the environment.
   */
  async setDbtEnvironment(envId, gitBranch) {
    const st = this.state;
    if (!st.branchId) throw new OmniError('The shared model reads the production dbt environment. Switch to a branch to choose another.');
    const args = ['models', 'branch-dbt', st.modelId, st.branchName, envId];
    if (gitBranch) args.push('--dbt-git-branch', gitBranch);
    await this.cli(args);
    const pull = await this.pull();
    return { pull, environment: await this.dbtEnvironment() };
  }

  /**
   * Recompile the dbt environment this branch reads, from the dbt git branch set on this branch, then pull.
   * Not confined to this branch (observed): an environment keeps one set of compiled models, the last sync decides
   * which dbt branch they come from, and every Omni branch reading that environment follows.
   */
  async dbtSync(onTick = () => {}) {
    const st = this.state;
    if (!st.branchId) throw new OmniError('Switch to a branch to recompile its dbt environment.');
    const job = await this.cli(['models', 'dbt-sync', st.modelId, '--branch-id', st.branchId]);
    await this.waitForJob(job, 'dbt sync', onTick);
    const pull = await this.pull();
    return { jobId: job.jobId, pull, environment: await this.dbtEnvironment() };
  }

  /** Wait for one of Omni's background jobs (a schema refresh, a dbt sync). */
  async waitForJob(job, what, onTick = () => {}) {
    let status = String(job.status || '').toLowerCase(), message = '';
    const started = Date.now();
    while (!status.startsWith('complete') && !['failed', 'cancelled', 'error'].includes(status)) {
      if (Date.now() - started > 15 * 60 * 1000) throw new OmniError(`The ${what} is still running after 15 minutes. Pull later to see its result.`);
      await new Promise(r => setTimeout(r, 4000));
      const j = await this.cli(['models', 'jobs-get-status', job.jobId]);
      status = String(j.state || j.status || '').toLowerCase(); message = j.error_message || '';
      onTick(status);
    }
    if (!status.startsWith('complete')) throw new OmniError(`The ${what} ${status}${message ? `: ${message}` : ''}.`);
  }

  /**
   * Where each of the connection's schemas stands for this folder. Omni reports only schema names, so the state is
   * worked out by counting:
   *   here    all of its views are in the folder
   *   partly  the folder has some of them. Omni has not loaded the schema, and its plain read returns only the views
   *           something has put in use: one the shared model or a branch stores a change to (tested: 1 of 32 after
   *           one branch edit), or however else a single view came into the model
   *   absent  none of its views are in the folder
   * A schema's full count comes from a read by name, made once and again only when the number of its views in the
   * folder changes. Nothing is assumed about why a view is here, so one view put in use any way reads as partly.
   */
  async schemaStates({ fresh = false } = {}) {
    const st = this.state, key = st.branchId || 'shared';
    if (fresh || !this.schemaCache || this.schemaCache.key !== `${st.modelId}:${key}`) this.schemaCache = { key: `${st.modelId}:${key}`, names: await this.listSchemas() };
    if (fresh) st.schemaTotals = {};
    const totals = (st.schemaTotals = st.schemaTotals || {})[key] = (st.schemaTotals || {})[key] || {};
    const dirOf = k => (k.indexOf('/') > 0 ? k.slice(0, k.indexOf('/')) : null);
    const virtual = this.virtualSchemas(this.schemaCache.names);
    const tag = x => (virtual[x.name] ? { ...x, virtual: virtual[x.name] } : x);
    const out = await Promise.all(this.schemaCache.names.map(async name => tag(await (async () => {
      const here = this.schemaFiles(name).length;
      if (!here) { delete totals[name]; return { name, state: 'absent', here: 0 }; }
      if ((st.pinned || []).includes(name)) return { name, state: 'here', here }; // read by name on every pull
      if (!totals[name] || totals[name].here !== here) {
        const dirs = new Set([name, ...Object.keys(st.schemaDirs || {}).filter(d => st.schemaDirs[d] === name)]);
        try {
          const args = ['models', 'yaml-get', st.modelId, '--mode', 'combined', '--include-schemas', name];
          if (st.branchId) args.push('--branch-id', st.branchId);
          totals[name] = { here, total: Object.keys((await this.cli(args)).files || {}).filter(k => dirs.has(dirOf(k))).length };
        } catch (e) { return { name, state: 'here', here }; }
      }
      const total = totals[name].total;
      return total > here ? { name, state: 'partly', here, total } : { name, state: 'here', here };
    })())));
    this.save();
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Bring a schema's views into the folder, and keep them there on later pulls. Reading does not bring a schema into use. */
  async loadSchema(name) {
    this.state.pinned = this.state.pinned || [];
    if (!this.state.pinned.includes(name)) this.state.pinned.push(name);
    this.save();
    const pull = await this.pull();
    return { pull, files: this.schemaFiles(name) };
  }

  /** Stop keeping a schema's generated views in the folder. Views the model or the branch stores stay. */
  async unloadSchema(name) {
    const st = this.state;
    st.pinned = (st.pinned || []).filter(n => n !== name);
    const dirs = new Set([name, ...Object.keys(st.schemaDirs || {}).filter(d => st.schemaDirs[d] === name)]);
    for (const key of Object.keys(st.counts || {})) for (const d of dirs) delete st.counts[key][d];
    this.save();
    return this.pull();
  }

  /** The folder's files that belong to a schema. */
  schemaFiles(name) {
    const st = this.state;
    const dirs = new Set([name, ...Object.keys(st.schemaDirs || {}).filter(d => st.schemaDirs[d] === name)]);
    return Object.keys(st.files).filter(k => k.indexOf('/') > 0 && dirs.has(k.slice(0, k.indexOf('/')))).map(localName).sort();
  }

  /** A file as one of Omni's modes shows it (combined, staged, merged, extension, fully-resolved). Read only. */
  async readAs(local, mode) {
    const api = apiName(local);
    const target = mode === 'fully-resolved' ? api : this.storeKey(api); // the other modes read the name Omni stores the file under
    const r = await this.fetch(this.state.branchId, target, mode);
    return r.files && r.files[target] !== undefined ? r.files[target] : null;
  }

  /** True when the local file is exactly what was last pulled from or saved to Omni. */
  inStep(local) {
    const meta = this.state.files[apiName(local)];
    const f = this.abs(local);
    return !!meta && fs.existsSync(f) && hash(fs.readFileSync(f, 'utf8')) === meta.hash;
  }
  fileHash(local) { const f = this.abs(local); return fs.existsSync(f) ? hash(fs.readFileSync(f, 'utf8')) : null; }

  /** Local files that are not in Omni as they stand: edited since the last pull or save, or new. */
  unsynced() {
    const out = [];
    for (const local of this.localFiles()) {
      const meta = this.state.files[apiName(local)];
      if (!meta || hash(fs.readFileSync(this.abs(local), 'utf8')) !== meta.hash) out.push(local);
    }
    return out;
  }

  /**
   * Fetch the branch (and the shared model, for diffs) and write the files.
   * A local file with edits Omni has not accepted is left alone unless `force` is set.
   */
  async pull({ force = false, fetched = null } = {}) {
    const pair = fetched || await this.fetchPair(this.state.branchId);
    const { branch, shared, ignored } = pair;
    // with force, edited files are replaced; a new local file Omni has never had is always left alone
    const keep = new Set(this.unsynced().filter(local => !force || !(apiName(local) in this.state.files)));
    const now = Date.now();
    const written = [], skipped = [];
    for (const [api, content] of Object.entries(branch.files)) {
      const local = localName(api);
      if (keep.has(local)) { skipped.push(local); continue; }
      const f = this.abs(local);
      if (!fs.existsSync(f) || hash(fs.readFileSync(f, 'utf8')) !== hash(content)) {
        fs.mkdirSync(path.dirname(f), { recursive: true });
        fs.writeFileSync(f, content);
        written.push(local);
      }
      this.state.files[api] = { hash: hash(content), checksum: (branch.checksums || {})[api], fetchedAtMillis: now };
      if ((branch.resolved || {})[api]) this.state.files[api].resolved = branch.resolved[api];
      if ((branch.storeKeys || {})[api]) this.state.files[api].storeKey = branch.storeKeys[api];
    }
    // files that were pulled before and are gone from the branch
    const removed = [];
    for (const api of Object.keys(this.state.files)) {
      if (!(api in branch.files) && !keep.has(localName(api))) {
        const f = this.abs(localName(api));
        if (fs.existsSync(f)) fs.unlinkSync(f);
        delete this.state.files[api]; removed.push(localName(api));
      }
    }
    // a schema folder left with nothing in it would look like a schema that can be opened
    for (const d of Object.keys(this.state.schemaDirs || {})) {
      const dir = path.join(this.dir, d);
      try { if (fs.statSync(dir).isDirectory() && !fs.readdirSync(dir).length) fs.rmdirSync(dir); } catch (e) { /* not there */ }
    }
    // the shared model's copies, for the changes list and diffs
    fs.rmSync(path.join(this.dir, BASE_DIR), { recursive: true, force: true });
    for (const [api, content] of Object.entries(shared.files)) {
      const f = this.basePath(localName(api));
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, content);
    }
    this.state.viewNames = branch.viewNames || {};
    this.state.ignored = ignored || [];
    this.state.prov = { staged: pair.staged || {}, model: pair.model || null, own: branch.own || {} }; // model is null while the layer view is off
    this.state.sent = [];
    this.state.lastPull = new Date(now).toISOString();
    this.save();
    return { written, skipped, removed, total: Object.keys(branch.files).length };
  }

  /** Replace one local file with the branch's copy. */
  async takeRemote(local) {
    const api = apiName(local);
    const r = await this.fetchFile(this.state.branchId, api);
    const content = r.files[api];
    if (content === undefined) throw new OmniError(`${api} is not in Omni on ${this.label()}.`);
    fs.mkdirSync(path.dirname(this.abs(local)), { recursive: true });
    fs.writeFileSync(this.abs(local), content);
    const was = this.state.files[api] || {};
    this.state.files[api] = { hash: hash(content), checksum: (r.checksums || {})[api], fetchedAtMillis: Date.now() };
    if (was.resolved) this.state.files[api].resolved = was.resolved;
    if (was.storeKey) this.state.files[api].storeKey = was.storeKey;
    this.save();
    return content;
  }

  // ---------- push ----------
  /**
   * Send one saved file to the branch.
   * Returns { status: 'unchanged' | 'synced' | 'conflict' | 'rejected' | 'no-branch', message?, reformatted?, renamed? }.
   */
  async pushFile(local) {
    const api = apiName(local);
    const content = fs.readFileSync(this.abs(local), 'utf8');
    const meta = this.state.files[api];
    if (meta && meta.hash === hash(content)) return { status: 'unchanged' };
    if (!this.state.branchId) return { status: 'no-branch' }; // on the shared model a save stays local
    // An empty file is never sent: Omni would hide an inherited file, or keep an empty view behind.
    if (!content.trim()) return { status: 'rejected', message: 'An empty file is not sent to Omni. To remove the file, delete it.' };
    const resolved = meta && meta.resolved;
    const mode = resolved ? 'fully-resolved' : this.writeMode(local);
    const body = resolved ? { fileName: this.storeKey(api), yaml: content, mode: 'combined', fullyResolved: true, branchId: this.state.branchId }
      : { fileName: api, yaml: content, mode, branchId: this.state.branchId };
    if (meta && meta.checksum) { body.previousChecksum = meta.checksum; body.fetchedAtMillis = meta.fetchedAtMillis; }
    try {
      await this.cli(['models', 'yaml-create', this.state.modelId], body);
    } catch (e) {
      if (e.conflict) return { status: 'conflict', message: e.message };
      if (e.status === 404 && /Branch .*does not exist/i.test(e.message)) return { status: 'branch-gone', message: e.message };
      // Omni does not take a fully resolved save for a file with `extends` on a field or an inline view: nothing was stored
      if (resolved && e.status === 400 && /fully_resolved mode does not yet support/i.test(e.message)) {
        return { status: 'rejected', needsCombined: true, message: `${e.message}. Make this change in a Combined copy of the file, with only what you are changing.` };
      }
      if (e.status === 400) return { status: 'rejected', message: e.message };
      throw e;
    }
    // read it back: Omni's formatting, and the new checksum for the next save
    const r = await this.fetchFile(this.state.branchId, api);
    const formatted = r.files[api];
    if (formatted === undefined) {
      // Omni stored it under another name (a view with `sql:` becomes <name>.query.view): a pull sorts the folder out
      fs.unlinkSync(this.abs(local));
      delete this.state.files[api];
      const pull = await this.pull();
      return { status: 'synced', renamed: true, arrived: pull.written, mode };
    }
    const reformatted = formatted !== content;
    if (reformatted) fs.writeFileSync(this.abs(local), formatted);
    this.state.files[api] = { hash: hash(formatted), checksum: (r.checksums || {})[api], fetchedAtMillis: Date.now() };
    if (resolved) {
      this.state.files[api].resolved = resolved;
      // once this model stores something for a view only the extended model defined, Omni keeps it as <view name>.view (tested)
      const vn = (this.state.viewNames || {})[api];
      this.state.files[api].storeKey = meta.storeKey || (resolved === 'inherited' && vn ? `${vn}.view` : api);
    }
    if (r.viewNames && r.viewNames[api] !== undefined) this.state.viewNames[api] = r.viewNames[api];
    // the branch stores this file now: the next pull's Staged read will say so too
    const sentKey = this.storeKey(api);
    this.state.sent = this.state.sent || [];
    if (!this.state.sent.includes(sentKey)) this.state.sent.push(sentKey);
    this.save();
    const out = { status: 'synced', reformatted, mode };
    // In a model that uses `extends`, a save to one file changes the fully resolved content of every file that
    // inherits from it. Refresh the folder so those copies are not stale (a stale one is refused as a conflict).
    if (Object.values(this.state.files).some(f => f.resolved)) out.pull = await this.pull();
    else await this.refreshStaged(api);
    if (this.isInheritedSqlView(local)) {
      // known Omni issue: the branch can end up storing its own copy of the shared view's SQL and stop following it
      const stored = await this.readAs(local, 'staged');
      if (sqlBlock(stored) && sqlBlock(formatted) === sqlBlock(fs.readFileSync(this.basePath(local), 'utf8'))) {
        out.warning = 'The branch now stores its own copy of this view’s SQL, so it will not follow later changes to the SQL in the shared model. Declare every column the SQL returns as a dimension in the shared model to avoid this.';
      }
    }
    return out;
  }

  /** The file name Omni stores this file under, where that differs from the folder's name for it. */
  storeKey(api) { return (this.state.files[api] || {}).storeKey || api; }

  /** Re-read what the branch stores for one file, for the layer view. */
  async refreshStaged(api) {
    if (!this.state.branchId || !this.state.layersOn) return;
    const key = this.storeKey(api);
    this.state.prov = this.state.prov || { staged: {}, model: {}, own: {} };
    try {
      const r = await this.fetch(this.state.branchId, key, 'staged');
      if ((r.files || {})[key] !== undefined) this.state.prov.staged[key] = r.files[key]; else delete this.state.prov.staged[key];
      this.save();
    } catch (e) { /* the layer view catches up at the next pull */ }
  }

  /** Turn the layer view's extra read on or off. Turning it on makes that read now. */
  async setLayers(on) {
    this.state.layersOn = !!on;
    this.state.prov = this.state.prov || { staged: {}, model: null, own: {} };
    if (on) {
      const [ext, staged] = await Promise.all([this.fetch(null, null, 'extension'), this.state.branchId ? this.fetch(this.state.branchId, null, 'staged') : Promise.resolve({ files: {} })]);
      this.state.prov.model = ext.files || {}; this.state.prov.staged = staged.files || {};
    } else this.state.prov.model = null;
    this.save();
  }

  /**
   * Where each line of a file in the folder comes from: 'schema', 'shared', 'branch', 'extends' or 'local' (typed and
   * not in Omni yet), with what each layer hides and, for inherited lines, what they are inherited from.
   */
  layersOf(local, liveText) {
    const api = apiName(local), meta = this.state.files[api] || {}, key = this.storeKey(api), prov = this.state.prov || {};
    if (!prov.model) throw new OmniError('The layer view is off.');
    const text = liveText === undefined ? fs.readFileSync(this.abs(local), 'utf8') : liveText;
    const base = fs.existsSync(this.basePath(local)) ? fs.readFileSync(this.basePath(local), 'utf8') : '';
    const own = meta.resolved ? ((prov.own || {})[api] === undefined ? null : prov.own[api]) : undefined;
    const r = layers.provenance({ text, staged: (prov.staged || {})[key] || '', model: (prov.model || {})[key] || '', own, base, inStep: liveText === undefined ? this.inStep(local) : hash(liveText) === meta.hash });
    const list = t => ((String(t || '').match(/^extends:\s*\[(.*)\]/m) || [])[1] || '').split(',').map(x => x.trim()).filter(Boolean);
    const modelFile = this.abs('model.yaml');
    r.parents = meta.resolved === 'inherited' ? { kind: 'model', names: list(fs.existsSync(modelFile) ? fs.readFileSync(modelFile, 'utf8') : '') } : { kind: 'file', names: list(text) };
    r.resolved = meta.resolved || null;
    return r;
  }

  /** One letter for a file in the lists: B the branch stores something for it, M the shared model does, E it comes from an extended model. */
  fileLayer(local) {
    const api = apiName(local), meta = this.state.files[api] || {}, key = this.storeKey(api), prov = this.state.prov || {};
    if (!prov.model) return null;
    const has = t => !!t && !['', '{}', '[]'].includes(String(t).replace(/^#.*$/mg, '').trim());
    if (has((prov.staged || {})[key])) return 'branch';
    if (meta.resolved === 'inherited') return 'extends';
    if (has(prov.model[key])) return 'shared';
    return api in this.state.files ? 'schema' : null;
  }

  /** A view the shared model defines with `sql:`. On a branch it is written in extension mode (the agent skill's rule). */
  isInheritedSqlView(local) {
    const b = this.basePath(local);
    return local.endsWith('.view.yaml') && fs.existsSync(b) && !!sqlBlock(fs.readFileSync(b, 'utf8'));
  }

  /** The mode a save of this file uses. Combined is how Omni's own editor saves; the exceptions are the agent skill's. */
  writeMode(local) {
    const api = apiName(local);
    if (AUTHORED_ONLY.has(api)) return this.state.branchId ? 'merged' : 'extension';
    if (this.state.branchId && this.isInheritedSqlView(local)) return 'extension';
    return 'combined';
  }

  /**
   * Delete a file on the branch.
   * A file the branch added is deleted outright. A file the shared model has is marked ignored on the branch,
   * which is what Omni's own editor does: it leaves the model on the branch, and leaves the shared model when the branch merges.
   */
  async deleteRemote(local) {
    const api = apiName(local);
    if (!this.state.branchId) throw new OmniError('Switch to a branch first.');
    if (!/\.(view|topic|composite_topic)$/.test(api)) throw new OmniError(`${api} cannot be deleted: only views and topics can.`);
    if ((this.state.files[api] || {}).resolved === 'inherited') throw new OmniError(`${api} comes from the model this one extends, and this model stores nothing for it. It cannot be deleted from here.`);
    const inherited = fs.existsSync(this.basePath(local));
    if (inherited || api in this.state.files) {
      try {
        await this.cli(['models', 'yaml-delete', this.state.modelId, '--branch-id', this.state.branchId, '--mode', inherited ? 'combined' : 'extension', '--file-name', this.storeKey(api)]);
      } catch (e) {
        if (!(e.status === 404 && !inherited)) throw e; // a new file Omni never accepted has nothing to delete there
      }
    }
    if (fs.existsSync(this.abs(local))) fs.unlinkSync(this.abs(local));
    delete this.state.files[api]; delete this.state.viewNames[api];
    if (inherited) this.state.ignored = [...new Set([...(this.state.ignored || []), api])];
    if (this.state.prov) { if (inherited) this.state.prov.staged[this.storeKey(api)] = 'ignored: true\n'; else delete this.state.prov.staged[this.storeKey(api)]; }
    this.save();
    return { how: inherited ? 'ignored' : 'deleted' };
  }

  /**
   * Put a file back to the shared model's version: drops everything the branch stores for it,
   * including a delete.
   */
  async revertFile(local) {
    const api = apiName(local);
    if (!this.state.branchId) return this.takeRemote(local);
    if (!fs.existsSync(this.basePath(local))) throw new OmniError(`${api} is not in the shared model. Delete it from the branch instead.`);
    // two steps, both needed (tested): the empty write clears an ignore and the branch's field changes;
    // deleting the branch's own copy clears what the empty write leaves behind, such as a comment
    const stored = this.storeKey(api);
    await this.cli(['models', 'yaml-create', this.state.modelId], { fileName: stored, yaml: '', mode: 'extension', branchId: this.state.branchId });
    if (/\.(view|topic|composite_topic)$/.test(stored)) {
      try { await this.cli(['models', 'yaml-delete', this.state.modelId, '--branch-id', this.state.branchId, '--mode', 'extension', '--file-name', stored]); }
      catch (e) { if (e.status !== 404) throw e; }
    }
    this.state.ignored = (this.state.ignored || []).filter(k => k !== api);
    if (this.state.prov) delete this.state.prov.staged[stored];
    this.state.sent = (this.state.sent || []).filter(k => k !== stored);
    // In a schema Omni has not loaded, this view was in the read only because the branch stored it. The next pull
    // returns fewer views for the schema for that reason, which is not the schema dropping out: forget the count,
    // or the pull would read the whole schema by name and keep it.
    const d = api.indexOf('/') > 0 ? api.slice(0, api.indexOf('/')) : null;
    if (d && !(this.state.pinned || []).includes((this.state.schemaDirs || {})[d] || d)) for (const key of Object.keys(this.state.counts || {})) delete this.state.counts[key][d];
    return this.takeRemote(local);
  }

  // ---------- editing a file as Staged or Merged mode shows it ----------
  // Combined is the default and covers changes, additions and removals. Two jobs need another mode (the agent skill's
  // exceptions): bringing back something a layer marks ignored (visible only in Staged), and removing an override
  // so the definition underneath shows through (a Merged save on a branch).
  layerPath(local, mode) { return path.join(LAYER_DIR, mode, local); }
  parseLayerPath(rel) {
    const parts = rel.split(path.sep), root = LAYER_DIR.split(path.sep);
    if (parts.length < root.length + 2 || root.some((x, i) => parts[i] !== x) || !LAYER_MODES[parts[root.length]]) return null;
    return { mode: parts[root.length], local: parts.slice(root.length + 1).join(path.sep) };
  }

  /** Write an editable copy of the file as `mode` shows it, and return its path (relative to the folder). */
  async openLayer(local, mode) {
    const api = apiName(local), m = LAYER_MODES[mode];
    if (!m) throw new OmniError(`${mode} is not an editable mode.`);
    if (!this.state.branchId) throw new OmniError('Switch to a branch first. The shared model is not edited from here.');
    if (AUTHORED_ONLY.has(api)) throw new OmniError(`${api} is already held in merged form in this folder: edit ${local} itself.`);
    if (mode === 'combined' && !(this.state.files[api] || {}).resolved) throw new OmniError(`${local} is already held in Combined mode: edit the file itself.`);
    const target = this.layerKey(api, mode);
    const r = await this.fetch(this.state.branchId, target, mode);
    const content = (r.files || {})[target] || '';
    this.writeLayer(local, mode, content);
    this.state.layers = this.state.layers || {};
    this.state.layers[`${mode}:${api}`] = { hash: hash(content), checksum: (r.checksums || {})[target], fetchedAtMillis: Date.now() };
    this.save();
    return this.layerPath(local, mode);
  }

  /**
   * The file name a Combined copy reads and writes. For a view only the extended model defines, that is
   * `<view name>.view`: a partial file written to the extended model's own path would create a second view (tested).
   */
  layerKey(api, mode) {
    const meta = this.state.files[api] || {}, name = (this.state.viewNames || {})[api];
    if (meta.storeKey) return meta.storeKey;
    return meta.resolved === 'inherited' && name ? `${name}.view` : api;
  }

  writeLayer(local, mode, content) {
    const m = LAYER_MODES[mode], f = this.abs(this.layerPath(local, mode));
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, `${LAYER_HEAD}${m.label} mode: ${m.what}. Saving writes that to ${this.state.branchName}. This line is not sent.\n${content}`);
  }

  /** Save an edited Staged or Merged copy. Returns the same shape as pushFile. */
  async pushLayer(layerRel) {
    const at = this.parseLayerPath(layerRel);
    if (!at) throw new OmniError(`${layerRel} is not a Staged or Merged copy.`);
    const { mode, local } = at, api = apiName(local), m = LAYER_MODES[mode];
    if (!this.state.branchId) return { status: 'no-branch' };
    const content = fs.readFileSync(this.abs(layerRel), 'utf8').split('\n').filter(l => !l.startsWith(LAYER_HEAD)).join('\n');
    const key = `${mode}:${api}`, meta = (this.state.layers || {})[key];
    if (meta && meta.hash === hash(content)) return { status: 'unchanged' };
    if (!content.trim()) return { status: 'rejected', message: 'An empty file is not sent. To drop everything the branch stores for this file, use "Revert to the shared model’s version".' };
    let hadSchemaProps = false;
    if (mode === 'merged') {
      // A Merged read hides entries marked ignored, so saving it back would turn them into "ignored: shallow" and
      // bring removed fields back after the merge (tested). Refuse rather than do that quietly.
      const [st, ex] = await Promise.all([this.fetch(this.state.branchId, api, 'staged'), this.fetch(null, api, 'extension')]);
      const stored = [(st.files || {})[api] || '', (ex.files || {})[api] || ''];
      if (stored.some(t => /ignored:\s*true/.test(t))) {
        return { status: 'rejected', message: 'This file has entries marked ignored, and a Merged save would bring them back. Make this change in Staged or Combined mode.' };
      }
      hadSchemaProps = /^(table_name|schema):/m.test(stored[0]);
    }
    const target = this.layerKey(api, mode);
    const body = { fileName: target, yaml: content, mode: m.write, branchId: this.state.branchId };
    if (meta && meta.checksum) { body.previousChecksum = meta.checksum; body.fetchedAtMillis = meta.fetchedAtMillis; }
    try {
      await this.cli(['models', 'yaml-create', this.state.modelId], body);
    } catch (e) {
      if (e.conflict) return { status: 'conflict', message: e.message };
      if (e.status === 404 && /Branch .*does not exist/i.test(e.message)) return { status: 'branch-gone', message: e.message };
      if (e.status === 400) return { status: 'rejected', message: e.message };
      throw e;
    }
    // read the layer back, then bring the folder's own copy up to date
    const r = await this.fetch(this.state.branchId, target, mode);
    const now = (r.files || {})[target] || '';
    this.writeLayer(local, mode, now);
    this.state.layers[key] = { hash: hash(now), checksum: (r.checksums || {})[target], fetchedAtMillis: Date.now() };
    const out = { status: 'synced', mode: m.write, local };
    if (mode === 'merged' && !hadSchemaProps) {
      const st = ((await this.fetch(this.state.branchId, api, 'staged')).files || {})[api] || '';
      if (/^(table_name|schema):/m.test(st)) out.warning = 'After this Merged save the branch stores schema properties (table_name, schema) for the file, which a branch should not hold. Revert the file and make the change in Combined mode.';
    }
    out.pull = await this.pull();
    return out;
  }

  /**
   * True when the branch stores something for this file: an edit, a new file, or a delete. Known from the Staged read
   * made at each pull, and from the saves made since. Null when this folder's state has no such read yet.
   */
  branchStores(api) {
    const staged = (this.state.prov || {}).staged;
    if (!staged) return null;
    const key = this.storeKey(api);
    return String(staged[key] || '').trim() !== '' || (this.state.sent || []).includes(key);
  }

  // ---------- changes against the shared model ----------
  /**
   * Files that differ from the shared model. On a branch, a file can differ with nothing stored for it on the branch:
   * the branch reads another dbt environment (tested: `target_schema` and the columns built there differ) or its own
   * schema. Those are kind `env` (or `env-added`, for a file only that environment has) and are not branch changes:
   * there is nothing on the branch to revert, commit or merge.
   */
  changes() {
    const out = [];
    const onBranch = !!this.state.branchId;
    const fromEnv = local => {
      if (!onBranch || !this.inStep(local)) return false;
      const api = apiName(local);
      return !(this.state.files[api] || {}).resolved && this.branchStores(api) === false;
    };
    for (const api of Object.keys(this.state.files)) {
      if (!fs.existsSync(this.abs(localName(api)))) out.push({ file: localName(api), kind: 'deleted' }); // deleted here, still in Omni
    }
    // deleted on this branch: the branch stores the file as ignored
    for (const api of this.state.ignored || []) {
      const local = localName(api);
      if (fs.existsSync(this.basePath(local)) && !fs.existsSync(this.abs(local))) out.push({ file: local, kind: 'removed' });
    }
    for (const local of this.localFiles()) {
      const f = this.abs(local), b = this.basePath(local);
      const cur = fs.readFileSync(f, 'utf8');
      if (!fs.existsSync(b)) out.push({ file: local, kind: fromEnv(local) ? 'env-added' : 'added' });
      else if (fs.readFileSync(b, 'utf8') !== cur) out.push({ file: local, kind: fromEnv(local) ? 'env' : 'modified' });
    }
    return out.sort((a, b) => a.file.localeCompare(b.file));
  }

  // ---------- validate ----------
  /** Map a validator path such as "ecomm__users.view,dimensions,age" to a local file and a line. */
  locate(yamlPath) {
    const parts = String(yamlPath || '').split(',');
    const head = parts[0];
    let api = null;
    if (head in this.state.files) api = head;
    else if (head.endsWith('.view')) {
      const view = head.slice(0, -'.view'.length);
      api = Object.keys(this.state.viewNames).find(k => this.state.viewNames[k] === view) || null;
    }
    if (!api) return { file: null, line: 0 };
    const local = localName(api);
    let line = 0;
    try {
      const lines = fs.readFileSync(this.abs(local), 'utf8').split('\n');
      let from = 0, indent = -1;
      for (const key of parts.slice(1)) {
        const re = new RegExp('^(\\s*)(-\\s*)?["\']?' + key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '["\']?\\s*:');
        let found = -1;
        for (let i = from; i < lines.length; i++) {
          const m = lines[i].match(re);
          if (m && m[1].length > indent) { found = i; indent = m[1].length; break; }
        }
        if (found < 0) break;
        line = found; from = found + 1;
      }
    } catch (e) { /* keep line 0 */ }
    return { file: local, line };
  }

  async validate() {
    const args = ['models', 'validate', this.state.modelId];
    if (this.state.branchId) args.push('--branch-id', this.state.branchId);
    const r = await this.cli(args);
    const list = Array.isArray(r) ? r : (r.issues || []);
    return list.map(i => ({ message: i.message, warning: !!i.is_warning, yamlPath: i.yaml_path, ...this.locate(i.yaml_path) }));
  }

  // ---------- access, git, shipping ----------
  async gitInfo() {
    // a model with no git connection answers with a message, not an error
    try { const r = await this.cli(['models', 'git-get', this.state.modelId]); return r && (r.sshUrl || r.cloneUrl || r.baseBranch) ? r : null; }
    catch (e) { return null; }
  }

  /** What this sign-in may do on the model, and how the model's changes ship. */
  async access() {
    const id = this.state.modelId;
    const [git, who] = await Promise.all([this.gitInfo(), this.cli(['whoami', 'whoami', '--model-id', id]).catch(() => null)]);
    const role = (who && who.rolesByModel && who.rolesByModel[id]) || {};
    const perms = role.permissions || [];
    const pr = git ? git.requirePullRequest || 'never' : null;
    return {
      known: !!who,
      git: !!git, baseBranch: git ? git.baseBranch : null, requirePullRequest: pr,
      protected: !!git && pr !== 'never',            // changes reach the shared model through a pull request
      role: role.baseRole || null,
      canBranch: perms.includes('QUERY_FULL_MODEL'),  // the agent skill's permission map
      canMerge: perms.includes('UPDATE'),
      canRefresh: role.baseRole === 'CONNECTION_ADMIN',
    };
  }

  /** Push the branch to git. Returns the link for opening (or viewing) the pull request. */
  async commit(message) {
    if (!this.state.branchId) throw new OmniError('Switch to a branch first. The shared model changes through a pull request.');
    const r = await this.cli(['models', 'commit', this.state.modelId], { branch_id: this.state.branchId, commit_message: message });
    return { prUrl: r.pr_url || null, raw: r };
  }

  /** Merge the branch into the shared model in Omni. Only where the model does not require a pull request. */
  async merge({ deleteBranch = false } = {}) {
    if (!this.state.branchId) throw new OmniError('Switch to a branch first.');
    return this.cli(['models', 'merge-branch', this.state.modelId, this.state.branchName], deleteBranch ? { delete_branch: true } : {});
  }

  /**
   * Refresh the schema from the database: on the branch when on one, else for the shared model.
   * Waits for the job, then pulls. `onTick` hears the job's status while waiting.
   */
  async refreshSchema(onTick = () => {}) {
    const args = ['models', 'refresh', this.state.modelId];
    if (this.state.branchId) args.push('--branch-id', this.state.branchId);
    let job;
    try { job = await this.cli(args); }
    catch (e) {
      if (/branch_id is not allowed/i.test(e.message)) throw new OmniError('This connection refreshes the schema for the shared model only (branch-based schema refresh is off). Switch to the shared model to refresh.', { status: e.status });
      if (/branch/i.test(e.message) && !this.state.branchId) throw new OmniError(`This connection refreshes the schema on a branch. Switch to a branch to refresh. (${e.message})`, { status: e.status });
      throw e;
    }
    await this.waitForJob(job, 'schema refresh', onTick);
    const pull = await this.pull();
    return { jobId: job.jobId, pull };
  }

  /** The instance's web address, from the Omni CLI's profile. */
  async baseUrl() {
    if (this._baseUrl) return this._baseUrl;
    const cfg = await runCli(this.cliPath, '', ['config', 'show']);
    const prof = (cfg.profiles || {})[this.profile || cfg.defaultProfile] || {};
    if (!prof.apiEndpoint) throw new OmniError('Could not read the instance address from the Omni CLI profile.');
    this._baseUrl = String(prof.apiEndpoint).replace(/\/api\/?.*$/, '').replace(/\/$/, '');
    return this._baseUrl;
  }

  /** The model in Omni's own editor: on a branch, showing only the branch's changes. */
  async ideUrl() {
    const s = this.state;
    return `${await this.baseUrl()}/models/${s.modelId}/ide${s.branchId ? `?branchId=${s.branchId}&mode=staged` : ''}`;
  }
}

module.exports = { OmniBranch, OmniError, localName, apiName, readMode, sqlBlock, STATE_DIR, STATE_FILE, BASE_DIR, LAYER_DIR, LAYER_HEAD, LAYER_MODES };
