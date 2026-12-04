// VS Code layer: puts an Omni model behind the Source Control panel. The folder holds one shared model,
// and the branch in the status bar switches between the shared model and its branches.
// All Omni work is in ./omni.js and goes through the Omni CLI.
'use strict';
const vscode = require('vscode');
const path = require('path');
const fs = require('fs');
const { OmniBranch, STATE_DIR, STATE_FILE, BASE_DIR, LAYER_MODES } = require('./omni');

const BASE_SCHEME = 'omni-shared';
const LAYER_SCHEME = 'omni-layer';
const { show: showPath, SEP } = require('./layers');
// The layer view: where each line comes from. Order, colour and wording for each layer.
const LAYERS = {
  schema: { name: 'Schema', color: 'rgba(140,140,140,0.65)', letter: 'S', says: () => 'generated from the database' },
  shared: { name: 'Shared model', color: '#3794ff', letter: 'M', says: () => 'stored in the shared model' },
  branch: { name: 'Branch', color: '#3fb950', letter: 'B', says: c => `stored on the branch ${c.omni.state.branchName}` },
  extends: { name: 'Inherited', color: '#b180d7', letter: 'E', says: (c, d) => (d.parents.kind === 'model' ? `from ${d.parents.names.join(', ') || 'the model this one extends'}, which this model extends` : `inherited through extends from ${d.parents.names.join(', ') || 'its parent'}`) },
  local: { name: 'Not in Omni yet', color: '#d29922', letter: '•', says: () => 'typed here and not saved to Omni' },
}; // a file as one of Omni's modes shows it, read only
let ctl = null; // the active controller, one per window

/** VS Code started from the Dock does not get the shell's PATH, so look in the usual install folders too. */
function findCli(name) {
  if (name.includes(path.sep)) return name;
  const dirs = [...(process.env.PATH || '').split(path.delimiter), '/opt/homebrew/bin', '/usr/local/bin', path.join(process.env.HOME || '', '.local', 'bin'), path.join(process.env.HOME || '', 'go', 'bin')];
  for (const d of dirs) { if (d && fs.existsSync(path.join(d, name))) return path.join(d, name); }
  return name;
}

const agent = require('./agent');

class Controller {
  constructor(context, root) {
    this.context = context;
    this.root = root;
    const cfg = vscode.workspace.getConfiguration('omniBranch');
    this.omni = new OmniBranch(root, { cliPath: findCli(cfg.get('cliPath') || 'omni'), profile: cfg.get('profile') || '' });
    this.out = vscode.window.createOutputChannel('Omni');
    this.diag = vscode.languages.createDiagnosticCollection('omni');
    this.saveErrors = new Map(); // file -> message from a refused save
    this.issues = [];
    this.busy = Promise.resolve();
    this.validateTimer = null;
    this.nagged = false; // the 'you are on the shared model' note shows once per stay
    this.changed = new Map();   // file -> true when the change came from an editor save, false from the file watcher
    this.attempted = new Map(); // file -> hash of the content last sent, so a refused file is not sent again unedited
    this.flushTimer = null;
    this.watcher = null;
    this.deleted = new Set();     // files deleted on disk, waiting for the next flush
    this.fileWarnings = new Map(); // file -> a caution Omni's save raised
    this.access = null;           // what this sign-in may do on the model, and how its changes ship
    this.layerTypes = null;       // one editor decoration per layer, made on first use
    this.lastPaint = null;        // what the layer view last drew, for the tests
    this.paintTimer = null;
    this.outcomes = new Map();    // file -> what Omni said about the last change to it, for the results file an agent reads
    this.queued = 0;              // pieces of Omni work waiting or running
    this.lastReport = '';
    this.schemaRequests = new Map(); // schema an agent asked for -> what came of it
    this.requesting = new Set();
    this.lastSchemaList = '';
    this.scm = null;
    context.subscriptions.push(this.out, this.diag);
  }

  log(msg) { this.out.appendLine(`[${new Date().toLocaleTimeString()}] ${msg}`); (this.lines = this.lines || []).push(msg); if (this.lines.length > 300) this.lines.shift(); }
  uri(local) { return vscode.Uri.file(path.join(this.root, local)); }
  rel(uri) { return path.relative(this.root, uri.fsPath); }

  /** Run Omni work one piece at a time. */
  enqueue(title, fn) {
    this.queued++; this.report();
    const run = async () => { try { return await fn(); } finally { this.queued--; this.report(); } };
    this.busy = this.busy.then(run, run);
    return this.busy.catch(e => { this.log(`${title} failed: ${e.message}`); vscode.window.showErrorMessage(`Omni: ${e.message}`); });
  }
  /** Show that work is under way: the Source Control view's bar, plus a spinner with the title in the status bar, or a notification when loud. */
  progress(title, fn, loud) {
    const P = vscode.ProgressLocation;
    const where = [loud ? P.Notification : P.Window, P.SourceControl].filter(l => l !== undefined);
    return where.reduce((inner, location) => () => vscode.window.withProgress({ location, title: `Omni: ${title}…` }, inner), fn)();
  }
  /** The same, in turn behind whatever is already running. */
  queue(title, fn, loud) { return this.enqueue(title, () => this.progress(title, fn, loud)); }

  /** Resolves when nothing is queued or about to be: used by the tests. */
  async idle() {
    do { await new Promise(r => setTimeout(r, 60)); try { await this.busy; } catch (e) { /* reported already */ } }
    while (this.flushTimer || this.validateTimer || this.changed.size);
    try { await this.busy; } catch (e) { /* reported already */ }
  }

  // ---------- for a coding agent working in the folder ----------
  /** The instruction files an agent reads on starting in this folder. A file a person has made their own is left alone. */
  writeAgentFiles() {
    if (vscode.workspace.getConfiguration('omniBranch').get('agentFiles') === false) return;
    for (const [name, text] of Object.entries(agent.FILES)) {
      const f = path.join(this.root, name);
      try {
        const have = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null;
        if (have === text) continue;
        if (have !== null && !have.startsWith(agent.MARK)) { this.log(`${name} is your own file, so the agent instructions were not written to it`); continue; }
        fs.writeFileSync(f, text);
        this.log(`${have === null ? 'Wrote' : 'Updated'} ${name}: instructions for a coding agent working in this folder`);
      } catch (e) { this.log(`Could not write ${name}: ${e.message}`); }
    }
  }

  /** Note what Omni said about a change to one file. */
  outcome(rel, result, more) { this.outcomes.set(rel, { result, at: new Date().toISOString(), ...(more || {}) }); }

  /** Keep .omni/results.json current: what an agent reads after writing a file, since it cannot see the Problems panel. */
  report() {
    if (!this.scm || !this.omni.state) return;
    const s = this.omni.state, on = this.omni.onBranch();
    const errors = this.issues.filter(i => !i.warning).length;
    const body = {
      about: 'Kept current by the Omni Branch extension in VS Code. Read it after changing a model file. Do not edit it.',
      busy: this.queued > 0 || this.changed.size > 0 || this.deleted.size > 0 || !!this.flushTimer || !!this.validateTimer,
      model: { id: s.modelId, name: s.modelName || null },
      branch: on ? { id: s.branchId, name: s.branchName } : null,
      saves: on ? `A changed model file is sent to the branch ${s.branchName}.` : 'The folder is on the shared model: changes stay on this computer until a person switches to a branch.',
      files: Object.fromEntries([...this.outcomes].map(([f, o]) => [f.split(path.sep).join('/'), o])),
      notInOmni: (this.notSent || []).map(f => f.split(path.sep).join('/')),
      schemaRequests: Object.fromEntries(this.schemaRequests),
      validation: this.validatedAt ? { at: this.validatedAt, errors, warnings: this.issues.length - errors,
        issues: this.issues.map(i => ({ file: i.file ? i.file.split(path.sep).join('/') : null, line: i.file ? i.line + 1 : null, severity: i.warning ? 'warning' : 'error', message: i.message })) } : null,
    };
    const text = JSON.stringify(body, null, 1);
    if (text === this.lastReport) return;
    this.lastReport = text;
    try {
      const f = path.join(this.root, STATE_DIR, agent.RESULTS_FILE);
      fs.writeFileSync(`${f}.tmp`, JSON.stringify({ updated: new Date().toISOString(), ...body }, null, 1));
      fs.renameSync(`${f}.tmp`, f);
    } catch (e) { /* the folder is gone or not writable: nothing an agent could read anyway */ }
  }

  /** Keep .omni/schemas.json current: every schema the connection has, and which are in the folder. */
  writeSchemaList() {
    if (!this.scm || !this.omni.state || !this.schemas) return;
    const of = state => this.schemas.filter(x => x.state === state);
    const body = {
      about: `Kept current by the Omni Branch extension in VS Code. Every schema the connection has. To bring one into the folder, or the rest of one that is partly here, create an empty file named for it in ${STATE_DIR}/${agent.LOAD_DIR}/, then read schemaRequests in ${STATE_DIR}/${agent.RESULTS_FILE}. Do not edit this file.`,
      inFolder: of('here').map(x => x.name),
      partlyInFolder: of('partly').map(x => ({ name: x.name, viewsHere: x.here, viewsInSchema: x.total })),
      notInFolder: of('absent').map(x => x.name),
    };
    const virtual = this.schemas.filter(x => x.virtual);
    if (virtual.length) {
      body.virtual = virtual.map(x => (x.virtual.kind === 'dbt' ? { name: x.name, madeFrom: 'dbt models' }
        : { name: x.name, madeFrom: 'a copy of another schema', fromSchema: x.virtual.from || null, userAttribute: x.virtual.attribute || null }));
      if (this.dbtEnv) body.dbtEnvironment = this.dbtEnv;
    }
    const text = JSON.stringify(body, null, 1);
    if (text === this.lastSchemaList) return;
    this.lastSchemaList = text;
    try {
      const f = path.join(this.root, STATE_DIR, agent.SCHEMAS_FILE);
      fs.writeFileSync(`${f}.tmp`, JSON.stringify({ updated: new Date().toISOString(), ...body }, null, 1));
      fs.renameSync(`${f}.tmp`, f);
    } catch (e) { /* nothing an agent could read anyway */ }
  }

  /** Watch for an agent asking for a schema: a file named for the schema under .omni/load-schema/. */
  watchRequests() {
    if (this.requestWatcher) this.requestWatcher.dispose();
    this.requestWatcher = null;
    const dir = path.join(this.root, STATE_DIR, agent.LOAD_DIR);
    try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { return; }
    this.requestWatcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(this.root, `${STATE_DIR}/${agent.LOAD_DIR}/*`));
    this.requestWatcher.onDidCreate(() => this.sweepRequests());
    this.requestWatcher.onDidChange(() => this.sweepRequests());
    this.context.subscriptions.push(this.requestWatcher);
    // the list an agent reads, without waiting for a person to open the Omni Schemas view
    this.enqueue('Listing schemas', () => this.schemaStates(false).catch(e => this.log(`Could not list schemas: ${e.message}`)));
    this.sweepRequests(); // any left from before the window opened
  }

  sweepRequests() {
    if (!this.scm) return;
    let names = [];
    try { names = fs.readdirSync(path.join(this.root, STATE_DIR, agent.LOAD_DIR)).filter(n => !n.startsWith('.') && !n.endsWith('.tmp')); } catch (e) { return; }
    for (const n of names) this.requestSchema(n);
  }

  /** Load a schema an agent asked for, and say in the results file what came of it. The request file goes when the answer is in. */
  requestSchema(asked) {
    if (this.requesting.has(asked)) return;
    this.requesting.add(asked);
    const done = (result, more) => { this.schemaRequests.set(asked, { result, at: new Date().toISOString(), ...(more || {}) }); this.log(`Schema ${asked}, asked for by a file in ${STATE_DIR}/${agent.LOAD_DIR}: ${result}`); };
    const where = name => ({ schema: name, files: this.omni.schemaFiles(name).length, folders: [...new Set(this.omni.schemaFiles(name).map(f => f.split(path.sep)[0]))] });
    return this.enqueue(`Loading schema ${asked}`, async () => {
      try {
        const find = list => list.find(x => x.name === asked) || list.find(x => x.name.toLowerCase() === asked.toLowerCase());
        const was = find(await this.schemaStates(false)) || find(await this.schemaStates(true));
        if (!was) return done('unknown schema', { message: `The connection has no schema by this name. The names are in ${STATE_DIR}/${agent.SCHEMAS_FILE}.` });
        const name = was.name;
        if (was.state === 'here') return done('already in folder', where(name));
        const r = await this.progress(`Loading schema ${name}, asked for by a coding agent`, () => this.loadSchemaNow(name), true);
        if (r.files.length) done('loaded', { ...where(name), ...(was.state === 'partly' ? { note: `The folder had ${was.here} of this schema's views, the ones the model or the branch stores. The rest are here now.` } : {}) });
        else done('no views', { schema: name, message: `Omni has no views for this schema on ${this.omni.label()}.` });
      } catch (e) { done('failed', { message: e.message }); }
      finally {
        try { fs.rmSync(path.join(this.root, STATE_DIR, agent.LOAD_DIR, asked), { force: true, recursive: true }); } catch (e) { /* gone already */ }
        this.requesting.delete(asked);
      }
    });
  }

  // ---------- source control panel ----------
  attach() {
    this.omni.load();
    if (this.scm) this.scm.dispose();
    this.scm = vscode.scm.createSourceControl('omni', 'Omni', vscode.Uri.file(this.root));
    this.scm.acceptInputCommand = { command: 'omniBranch.commit', title: 'Commit and push the branch to git' };
    this.scm.quickDiffProvider = {
      provideOriginalResource: uri => {
        if (uri.scheme !== 'file') return null;
        const rel = this.rel(uri);
        return this.omni.isModelFile(rel) && fs.existsSync(this.omni.basePath(rel)) ? uri.with({ scheme: BASE_SCHEME }) : null;
      },
    };
    this.group = this.scm.createResourceGroup('changes', 'Branch changes');
    this.group.hideWhenEmpty = false;
    // files that differ from the shared model with nothing stored for them on the branch: not changes to commit
    this.envGroup = this.scm.createResourceGroup('environment', 'Not from this branch');
    this.envGroup.hideWhenEmpty = true;
    this.context.subscriptions.push(this.scm);
    vscode.commands.executeCommand('setContext', 'omniBranch.active', true);
    this.allSchemas = !!(this.context.workspaceState && this.context.workspaceState.get && this.context.workspaceState.get('omniBranch.allSchemas'));
    vscode.commands.executeCommand('setContext', 'omniBranch.allSchemas', this.allSchemas);
    this.writeAgentFiles();
    this.schemaProvider();
    this.fileBadges = activate.fileBadges || null;
    this.watch();
    this.refresh();
    this.watchRequests();
    this.loadAccess();
    if (!this.omni.state.modelName) { // a folder connected by an earlier version
      this.omni.modelName(this.omni.state.modelId).then(n => { if (n) { this.omni.state.modelName = n; this.omni.save(); this.refresh(); } });
    }
  }

  /** Read the model's git settings and this sign-in's permissions, and show or hide the buttons that depend on them. */
  loadAccess() {
    return this.omni.access().then(a => {
      this.access = a;
      this.log(`Access: role ${a.role || 'unknown'}; ${a.git ? `git, pull request required: ${a.requirePullRequest}` : 'no git'}; can branch ${a.canBranch}, can merge ${a.canMerge}, can refresh schema ${a.canRefresh}`);
      this.refresh();
    }, e => this.log(`Could not read access: ${e.message}`));
  }

  setContexts() {
    const a = this.access || {}, on = this.omni.onBranch();
    const set = (k, v) => vscode.commands.executeCommand('setContext', `omniBranch.${k}`, !!v);
    set('onBranch', on);
    set('canRefresh', a.canRefresh);
    set('canMerge', on && a.canMerge && !a.protected);
    set('git', a.git);
  }

  refresh() {
    if (!this.scm) return;
    this.setContexts();
    const s = this.omni.state;
    const onBranch = this.omni.onBranch();
    const every = this.omni.changes();
    const isEnv = c => c.kind === 'env' || c.kind === 'env-added';
    const changes = every.filter(c => !isEnv(c)), fromEnv = every.filter(isEnv);
    this.notSent = this.omni.unsynced();
    this.pending = onBranch ? [] : this.notSent;
    this.group.label = onBranch ? 'Branch changes' : 'Local edits, not on a branch';
    const a = this.access;
    this.scm.inputBox.placeholder = !onBranch ? 'On the shared model: switch to a branch to commit'
      : a && !a.git ? 'This model has no git connection: use "Omni: Merge branch"'
      : 'Commit message: pushes this branch to git';
    this.group.resourceStates = changes.map(c => {
      const file = this.uri(c.file);
      const base = file.with({ scheme: BASE_SCHEME });
      const where = onBranch ? 'on this branch' : 'here, not in Omni';
      const inShared = fs.existsSync(this.omni.basePath(c.file));
      if (c.kind === 'removed') {
        return {
          resourceUri: file,
          decorations: { tooltip: 'Deleted on this branch (ignored). It leaves the shared model when the branch merges.', strikeThrough: true, faded: false },
          contextValue: 'removed',
          command: { command: 'vscode.open', title: 'Open the shared model’s copy', arguments: [base] },
        };
      }
      if (c.kind === 'deleted') {
        return {
          resourceUri: file,
          decorations: { tooltip: 'Deleted here, still in Omni. A pull brings it back.', strikeThrough: true, faded: true },
          contextValue: inShared ? 'deleted-shared' : 'deleted',
          command: inShared ? { command: 'vscode.open', title: 'Open the shared model’s copy', arguments: [base] } : undefined,
        };
      }
      return {
        resourceUri: file,
        decorations: { tooltip: `${c.kind === 'added' ? 'Added' : 'Changed'} ${where}`, faded: false },
        contextValue: c.kind,
        command: c.kind === 'added'
          ? { command: 'vscode.open', title: 'Open', arguments: [file] }
          : { command: 'vscode.diff', title: 'Compare with the shared model', arguments: [base, file, `${path.basename(c.file)} (shared model ↔ ${s.branchName || 'local edit'})`] },
      };
    });
    const env = this.dbtEnv && !this.dbtEnv.isDefault ? this.dbtEnv : null;
    const envWhy = env ? `this branch reads the dbt environment ${env.name || env.targetSchema}${env.targetSchema ? ` (${env.targetSchema})` : ''}, and the shared model reads production`
      : 'this branch reads a different dbt environment or schema than the shared model';
    this.envGroup.label = env ? `dbt environment: ${env.name || env.targetSchema}` : 'Not from this branch'; // short: the side bar is narrow
    this.envGroup.resourceStates = fromEnv.map(c => {
      const file = this.uri(c.file), base = file.with({ scheme: BASE_SCHEME });
      return {
        resourceUri: file,
        decorations: { tooltip: `${c.kind === 'env-added' ? 'Not in the shared model' : 'Differs from the shared model'} because ${envWhy}. The branch stores no change to this file, so there is nothing here to revert, commit or merge.`, faded: true },
        contextValue: c.kind,
        command: c.kind === 'env-added' ? { command: 'vscode.open', title: 'Open', arguments: [file] }
          : { command: 'vscode.diff', title: 'Compare with the shared model', arguments: [base, file, `${path.basename(c.file)} (shared model ↔ ${s.branchName}, by environment)`] },
      };
    });
    this.scm.count = changes.length;
    const guard = !a ? '' : a.protected ? ' The shared model is protected: changes reach it through a pull request.' : a.git ? ' Pull requests are not required on this model.' : ' This model has no git connection: branches merge in Omni.';
    const held = this.heldMode();
    this.scm.statusBarCommands = [
      { command: 'omniBranch.switchBranch', title: `$(git-branch) ${this.omni.label()}`, tooltip: `Omni: click to switch branch.${guard}` },
      { command: 'omniBranch.viewAs', title: `$(layers) ${held.label}`, tooltip: `${held.why} Click to open the current file in another mode. On a branch, Staged and Merged are editable.` },
      { command: 'omniBranch.toggleLayers', title: `$(symbol-color) Layers ${this.layersOn() ? 'on' : 'off'}`, tooltip: this.layersOn() ? 'A coloured bar beside each line shows where it comes from: schema, shared model, branch or extends. Click to turn off.' : 'Show where each line comes from: schema, shared model, branch or extends. Costs one extra read of the model per pull. Click to turn on.' },
      { command: 'omniBranch.pull', title: '$(sync)', tooltip: `Pull from Omni (last pull ${s.lastPull || 'never'})` },
    ];
    this.publishDiagnostics();
    this.paintAll();
    this.report();
    this.writeSchemaList();
    this.treeChanged();
  }

  // ---------- the layer view: where each line comes from ----------
  layersOn() { return !!(this.omni.state && this.omni.state.layersOn); }

  /** The layer data for an open document, read from its current text, or null when it is not a model file here. */
  layersFor(doc) {
    if (!this.scm || !this.layersOn() || !doc || doc.uri.scheme !== 'file') return null;
    const rel = this.rel(doc.uri);
    if (rel.startsWith('..') || !this.omni.isModelFile(rel)) return null;
    try { return { rel, data: this.omni.layersOf(rel, doc.getText()) }; } catch (e) { return null; }
  }

  /** Draw (or clear) the coloured bar in the gutter beside each line of one editor. */
  paint(editor) {
    if (!vscode.window.createTextEditorDecorationType || !editor || !editor.setDecorations) return;
    if (!this.layerTypes) {
      if (!this.layersOn()) return;
      this.layerTypes = {};
      for (const [k, l] of Object.entries(LAYERS)) {
        // the bar goes in the gutter, left of the line numbers: a border on the line itself is drawn over the first letter
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="6" height="20" viewBox="0 0 6 20"><rect x="1" y="0" width="4" height="20" fill="${l.color}"/></svg>`;
        this.layerTypes[k] = vscode.window.createTextEditorDecorationType({
          gutterIconPath: vscode.Uri.parse(`data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`), gutterIconSize: 'auto 100%',
          overviewRulerColor: l.color, overviewRulerLane: (vscode.OverviewRulerLane || {}).Left });
        this.context.subscriptions.push(this.layerTypes[k]);
      }
    }
    const found = this.layersFor(editor.document);
    const byLayer = Object.fromEntries(Object.keys(LAYERS).map(k => [k, []]));
    if (found) found.data.lines.forEach((layer, i) => { if (layer) byLayer[layer].push(i); });
    for (const k of Object.keys(LAYERS)) editor.setDecorations(this.layerTypes[k], byLayer[k].map(i => new vscode.Range(i, 0, i, 0)));
    if (found) this.lastPaint = { rel: found.rel, byLayer };
  }

  paintAll() {
    for (const ed of vscode.window.visibleTextEditors || []) this.paint(ed);
    if (this.fileBadges) this.fileBadges.fire(undefined);
  }
  paintSoon() { clearTimeout(this.paintTimer); this.paintTimer = setTimeout(() => this.paintAll(), 250); }

  /** Switch the layer view on or off. On makes one extra read of the model; off stops making it. */
  toggleLayers(on) {
    const want = on === undefined || typeof on !== 'boolean' ? !this.layersOn() : on;
    return this.queue(want ? 'Reading what each layer stores' : 'Turning the layer view off', async () => {
      await this.omni.setLayers(want);
      this.log(`Layer view ${want ? 'on' : 'off'}`);
      this.refresh();
      if (want) vscode.window.showInformationMessage('Omni layers: grey = schema, blue = shared model, green = this branch, purple = inherited through extends, amber = not in Omni yet. Hover a line for details.');
    });
  }

  /** The hover for one line, when the layer view is on. */
  hover(doc, position) {
    const found = this.layersFor(doc);
    if (!found) return null;
    const { data } = found, layer = data.lines[position.line];
    if (!layer) return null;
    const p = data.paths[position.line], l = LAYERS[layer];
    const isField = p && data.paths.some((q, i) => q && q.startsWith(p + SEP) && data.lines[i]);
    const md = [`**Omni layer: ${l.name}.** ${isField ? 'The earliest layer with anything under this line is' : 'This line is'} ${l.says(this, data)}.`];
    for (const [who, list] of [['this branch', data.hidden.branch], ['the shared model', data.hidden.shared]]) {
      const here = list.filter(h => p && (h === p || h.startsWith(p + SEP))).map(h => `\`${showPath(h.slice(p.length + (h === p ? 0 : 1))) || showPath(h)}\``);
      if (here.length) md.push(`Hidden here by ${who}: ${here.join(', ')}.`);
    }
    return new vscode.Hover(new vscode.MarkdownString(md.join('\n\n')));
  }

  /** The letter beside a file in the Explorer and Source Control lists. */
  fileBadge(uri) {
    if (!this.scm || !this.layersOn() || uri.scheme !== 'file') return undefined;
    const rel = this.rel(uri);
    if (rel.startsWith('..') || !this.omni.isModelFile(rel)) return undefined;
    const layer = this.omni.fileLayer(rel);
    if (!layer || layer === 'schema') return undefined;
    const l = LAYERS[layer], tip = { branch: 'This branch stores something for this file', shared: 'The shared model stores something for this file', extends: 'This file comes from a model this one extends' }[layer];
    return vscode.FileDecoration ? new vscode.FileDecoration(l.letter, `Omni: ${tip}`) : { badge: l.letter, tooltip: `Omni: ${tip}` };
  }

  /** The mode the open file is held in: Combined, or Fully resolved where `extends` brings content into it. */
  heldMode() {
    const ed = vscode.window.activeTextEditor;
    const rel = ed && ed.document && ed.document.uri.scheme === 'file' ? this.rel(ed.document.uri) : null;
    const layer = rel && this.omni.parseLayerPath(rel);
    if (layer) return { label: `${LAYER_MODES[layer.mode].label} copy`, why: `An editable ${LAYER_MODES[layer.mode].label} copy of ${path.basename(layer.local)}.` };
    const meta = rel && this.omni.state.files[rel.split(path.sep).join('/').replace(/\.yaml$/, '')];
    if (meta && meta.resolved === 'inherited') return { label: 'Fully resolved', why: 'This file comes from a model this one extends. It is shown fully resolved, and a save stores only your change in this model.' };
    if (meta && meta.resolved) return { label: 'Fully resolved', why: 'This file uses extends, so it is shown fully resolved: its own content plus what it inherits. A save stores only what differs from the inherited definition.' };
    return { label: 'Combined', why: 'This folder holds the model in Omni’s Combined mode.' };
  }

  /** Update only the status bar, for when the open file changes. */
  refreshStatus() {
    if (!this.scm || !this.scm.statusBarCommands) return;
    const held = this.heldMode(), cmds = this.scm.statusBarCommands.slice();
    const i = cmds.findIndex(c => c.command === 'omniBranch.viewAs');
    if (i < 0 || cmds[i].title === `$(layers) ${held.label}`) return;
    cmds[i] = { ...cmds[i], title: `$(layers) ${held.label}`, tooltip: `${held.why} Click to open the current file in another mode. On a branch, Staged and Merged are editable.` };
    this.scm.statusBarCommands = cmds;
  }

  publishDiagnostics() {
    this.diag.clear();
    const byFile = new Map();
    const add = (file, line, message, severity) => {
      if (!byFile.has(file)) byFile.set(file, []);
      const d = new vscode.Diagnostic(new vscode.Range(line, 0, line, 200), message, severity);
      d.source = 'Omni';
      byFile.get(file).push(d);
    };
    for (const [file, message] of this.saveErrors) add(file, 0, `Not saved to Omni: ${message}`, vscode.DiagnosticSeverity.Error);
    for (const [file, message] of this.fileWarnings) add(file, 0, message, vscode.DiagnosticSeverity.Warning);
    for (const file of this.pending || []) add(file, 0, 'Not in Omni: this folder is on the shared model. Switch to a branch to save this edit there.', vscode.DiagnosticSeverity.Information);
    for (const i of this.issues) {
      if (i.file) add(i.file, i.line, i.message, i.warning ? vscode.DiagnosticSeverity.Warning : vscode.DiagnosticSeverity.Error);
    }
    for (const [file, list] of byFile) this.diag.set(this.uri(file), list);
  }

  // ---------- file changes: editor saves and writes straight to disk take the same path ----------
  watch() {
    if (this.watcher) this.watcher.dispose();
    this.watcher = null;
    if (!vscode.workspace.getConfiguration('omniBranch').get('watchFiles')) return;
    this.watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(this.root, '**/*.yaml'));
    this.watcher.onDidChange(uri => this.touch(uri, false));
    this.watcher.onDidCreate(uri => this.touch(uri, false));
    this.watcher.onDidDelete(uri => this.gone(uri));
    this.context.subscriptions.push(this.watcher);
  }

  onSave(doc) {
    if (doc.uri.scheme !== 'file' || !this.scm) return;
    const rel = this.rel(doc.uri);
    if (this.omni.parseLayerPath(rel)) return this.saveLayer(rel);
    this.touch(doc.uri, true);
  }

  /** A save of an editable Staged or Merged copy: write that layer, then bring the Combined copy up to date. */
  saveLayer(rel) {
    const { mode, local } = this.omni.parseLayerPath(rel), label = LAYER_MODES[mode].label, name = path.basename(local);
    return this.queue(`Saving the ${label} copy of ${name} to Omni`, async () => {
      const r = await this.omni.pushLayer(rel);
      if (r.status === 'synced') {
        this.saveErrors.delete(rel);
        if (r.warning) { this.fileWarnings.set(rel, r.warning); vscode.window.showWarningMessage(`Omni: ${r.warning}`); } else this.fileWarnings.delete(rel);
        this.saveErrors.delete(local); this.attempted.delete(local); // a save Omni refused in the folder's own copy is settled by this one
        this.log(`Saved the ${label} copy of ${local} to ${this.omni.state.branchName} (in ${r.mode} mode); ${r.pull.written.length} file(s) in the folder updated`);
        this.scheduleValidate();
      } else if (r.status === 'rejected') {
        this.saveErrors.set(rel, r.message);
        this.log(`Omni refused the ${label} copy of ${local}: ${r.message}`);
        vscode.window.showErrorMessage(`Omni refused ${name} (${label}): ${r.message.split('\n')[0]}`);
      } else if (r.status === 'conflict') {
        this.saveErrors.set(rel, 'changed on the branch since this copy was opened');
        vscode.window.showWarningMessage(`${name} changed on the branch since this ${label} copy was opened. Nothing was sent: open the ${label} copy again.`);
      } else if (r.status === 'branch-gone' || r.status === 'no-branch') {
        vscode.window.showWarningMessage(`This ${label} copy belongs to a branch the folder is no longer on. Nothing was sent.`);
      }
      this.refresh();
      return r;
    });
  }

  /** A model file changed. An editor save is sent at once; changes on disk are gathered for a moment first. */
  touch(uri, fromEditor) {
    if (!this.scm) return;
    const rel = this.rel(uri);
    if (rel.startsWith('..') || !this.omni.isModelFile(rel)) return;
    this.changed.set(rel, fromEditor || this.changed.get(rel) || false);
    clearTimeout(this.flushTimer);
    if (fromEditor) { this.flushTimer = null; this.flush(); }
    else this.flushTimer = setTimeout(() => { this.flushTimer = null; this.flush(); }, 500);
    this.report();
  }

  gone(uri) {
    if (!this.scm) return;
    const rel = this.rel(uri);
    if (rel.startsWith('..') || !this.omni.isModelFile(rel)) return;
    this.deleted.add(rel);
    clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(() => { this.flushTimer = null; this.flush(); }, 500);
    this.report();
  }

  flush() {
    const batch = [...this.changed]; this.changed.clear();
    const gone = [...this.deleted]; this.deleted.clear();
    if (!batch.length && !gone.length) { this.report(); return; }
    return this.enqueue('Saving to Omni', async () => {
      // deletes first, so a rename (a delete and an add) lands in that order
      const tracked = new Set(this.omni.changes().filter(c => c.kind === 'deleted').map(c => c.file));
      const dels = gone.filter(rel => tracked.has(rel)); // deleted here and still in Omni; our own removals are not tracked any more
      for (const rel of gone) { this.attempted.delete(rel); this.saveErrors.delete(rel); this.fileWarnings.delete(rel); this.outcomes.delete(rel); }
      if (dels.length) await this.sendDeletes(dels);
      const todo = batch.filter(([rel, fromEditor]) => {
        const h = this.omni.fileHash(rel);
        if (h === null) return false;
        if (this.omni.inStep(rel)) { // our own write, or back to Omni's copy
          if (this.outcomes.has(rel) && this.outcomes.get(rel).result !== 'saved') this.outcomes.delete(rel); // nothing left to report: the file matches what Omni has
          this.attempted.delete(rel); this.saveErrors.delete(rel); return false;
        }
        return fromEditor || this.attempted.get(rel) !== h;
      });
      if (todo.length) {
        const title = todo.length === 1 ? `Saving ${path.basename(todo[0][0])} to Omni` : `Saving ${todo.length} files to Omni`;
        await this.progress(title, async () => { for (const [rel, fromEditor] of todo) await this.send(rel, fromEditor); });
      }
      this.refresh();
    });
  }

  /** Files deleted on disk that Omni still has. On a branch the delete is sent; on the shared model it stays local. */
  async sendDeletes(dels) {
    if (!this.omni.onBranch()) { for (const rel of dels) { this.outcome(rel, 'kept local', { message: 'Deleted here only: the folder is on the shared model. A pull brings the file back.' }); this.log(`${rel} was deleted here. It is still in Omni, and a pull brings it back.`); } return; }
    if (!vscode.workspace.getConfiguration('omniBranch').get('sendDeletes')) { for (const rel of dels) this.log(`${rel} was deleted here and is still on the branch (sending deletes is turned off).`); return; }
    if (dels.length > 5) { // many at once is more likely an accident than an intent
      const go = await vscode.window.showWarningMessage(`${dels.length} files were deleted in this folder. Delete them from ${this.omni.label()} too?`,
        { modal: true, detail: dels.slice(0, 12).join('\n') + (dels.length > 12 ? '\n…' : '') }, 'Delete from the branch');
      if (!go) { this.log(`${dels.length} deleted files kept on the branch. A pull brings them back.`); return; }
    }
    await this.progress(dels.length === 1 ? `Deleting ${path.basename(dels[0])} from the branch` : `Deleting ${dels.length} files from the branch`, async () => {
      for (const rel of dels) {
        try {
          const r = await this.omni.deleteRemote(rel);
          this.outcome(rel, 'deleted', { note: r.how === 'ignored' ? 'the shared model has this file, so the branch marks it ignored' : 'the file was added on this branch' });
          this.log(`Deleted ${rel} from ${this.omni.state.branchName} (${r.how === 'ignored' ? 'in the shared model, so marked ignored on the branch' : 'it was added on this branch'})`);
        } catch (e) {
          this.outcome(rel, 'delete failed', { message: e.message });
          this.log(`Could not delete ${rel} from the branch: ${e.message}`);
          vscode.window.showWarningMessage(`Omni: ${path.basename(rel)} was not deleted from the branch. ${e.message} A pull brings it back.`);
        }
      }
    });
    this.scheduleValidate();
  }

  /** Send one changed file to the branch and show what Omni said. Runs inside the queue. */
  async send(rel, fromEditor) {
    this.attempted.set(rel, this.omni.fileHash(rel));
    const how = fromEditor ? '' : ' (changed on disk)';
    const r = await this.omni.pushFile(rel);
    if (r.status === 'no-branch') {
      this.outcome(rel, 'kept local', { message: 'Not sent: the folder is on the shared model. A person has to switch to a branch.' });
      this.log(`${rel} kept on this computer only${how}: the folder is on the shared model`);
      if (!this.nagged) {
        this.nagged = true;
        vscode.window.showWarningMessage('This folder is on the shared model, so the change stayed on this computer. Switch to a branch to send it to Omni.', 'Switch or create branch')
          .then(p => { if (p) this.switchBranch().catch(e => vscode.window.showErrorMessage(`Omni: ${e.message}`)); });
      }
    } else if (r.status === 'branch-gone') {
      this.saveErrors.set(rel, 'the branch no longer exists in Omni');
      this.outcome(rel, 'refused', { message: 'The branch no longer exists in Omni. A person has to switch to another branch.' });
      this.log(`${rel} not saved${how}: ${this.omni.state.branchName} no longer exists in Omni`);
      vscode.window.showWarningMessage(`${this.omni.state.branchName} no longer exists in Omni, usually because its pull request merged. Your edit is still in this folder.`, 'Switch branch')
        .then(p => { if (p) this.switchBranch().catch(e => vscode.window.showErrorMessage(`Omni: ${e.message}`)); });
    } else if (r.status === 'synced') {
      this.saveErrors.delete(rel);
      this.outcome(rel, 'saved', { ...(r.mode && r.mode !== 'combined' ? { mode: r.mode } : {}), ...(r.reformatted ? { reformatted: true } : {}), ...(r.renamed ? { storedAs: r.arrived || [] } : {}), ...(r.warning ? { warning: r.warning } : {}) });
      if (r.warning) { this.fileWarnings.set(rel, r.warning); this.log(`Caution on ${rel}: ${r.warning}`); } else this.fileWarnings.delete(rel);
      this.log(`Saved ${rel} to ${this.omni.state.branchName}${how}${r.mode && r.mode !== 'combined' ? ` (in ${r.mode} mode)` : ''}${r.reformatted ? ' (reformatted by Omni)' : ''}${r.renamed ? ` (Omni stored it as ${r.arrived.join(', ') || 'another file'})` : ''}`);
      this.scheduleValidate();
    } else if (r.status === 'rejected' && r.needsCombined) {
      this.saveErrors.set(rel, r.message);
      this.outcome(rel, 'refused', { message: `${r.message} This file uses extends on a field or an inline view, which Omni does not take as a whole-file save. A person has to make the change in a Combined copy in VS Code.` });
      this.log(`Omni refused a fully resolved save of ${rel}${how}: ${r.message}`);
      vscode.window.showErrorMessage(`Omni does not take a fully resolved save of ${path.basename(rel)}, because it uses extends on a field or an inline view. Nothing was stored. Make the change in a Combined copy, with only what you are changing.`, 'Open Combined copy')
        .then(p => { if (p) this.viewAs(this.uri(rel), 'combined').catch(e => vscode.window.showErrorMessage(`Omni: ${e.message}`)); });
    } else if (r.status === 'rejected') {
      this.saveErrors.set(rel, r.message);
      this.outcome(rel, 'refused', { message: r.message });
      this.log(`Omni refused ${rel}${how}: ${r.message}`);
      vscode.window.showErrorMessage(`Omni refused ${path.basename(rel)}: ${r.message.split('\n')[0]}`);
    } else if (r.status === 'conflict') {
      this.log(`Conflict on ${rel}${how}: ${r.message}`);
      this.outcome(rel, 'conflict', { message: 'The file changed on the branch since this folder last read it. Nothing was sent. A person is being asked in VS Code which version to keep.' });
      this.report();
      const take = 'Take Omni’s version', keep = 'Keep mine for now';
      const pick = await vscode.window.showWarningMessage(
        `${path.basename(rel)} changed on the branch since you pulled it. This change was not sent.`, { modal: true }, take, keep);
      if (pick === take) { await this.omni.takeRemote(rel); this.saveErrors.delete(rel); this.outcome(rel, 'replaced', { message: 'The person took Omni’s version, so your change is gone from this file. Read it again before editing.' }); this.log(`Took Omni’s version of ${rel}`); }
      else { this.saveErrors.set(rel, 'changed on the branch since you pulled it'); this.outcome(rel, 'conflict', { message: 'The file changed on the branch since this folder last read it. Nothing was sent, and the person kept the version here for now.' }); }
    }
  }

  scheduleValidate() {
    if (!vscode.workspace.getConfiguration('omniBranch').get('validateOnSave')) return;
    clearTimeout(this.validateTimer);
    this.validateTimer = setTimeout(() => { this.validateTimer = null; this.validate(false); }, 1200);
  }

  validate(announce = true) {
    return this.queue(`Validating ${this.omni.label()}`, async () => {
      this.issues = await this.omni.validate();
      this.validatedAt = new Date().toISOString();
      const errors = this.issues.filter(i => !i.warning).length;
      this.log(`Validation: ${errors} errors, ${this.issues.length - errors} warnings`);
      for (const i of this.issues) if (!i.file) this.log(`  ${i.warning ? 'warning' : 'error'} (no file): ${i.message}`);
      this.refresh();
      if (announce) vscode.window.showInformationMessage(`Omni validation: ${errors} errors, ${this.issues.length - errors} warnings. See the Problems panel.`);
    });
  }

  // ---------- commands ----------
  dirtyDocs() {
    return vscode.workspace.textDocuments.filter(d => d.isDirty && d.uri.scheme === 'file' && !this.rel(d.uri).startsWith('..'));
  }

  pull() {
    return this.queue('Pulling from Omni', async () => {
      if (this.dirtyDocs().length) { vscode.window.showWarningMessage('Save or revert your open edits before pulling from Omni.'); return; }
      let r;
      try { r = await this.omni.pull(); }
      catch (e) {
        if (e.status !== 404 || !this.omni.onBranch()) throw e;
        // the branch is gone from Omni, usually because its pull request merged
        const name = this.omni.state.branchName;
        vscode.window.showWarningMessage(`${name} no longer exists in Omni. Go back to the shared model?`, 'Go to the shared model')
          .then(go => { if (go) this.switchTo({ branchId: null, branchName: null }, true); });
        return;
      }
      this.log(`Pulled ${r.total} files: ${r.written.length} updated, ${r.removed.length} removed, ${r.skipped.length} left alone`);
      await this.schemaStates(true).catch(() => {}); // a pull can bring in, or drop, part of a schema
      this.refresh();
      const kept = r.skipped.length ? ` ${r.skipped.length} file(s) with edits that are not in Omni were left alone.` : '';
      vscode.window.showInformationMessage(`Pulled ${this.omni.label()}: ${r.written.length} file(s) updated.${kept}`);
    });
  }

  /** The branch picker: the shared model, its branches, or a new branch. */
  async switchBranch() {
    const s = this.omni.state;
    const branches = await this.omni.listBranches();
    const NEW = { label: '$(plus) Create a new branch…', create: true };
    const SHARED = { label: '$(home) Shared model', description: s.branchId ? 'saves stay on this computer' : 'current', id: null };
    const pick = await vscode.window.showQuickPick(
      [NEW, SHARED, ...branches.map(b => ({ label: b.name, description: b.id === s.branchId ? 'current' : '', id: b.id, name: b.name }))],
      { placeHolder: `${s.modelName || 'Omni model'}: switch to…` });
    if (!pick) return;
    let name = pick.name || null;
    if (pick.create) {
      name = await vscode.window.showInputBox({ prompt: 'Name for the new Omni branch', validateInput: v => /^[\w./-]+$/.test(v) ? null : 'Letters, numbers, dot, dash, slash and underscore only' });
      if (!name) return;
    } else if ((pick.id || null) === (s.branchId || null)) return;
    if (this.dirtyDocs().length) { vscode.window.showWarningMessage('Save or revert your open edits before switching.'); return; }
    const pending = this.omni.unsynced();
    let carry = false;
    if (pending.length) {
      const bring = 'Bring them along', drop = 'Discard them';
      const choice = await vscode.window.showWarningMessage(`${pending.length} file(s) have edits that are not in Omni.`,
        { modal: true, detail: pending.slice(0, 12).join('\n') + (pending.length > 12 ? '\n…' : '') }, bring, drop);
      if (!choice) return;
      carry = choice === bring;
    }
    const target = pick.create ? await this.omni.createBranch(s.modelId, name).then(b => ({ branchId: b.id, branchName: b.name })) : { branchId: pick.id || null, branchName: name };
    return this.switchTo(target, carry);
  }

  /** Switch the folder to a branch, or to the shared model (branchId null). No prompts. */
  switchTo(target, carry) {
    const where = target.branchName || 'the shared model';
    return this.queue(`Switching to ${where}`, async () => {
      const r = await this.omni.checkout(target, { carry });
      if (!r.switched) {
        this.log(`Not switched to ${where}: ${r.blocked.join(', ')} differ there`);
        vscode.window.showWarningMessage(`Not switched. ${r.blocked.length} edited file(s) are different on ${where}: ${r.blocked.map(f => path.basename(f)).join(', ')}. Discard those edits, or save them on another branch first.`);
        return r;
      }
      this.saveErrors.clear(); this.fileWarnings.clear(); this.issues = []; this.validatedAt = null; this.outcomes.clear(); this.nagged = false; this.attempted.clear();
      for (const c of r.carried) {
        if (c.status === 'rejected' || c.status === 'conflict') this.saveErrors.set(c.file, c.message || 'not saved');
        this.log(`Brought ${c.file} along: ${c.status}`);
      }
      this.log(`Now on ${this.omni.label()}`);
      await this.schemaStates(true).catch(() => {}); // another branch can store changes in other schemas
      this.refresh();
      const sent = r.carried.filter(c => c.status === 'synced').length;
      if (sent) this.scheduleValidate();
      const note = r.carried.length ? (target.branchId ? ` ${sent} of ${r.carried.length} edited file(s) saved to the branch.` : ` ${r.carried.length} edited file(s) kept on this computer.`) : '';
      vscode.window.showInformationMessage(`Now on ${this.omni.label()}.${note}`);
      return r;
    }, true);
  }

  async commit() {
    const s = this.omni.state;
    if (!this.omni.onBranch()) {
      const go = await vscode.window.showWarningMessage('This folder is on the shared model, which changes through a pull request. Switch to a branch to commit.', 'Switch or create branch');
      if (go) return this.switchBranch();
      return;
    }
    if (this.access && !this.access.git) {
      const go = await vscode.window.showWarningMessage('This model has no git connection, so there is nothing to commit to. Its branches merge in Omni.', 'Merge branch…');
      if (go) return this.merge();
      return;
    }
    const message = (this.scm.inputBox.value || '').trim();
    if (!message) { vscode.window.showWarningMessage('Type a commit message in the Source Control box first.'); return; }
    if (this.saveErrors.size) { vscode.window.showWarningMessage('Some files were not saved to Omni. Fix those before committing.'); return; }
    return this.queue('Committing the branch to git', async () => {
      this.issues = await this.omni.validate(); this.refresh();
      const errors = this.issues.filter(i => !i.warning).length;
      if (errors) {
        const go = await vscode.window.showWarningMessage(`The branch has ${errors} validation error(s). Commit anyway?`, { modal: true }, 'Commit anyway');
        if (!go) return;
      }
      const r = await this.omni.commit(message);
      this.scm.inputBox.value = '';
      this.log(`Committed ${s.branchName} to git${r.prUrl ? ': ' + r.prUrl : ''}`);
      const PR = 'Open pull request page', IDE = 'Open branch in Omni';
      vscode.window.showInformationMessage(`Pushed ${s.branchName} to git.`, ...(r.prUrl ? [PR, IDE] : [IDE])).then(open => {
        if (open === PR) vscode.env.openExternal(vscode.Uri.parse(r.prUrl));
        if (open === IDE) this.openInOmni();
      });
    });
  }

  async takeRemote(arg) {
    const uri = (arg && arg.resourceUri) || (vscode.window.activeTextEditor && vscode.window.activeTextEditor.document.uri);
    if (!uri) return;
    const rel = this.rel(uri);
    const go = await vscode.window.showWarningMessage(`Replace ${path.basename(rel)} with Omni’s copy from ${this.omni.label()}?`, { modal: true }, 'Replace');
    if (!go) return;
    return this.queue(`Fetching ${path.basename(rel)}`, async () => { await this.omni.takeRemote(rel); this.saveErrors.delete(rel); this.attempted.delete(rel); this.refresh(); });
  }

  target(arg) {
    const uri = (arg && arg.resourceUri) || (arg && arg.fsPath && arg) || (vscode.window.activeTextEditor && vscode.window.activeTextEditor.document.uri);
    return uri && uri.scheme === 'file' ? this.rel(uri) : null;
  }

  /** Delete a file from the branch, in Omni and here. */
  async deleteRemote(arg, confirm = true) {
    const rel = this.target(arg);
    if (!rel) return;
    if (!this.omni.onBranch()) { vscode.window.showWarningMessage('Switch to a branch to delete a file from the model.'); return; }
    const inherited = fs.existsSync(this.omni.basePath(rel));
    if (confirm) {
      const detail = inherited
        ? 'The shared model has this file, so the branch marks it ignored. It leaves the model on this branch now, and leaves the shared model when the branch merges.'
        : 'This branch added the file. It is removed from the branch in Omni and from this folder.';
      const go = await vscode.window.showWarningMessage(`Delete ${path.basename(rel)} from ${this.omni.label()}?`, { modal: true, detail }, 'Delete');
      if (!go) return;
    }
    return this.queue(`Deleting ${path.basename(rel)}`, async () => {
      const r = await this.omni.deleteRemote(rel);
      this.saveErrors.delete(rel); this.attempted.delete(rel); this.fileWarnings.delete(rel);
      this.log(`Deleted ${rel} from ${this.omni.state.branchName} (${r.how})`);
      this.scheduleValidate();
      this.refresh();
      return r;
    });
  }

  /** Put a file back to the shared model's version, dropping what the branch stores for it (a delete included). */
  async revertFile(arg, confirm = true) {
    const rel = this.target(arg);
    if (!rel) return;
    if (confirm) {
      const go = await vscode.window.showWarningMessage(`Put ${path.basename(rel)} back to the shared model’s version?`, { modal: true, detail: 'Everything this branch changed in the file is dropped, in Omni and here.' }, 'Revert');
      if (!go) return;
    }
    return this.queue(`Reverting ${path.basename(rel)}`, async () => {
      await this.omni.revertFile(rel);
      this.saveErrors.delete(rel); this.attempted.delete(rel); this.fileWarnings.delete(rel);
      this.log(`Reverted ${rel} to the shared model’s version`);
      this.scheduleValidate();
      this.refresh();
    });
  }

  /** Refresh the schema from the database, on the branch when on one. */
  /**
   * Choose the dbt environment this branch reads and the dbt git branch that environment compiles. Both are set on
   * the Omni branch and are apart from it: any Omni branch can read any environment and any dbt branch.
   * `pick` skips the questions: { environment: name or id, gitBranch: name or '' for Omni's default }.
   * Setting them recompiles nothing and is this branch's alone. Recompiling is its own command.
   */
  async setDbtEnvironment(pick) {
    if (!this.omni.onBranch()) { vscode.window.showInformationMessage('The shared model reads the production dbt environment. Switch to a branch to choose another.'); return; }
    if (this.dirtyDocs().length) { vscode.window.showWarningMessage('Save or revert your open edits before changing the dbt environment.'); return; }
    let envs, cur;
    try { [envs, cur] = await Promise.all([this.omni.dbtEnvironments(), this.omni.dbtEnvironment()]); }
    catch (e) { vscode.window.showErrorMessage(`Omni: ${e.message}`); return; }
    if (!envs.length) { vscode.window.showInformationMessage('This model’s connection has no dbt environments.'); return; }
    const branch = this.omni.state.branchName;
    let chosen = pick && pick.environment ? envs.find(e => e.id === pick.environment || e.name === pick.environment) : null;
    if (pick && pick.environment && !chosen) { vscode.window.showErrorMessage(`Omni: no dbt environment named ${pick.environment}.`); return; }
    if (!chosen) {
      const items = envs.map(e => ({ label: e.name || e.targetSchema || e.id, env: e,
        description: [e.targetSchema, e.isDefault ? 'production' : '', e.deferral ? 'other models from production' : '', cur && cur.id === e.id ? 'current' : ''].filter(Boolean).join(', ') }));
      const p = await vscode.window.showQuickPick(items, { placeHolder: `dbt environment for the Omni branch ${branch}`, matchOnDescription: true });
      if (!p) return;
      chosen = p.env;
    }
    let git = pick && pick.gitBranch !== undefined ? pick.gitBranch : undefined;
    if (git === undefined) {
      git = await vscode.window.showInputBox({
        prompt: `dbt git branch that ${chosen.name} compiles on the Omni branch ${branch}`,
        value: cur && cur.gitBranch ? cur.gitBranch : '',
        placeHolder: 'Empty for Omni’s default: a dbt branch named after the Omni branch, or the dbt repository’s default',
      });
      if (git === undefined) return; // cancelled
    }
    git = String(git || '').trim() || null;
    return this.queue(`Setting the dbt environment to ${chosen.name}`, async () => {
      const r = await this.omni.setDbtEnvironment(chosen.id, git);
      const e = r.environment || {};
      this.dbtEnvKey = null; // read again with the schema list
      await this.schemaStates('names').catch(() => {});
      this.refresh();
      this.scheduleValidate();
      this.log(`dbt environment for ${branch}: ${e.name}, dbt branch ${e.gitBranch}. ${r.pull.written.length} file(s) changed, ${r.pull.removed.length} removed. Nothing was recompiled`);
      // the setting is this branch's alone; what the environment holds is whatever was compiled last, for everyone
      vscode.window.showInformationMessage(`${branch} now reads the dbt environment ${e.name || chosen.name}${e.gitBranch ? `, dbt branch ${e.gitBranch}` : ''}: ${r.pull.written.length} file(s) changed. Its dbt models are as they were last compiled. Recompile to build them from this dbt branch.`, 'Recompile…')
        .then(p => { if (p) this.dbtSync().catch(err => vscode.window.showErrorMessage(`Omni: ${err.message}`)); });
      return r;
    }, true);
  }

  /**
   * Recompile the dbt environment this branch reads, from the dbt branch set on it. Asks first: an environment keeps
   * one set of compiled models, so this reaches every Omni branch that reads the same environment (observed).
   */
  async dbtSync(confirm = true) {
    if (!this.omni.onBranch()) { vscode.window.showInformationMessage('Switch to a branch to recompile its dbt environment.'); return; }
    if (this.dirtyDocs().length) { vscode.window.showWarningMessage('Save or revert your open edits before recompiling the dbt environment.'); return; }
    let cur;
    try { cur = await this.omni.dbtEnvironment(); } catch (e) { cur = null; }
    if (!cur) { vscode.window.showInformationMessage('This branch has no dbt environment to recompile.'); return; }
    const branch = this.omni.state.branchName, name = cur.name || cur.targetSchema;
    if (confirm) {
      const go = await vscode.window.showWarningMessage(`Recompile the dbt environment ${name}${cur.gitBranch ? ` from the dbt branch ${cur.gitBranch}` : ''}?`, { modal: true,
        detail: `Omni keeps one set of compiled dbt models for each environment. Recompiling ${name} changes what every Omni branch that reads it shows, not only ${branch}. Use an environment of your own when others share this one.` }, 'Recompile');
      if (!go) return;
    }
    return this.queue(`Recompiling the dbt environment ${name}`, async () => {
      const r = await this.omni.dbtSync(status => this.log(`dbt sync: ${status}`));
      this.dbtEnvKey = null;
      await this.schemaStates('names').catch(() => {});
      this.refresh();
      this.scheduleValidate();
      this.log(`dbt environment ${name} recompiled from ${cur.gitBranch}: ${r.pull.written.length} file(s) changed, ${r.pull.removed.length} removed`);
      vscode.window.showInformationMessage(`Recompiled the dbt environment ${name}${cur.gitBranch ? ` from ${cur.gitBranch}` : ''}: ${r.pull.written.length} file(s) changed, ${r.pull.removed.length} removed.`);
      return r;
    }, true);
  }

  async refreshSchema(confirm = true) {
    const a = this.access;
    if (a && a.known && !a.canRefresh) { vscode.window.showWarningMessage(`A schema refresh needs the Connection Admin role on this model. This sign-in has ${a.role || 'no model role'}.`); return; }
    if (this.dirtyDocs().length) { vscode.window.showWarningMessage('Save or revert your open edits before refreshing the schema.'); return; }
    if (confirm) {
      const on = this.omni.onBranch();
      const detail = on
        ? 'Omni reads the database again and puts tables and columns that changed on this branch. The shared model is not touched until the branch merges.'
        : 'Omni reads the database again and updates the shared model’s schema for everyone. On a model that requires a pull request for system changes, Omni refuses this: switch to a branch first.';
      const go = await vscode.window.showWarningMessage(`Refresh the schema for ${this.omni.label()}?`, { modal: true, detail }, 'Refresh schema');
      if (!go) return;
    }
    return this.queue('Refreshing the schema from the database', async () => {
      const r = await this.omni.refreshSchema(status => this.log(`Schema refresh: ${status}`));
      this.log(`Schema refresh done: ${r.pull.written.length} file(s) changed, ${r.pull.removed.length} removed`);
      await this.schemaStates('names').catch(() => {});
      this.refresh();
      this.scheduleValidate();
      vscode.window.showInformationMessage(`Schema refreshed on ${this.omni.label()}: ${r.pull.written.length} file(s) changed, ${r.pull.removed.length} removed.`);
      return r;
    }, true);
  }

  /** Merge the branch into the shared model in Omni. Only where the model does not require a pull request. */
  async merge() {
    const a = this.access || {};
    if (!this.omni.onBranch()) { vscode.window.showWarningMessage('Switch to the branch you want to merge.'); return; }
    if (a.protected) { vscode.window.showWarningMessage('This model requires a pull request. Commit the branch and merge its pull request in git.'); return; }
    if (a.known && !a.canMerge) { vscode.window.showWarningMessage('This sign-in may not merge into the shared model. Ask a modeler to merge the branch.'); return; }
    if (this.saveErrors.size) { vscode.window.showWarningMessage('Some files were not saved to Omni. Fix those before merging.'); return; }
    const name = this.omni.state.branchName;
    const go = await vscode.window.showWarningMessage(`Merge ${name} into the shared model?`,
      { modal: true, detail: 'This changes the shared model for everyone and is not easily undone. Dashboard drafts attached to the branch are published.' }, 'Merge', 'Merge and delete the branch');
    if (!go) return;
    const deleteBranch = go === 'Merge and delete the branch';
    return this.queue(`Merging ${name}`, async () => {
      this.issues = await this.omni.validate(); this.refresh();
      const errors = this.issues.filter(i => !i.warning).length;
      if (errors) {
        const on = await vscode.window.showWarningMessage(`The branch has ${errors} validation error(s). Merge anyway?`, { modal: true }, 'Merge anyway');
        if (!on) return;
      }
      await this.omni.merge({ deleteBranch });
      this.log(`Merged ${name} into the shared model${deleteBranch ? ' and deleted the branch' : ''}`);
      vscode.window.showInformationMessage(`Merged ${name} into the shared model.`);
      setTimeout(() => this.switchTo({ branchId: null, branchName: null }, false), 0);
    });
  }

  // ---------- schemas: loaded, not yet in use, and offloaded ----------
  /** Bring a schema's views into the folder. Omni's plain read holds only the schemas it has loaded. */
  async loadSchema(name) {
    if (!name) {
      let names;
      try { names = await this.schemaStates(true); } catch (e) { vscode.window.showErrorMessage(`Omni: ${e.message}`); return; }
      const says = x => (x.state === 'here' ? `in this folder, ${x.here} file(s)` : x.state === 'partly' ? `partly in this folder: ${x.here} of ${x.total} views` : 'not in this folder');
      const rank = { partly: 0, absent: 1, here: 2 };
      const pick = await vscode.window.showQuickPick([...names].sort((a, b) => rank[a.state] - rank[b.state]).map(x => ({ label: x.name, description: says(x) })), { placeHolder: 'Schema to bring into this folder' });
      if (!pick) return;
      name = pick.label;
    }
    return this.queue(`Loading schema ${name}`, () => this.loadSchemaNow(name), true);
  }

  async loadSchemaNow(name) {
    const r = await this.omni.loadSchema(name);
    this.log(`Loaded schema ${name}: ${r.files.length} file(s) in the folder, ${r.pull.written.length} written`);
    if (!r.files.length) { await this.omni.unloadSchema(name); vscode.window.showInformationMessage(`No views came back for schema ${name}. Omni has no views for it on ${this.omni.label()}.`); }
    await this.schemaStates(true).catch(() => {});
    this.refresh();
    return r;
  }

  /**
   * Where each of the connection's schemas stands for this folder (here, partly, absent), kept until something
   * changes it: a pull, a switch, a schema brought in, or the list reloaded. The list and the agent's file follow.
   */
  schemaStates(fresh) {
    if (fresh || !this.schemasP) {
      const p = this.schemasP = this.omni.schemaStates({ fresh: fresh === 'names' }).then(
        async list => {
          const st = this.omni.state, key = `${st.modelId}:${st.branchId || 'shared'}`;
          if (this.dbtEnvKey !== key) {
            const env = list.some(x => x.virtual && x.virtual.kind === 'dbt') ? await this.omni.dbtEnvironment() : null;
            if (this.schemasP === p) { this.dbtEnvKey = key; this.dbtEnv = env; if (this.envGroup) this.refresh(); }
          }
          if (this.schemasP === p) { this.schemas = list; this.writeSchemaList(); this.treeChanged(); }
          return list;
        },
        e => { if (this.schemasP === p) this.schemasP = null; throw e; });
    }
    return this.schemasP;
  }

  /** Tell the tree its contents changed. */
  treeChanged() { this.treeFiles = null; if (this.schemaTree) this.schemaTree.fire(); }

  /**
   * The Omni Model tree, arranged as Omni's own model editor arranges it:
   *   Settings          the model file and the relationships file
   *   Composite topics  when there are any
   *   Topics            by label, with topic groups as folders
   *   Virtual schemas   when there are any: the `omni_dbt` schemas a dbt connection makes, and the model's dynamic
   *                     schemas. On a branch, the dbt environment the branch reads is the first row.
   *   Schemas           views that belong to no schema first, then every schema of the connection in name order.
   *                     A schema that is not in the folder is dimmed, in its place, and opening it loads it.
   * A tree an extension owns is told when a node is opened, which the built-in file tree tells no one. The files are
   * the real files in the folder.
   */
  schemaProvider() {
    this.schemaTree = activate.modelTree || this.schemaTree || new vscode.EventEmitter();
    if (this.modelProvider) return this.modelProvider;
    const S = vscode.TreeItemCollapsibleState;
    const posix = f => f.split(path.sep).join('/');
    const api = rel => posix(rel).replace(/\.yaml$/, '');
    const top = rel => { const p = posix(rel), i = p.indexOf('/'); return i > 0 ? p.slice(0, i) : null; };
    const files = () => (this.treeFiles = this.treeFiles || this.omni.localFiles());
    const dirsOf = name => { const sd = this.omni.state.schemaDirs || {}; return new Set([name, ...Object.keys(sd).filter(d => sd[d] === name)]); };
    const held = name => (this.omni.state.pinned || []).includes(name);
    const SPECIAL = { model: 'layers', relationships: 'references' };
    const kindOf = rel => { const a = api(rel); return !top(rel) && a in SPECIAL ? 'settings' : /\.composite_topic$/.test(a) ? 'composite' : /\.topic$/.test(a) ? 'topics' : 'schemas'; };
    const auto = n => n.replace(/_+/g, ' ').replace(/\b\w/g, ch => ch.toUpperCase());
    // a topic is shown by its label, as in Omni: the file's own `label:`, or one made from its name
    const titleOf = rel => {
      const base = path.basename(api(rel)).replace(/\.(composite_topic|topic)$/, '');
      try { const m = /^label:[ \t]*(.+?)[ \t]*$/m.exec(fs.readFileSync(path.join(this.root, rel), 'utf8')); if (m) return m[1].replace(/^(['"])(.*)\1$/, '$2'); } catch (e) { /* not readable */ }
      return auto(base);
    };
    const fileItem = rel => {
      const k = kindOf(rel), name = path.basename(api(rel));
      const it = new vscode.TreeItem(k === 'topics' || k === 'composite' ? titleOf(rel) : name, S.None);
      if (k === 'topics' || k === 'composite') it.description = name;
      it.id = `f:${posix(rel)}`; it.kind = 'file'; it.rel = rel; it.section = k; it.resourceUri = this.uri(rel);
      if (k === 'settings') it.iconPath = new vscode.ThemeIcon(SPECIAL[api(rel)]);
      it.contextValue = k === 'settings' ? 'omni-settings' : 'omni-file';
      it.tooltip = posix(rel);
      it.command = { command: 'vscode.open', title: 'Open', arguments: [this.uri(rel)] };
      return it;
    };
    const SECTIONS = {
      settings: ['Settings', 'The model file, for model-wide settings, and the relationships file, for joins'],
      composite: ['Composite topics', 'Topics made from other topics'],
      topics: ['Topics', 'The topics people query, by label'],
      virtual: ['Virtual schemas', 'Schemas Omni makes: the omni_dbt schemas, built from dbt models, and the dynamic schemas the model file declares, each a copy of another schema'],
      schemas: ['Schemas', 'Views that belong to no schema, then every schema on the connection. A dimmed schema is not in this folder: open it to bring its views in from Omni, which changes nothing there'],
    };
    const sectionItem = (key, description) => {
      const it = new vscode.TreeItem(SECTIONS[key][0], S.Expanded);
      it.id = `sec:${key}`; it.kind = 'section'; it.section = key; it.contextValue = `omni-section-${key}`; it.tooltip = SECTIONS[key][1];
      if (description) it.description = description;
      return it;
    };
    const schemaItem = x => {
      const it = new vscode.TreeItem(x.name, S.Collapsed);
      it.id = `s:${x.name}`; it.kind = 'schema'; it.schema = x.name; it.state = x.state;
      it.contextValue = x.state === 'absent' ? 'schema' : x.state === 'partly' ? 'schema-partly' : held(x.name) ? 'schema-held' : 'schema-here';
      // a virtual schema says what it is made from, as Omni's editor marks the dbt ones
      const v = x.virtual, made = !v ? '' : v.kind === 'dbt' ? 'dbt' : v.from ? `from ${v.from}` : 'dynamic';
      const what = !v ? '' : v.kind === 'dbt' ? ' A virtual schema: Omni makes its views from the dbt models.'
        : ` A virtual schema: a copy of ${v.from || 'another schema'}${v.attribute ? `, read from the schema each person’s ${v.attribute} user attribute names` : ''}.`;
      it.virtual = v ? v.kind : null;
      if (x.state === 'absent') {
        it.iconPath = new vscode.ThemeIcon('cloud', vscode.ThemeColor ? new vscode.ThemeColor('disabledForeground') : undefined);
        it.description = made;
        it.tooltip = `${x.name}: not in this folder. Open it to bring its views in from Omni. That is a read, and changes nothing in Omni.${what}`;
      } else {
        it.iconPath = new vscode.ThemeIcon(v ? 'folder-library' : 'folder');
        it.description = [made, x.state === 'partly' ? `${x.here} of ${x.total} views` : ''].filter(Boolean).join(', ');
        it.tooltip = (x.state === 'partly' ? `${x.name}: Omni has not loaded this schema. The folder has ${x.here} of its ${x.total} views, the ones put in use.`
          : `${x.name}: in this folder.`) + what;
      }
      return it;
    };
    const folderItem = (section, dir) => { const it = new vscode.TreeItem(dir, S.Collapsed); it.id = `d:${section}:${dir}`; it.kind = 'folder'; it.dir = dir; it.section = section; it.iconPath = new vscode.ThemeIcon('folder'); it.contextValue = 'omni-folder'; return it; };
    const noteItem = (id, text) => { const it = new vscode.TreeItem(text, S.None); it.id = id; it.kind = 'note'; it.contextValue = 'note'; return it; };
    const moreItem = x => {
      const it = noteItem(`m:${x.name}`, `${x.total - x.here} more view(s) not in this folder`);
      it.description = 'click to bring them in'; it.schema = x.name; it.iconPath = new vscode.ThemeIcon('cloud-download');
      it.command = { command: 'omniBranch.loadSchema', title: 'Bring into this folder', arguments: [{ schema: x.name }] };
      return it;
    };
    const byLabel = items => items.sort((a, b) => String(a.label).localeCompare(String(b.label)));
    const states = async () => { try { return await this.schemaStates(false); } catch (e) { this.log(`Could not list schemas: ${e.message}`); return []; } };
    // which schema, if any, a folder on disk belongs to
    const schemaOfDir = (list, d) => list.find(x => dirsOf(x.name).has(d));
    this.treeItems = { fileItem, schemaItem, folderItem, sectionItem, top, dirsOf, kindOf };
    this.noViews = this.noViews || new Set();
    this.loadingSchemas = this.loadingSchemas || new Map();
    this.modelProvider = {
      onDidChangeTreeData: this.schemaTree.event,
      getTreeItem: x => x,
      getChildren: async node => {
        if (!this.scm) return [];
        const all = files();
        if (!node) {
          const every = await states(), list = every.filter(x => !x.virtual), n = list.filter(x => x.state !== 'absent').length;
          const has = k => all.some(f => kindOf(f) === k);
          // as in Omni's editor, a model whose schemas are all virtual has no Schemas section
          const anyVirtual = every.some(x => x.virtual);
          const plain = list.length || all.some(f => kindOf(f) === 'schemas' && !(every.find(x => x.virtual && dirsOf(x.name).has(top(f)))));
          return [has('settings') ? sectionItem('settings') : null, has('composite') ? sectionItem('composite') : null, sectionItem('topics'),
            anyVirtual ? sectionItem('virtual') : null,
            plain || !anyVirtual ? sectionItem('schemas', list.length ? `${n} of ${list.length} in this folder` : '') : null].filter(Boolean);
        }
        if (node.kind === 'section') {
          const mine = all.filter(f => kindOf(f) === node.section);
          if (node.section === 'settings') return ['model', 'relationships'].map(a => mine.find(f => api(f) === a)).filter(Boolean).map(fileItem);
          if (node.section === 'virtual') {
            // every virtual schema is listed: there are few, and each is part of the model by name
            const rows = (await states()).filter(x => x.virtual).map(schemaItem);
            const e = this.dbtEnv;
            if (e && rows.some(r => r.virtual === 'dbt')) {
              const it = noteItem('env:dbt', `dbt environment: ${e.name || e.targetSchema || 'unnamed'}`);
              it.iconPath = new vscode.ThemeIcon('server-environment');
              const stale = e.manifest && e.manifest !== 'UP_TO_DATE' ? (e.manifest === 'NOT_FOUND' ? 'not compiled yet' : 'needs a recompile') : '';
              it.description = [e.isDefault ? 'production' : e.targetSchema, e.gitBranch ? `dbt branch ${e.gitBranch}` : '', stale, !e.isDefault && e.deferral ? 'other models from production' : ''].filter(Boolean).join(', ');
              it.contextValue = 'dbt-env';
              it.command = { command: 'omniBranch.setDbtEnvironment', title: 'Choose the dbt environment and dbt branch' };
              it.tooltip = e.isDefault ? `This branch has no dbt environment of its own, so its omni_dbt schemas read production, as the shared model does (dbt git branch ${e.gitBranch || 'not set'}). Click to choose another environment or dbt branch.`
                : `This branch’s omni_dbt schemas read the dbt environment ${e.name || ''}: target schema ${[e.targetDatabase, e.targetSchema].filter(Boolean).join('.')}, dbt git branch ${e.gitBranch || 'not set'}.${e.deferral ? ' Models not built there are read from production.' : ''} A view can differ from the shared model for this reason alone: the changes list shows those apart from the branch’s own changes. Click to choose another environment or dbt branch.`;
              rows.unshift(it);
            }
            return rows;
          }
          if (node.section !== 'schemas') {
            const groups = [...new Set(mine.map(top).filter(Boolean))].sort();
            return [...byLabel(mine.filter(f => !top(f)).map(fileItem)), ...groups.map(d => folderItem(node.section, d))];
          }
          const list = (await states()).filter(x => !x.virtual), absent = list.filter(x => x.state === 'absent').length;
          const other = [...new Set(mine.map(top).filter(d => d && !schemaOfDir(this.schemas || list, d)))];
          // as in Omni's editor, the list is either every schema or only the ones with something here
          const shown = this.allSchemas ? list : list.filter(x => x.state !== 'absent');
          const folders = [...shown.map(schemaItem), ...other.map(d => folderItem('schemas', d))].sort((a, b) => String(a.label).localeCompare(String(b.label)));
          const rest = [];
          if (!this.allSchemas && absent) {
            const it = noteItem('more:schemas', `${absent} more on the connection`);
            it.description = 'click to show'; it.iconPath = new vscode.ThemeIcon('cloud');
            it.tooltip = 'Schemas that are not in this folder. Show them, then open one to bring its views in from Omni.';
            it.command = { command: 'omniBranch.showAllSchemas', title: 'Show every schema on the connection' };
            rest.push(it);
          }
          return [...mine.filter(f => !top(f)).sort().map(fileItem), ...folders, ...rest];
        }
        if (node.kind === 'folder') {
          const kids = all.filter(f => top(f) === node.dir && kindOf(f) === node.section).map(fileItem);
          return node.section === 'schemas' ? kids.sort((a, b) => a.rel.localeCompare(b.rel)) : byLabel(kids);
        }
        if (node.kind !== 'schema') return [];
        let x = (await states()).find(y => y.name === node.schema);
        if (x && x.state === 'absent') {
          // opening a schema that is not in the folder is asking for it
          if (this.noViews.has(x.name)) return [noteItem(`n:${x.name}`, 'Omni has no views for this schema')];
          if (!this.loadingSchemas.has(x.name)) this.loadingSchemas.set(x.name, Promise.resolve(this.loadSchema(x.name)).finally(() => this.loadingSchemas.delete(node.schema)));
          await this.loadingSchemas.get(x.name);
          this.treeFiles = null;
          x = (await states()).find(y => y.name === node.schema);
          if (!x || x.state === 'absent') { this.noViews.add(node.schema); return [noteItem(`n:${node.schema}`, 'Omni has no views for this schema')]; }
        }
        const dirs = dirsOf(node.schema);
        const kids = files().filter(f => dirs.has(top(f)) && kindOf(f) === 'schemas').sort().map(fileItem);
        if (x && x.state === 'partly') kids.push(moreItem(x));
        return kids;
      },
      getParent: node => {
        if (!node || node.kind === 'section') return undefined;
        if (node.kind === 'schema') return sectionItem(node.virtual ? 'virtual' : 'schemas');
        if (node.kind === 'folder') return sectionItem(node.section);
        if (node.kind === 'note') return node.schema ? schemaItem((this.schemas || []).find(x => x.name === node.schema) || { name: node.schema, state: 'here' }) : undefined;
        const d = top(node.rel), k = kindOf(node.rel);
        if (!d) return sectionItem(k);
        const x = k === 'schemas' ? schemaOfDir(this.schemas || [], d) : null;
        return x ? schemaItem(x) : folderItem(k, d);
      },
    };
    return this.modelProvider;
  }

  /** Show every schema on the connection in the tree, or only the ones in the folder. Kept per folder. */
  showSchemas(all) {
    this.allSchemas = !!all;
    if (this.context.workspaceState && this.context.workspaceState.update) this.context.workspaceState.update('omniBranch.allSchemas', this.allSchemas);
    vscode.commands.executeCommand('setContext', 'omniBranch.allSchemas', this.allSchemas);
    this.treeChanged();
  }

  /** Keep the tree on the file being edited, as the file tree does. */
  revealFile(uri) {
    const view = activate.modelView;
    if (!this.scm || !view || !view.reveal || !view.visible || !uri || uri.scheme !== 'file' || !this.treeItems) return;
    const rel = this.rel(uri);
    if (rel.startsWith('..') || !this.omni.isModelFile(rel) || !fs.existsSync(uri.fsPath)) return;
    Promise.resolve(view.reveal(this.treeItems.fileItem(rel), { select: true, focus: false })).catch(() => {});
  }

  /** A new model file, as an unsaved editor at its path: the first save creates it, and on a branch sends it. */
  async newFile(arg) {
    const dir = arg && arg.kind === 'schema' && arg.state !== 'absent' ? arg.schema : arg && arg.kind === 'folder' ? arg.dir : '';
    const name = await vscode.window.showInputBox({ prompt: `Name of the new model file${dir ? ` in ${dir}` : ''}`, placeHolder: 'orders_summary.topic or weekly_orders.view',
      validateInput: v => (/^[A-Za-z0-9_.-]+\.(view|topic|composite_topic)(\.yaml)?$/.test(v.trim()) ? null : 'End the name with .view, .topic or .composite_topic') });
    if (!name) return;
    if (!/^[A-Za-z0-9_.-]+\.(view|topic|composite_topic)(\.yaml)?$/.test(name.trim())) { vscode.window.showWarningMessage('A model file’s name ends with .view, .topic or .composite_topic.'); return; }
    const rel = path.join(dir, name.trim().replace(/\.yaml$/, '') + '.yaml');
    if (fs.existsSync(path.join(this.root, rel))) { vscode.window.showWarningMessage(`${rel} is already in the folder.`); return; }
    const doc = await vscode.workspace.openTextDocument(this.uri(rel).with({ scheme: 'untitled' }));
    await vscode.window.showTextDocument(doc);
    return rel;
  }

  /** Rename a model file. For Omni that is a delete and an add, which the file watcher sends on a branch. */
  async renameFile(arg) {
    const rel = this.target(arg);
    if (!rel || !this.omni.isModelFile(rel)) return;
    if (this.dirtyDocs().some(d => this.rel(d.uri) === rel)) { vscode.window.showWarningMessage('Save or revert your edits to this file before renaming it.'); return; }
    const was = path.basename(rel).replace(/\.yaml$/, '');
    const name = await vscode.window.showInputBox({ prompt: `New name for ${was}`, value: was, validateInput: v => (/^[A-Za-z0-9_.-]+\.(view|topic|composite_topic)(\.yaml)?$/.test(v.trim()) ? null : 'End the name with .view, .topic or .composite_topic') });
    if (!name || name.trim() === was) return;
    if (!/^[A-Za-z0-9_.-]+\.(view|topic|composite_topic)(\.yaml)?$/.test(name.trim())) { vscode.window.showWarningMessage('A model file’s name ends with .view, .topic or .composite_topic.'); return; }
    const to = path.join(path.dirname(rel), name.trim().replace(/\.yaml$/, '') + '.yaml');
    if (fs.existsSync(path.join(this.root, to))) { vscode.window.showWarningMessage(`${to} is already in the folder.`); return; }
    if (vscode.WorkspaceEdit) { const e = new vscode.WorkspaceEdit(); e.renameFile(this.uri(rel), this.uri(to)); await vscode.workspace.applyEdit(e); }
    else fs.renameSync(path.join(this.root, rel), path.join(this.root, to));
    this.log(`Renamed ${rel} to ${to}${this.omni.onBranch() ? ': a delete and an add on the branch' : ''}`);
    this.treeChanged();
    return to;
  }

  /** Stop keeping a schema that was brought in by name. What Omni's own read returns stays. */
  async unloadSchema(arg, confirm = true) {
    const name = arg && arg.schema;
    if (!name) return;
    if (this.omni.unsynced().some(f => this.treeItems && this.treeItems.dirsOf(name).has(this.treeItems.top(f)))) { vscode.window.showWarningMessage(`Some files in ${name} have edits that are not in Omni. Save them on a branch or discard them first.`); return; }
    if (confirm) {
      const go = await vscode.window.showWarningMessage(`Take ${name} out of this folder?`, { modal: true, detail: 'Its views are removed from the folder, except any the shared model or the branch stores a change to. Nothing changes in Omni.' }, 'Take it out');
      if (!go) return;
    }
    return this.queue(`Taking ${name} out of the folder`, async () => {
      const r = await this.omni.unloadSchema(name);
      this.log(`Took schema ${name} out of the folder: ${r.removed.length} file(s) removed`);
      await this.schemaStates(true).catch(() => {});
      this.refresh();
      return r;
    });
  }

  async openInOmni() {
    try { vscode.env.openExternal(vscode.Uri.parse(await this.omni.ideUrl())); }
    catch (e) { vscode.window.showErrorMessage(`Omni: ${e.message}`); }
  }

  /**
   * The mode picker. Combined is the folder itself. On a branch, Staged and Merged open as editable copies, for the
   * two jobs Combined cannot do: bringing back something marked ignored, and removing an override. The rest are read only.
   */
  async viewAs(arg, mode) {
    const rel = this.target(arg);
    if (!rel || rel.startsWith('..') || !this.omni.isModelFile(rel)) { vscode.window.showInformationMessage('Open a model file first, then pick a mode to view it in.'); return; }
    const on = this.omni.onBranch();
    const meta = this.omni.state.files[rel.split(path.sep).join('/').replace(/\.yaml$/, '')] || {};
    const resolved = !!meta.resolved;
    const own = resolved
      ? { label: 'Fully resolved', mode: 'fully-resolved', description: 'what this folder holds for the file, because extends is in play: its own content plus what it inherits. Editable' }
      : { label: 'Combined', mode: 'combined', description: `schema${on ? ', shared model and branch' : ' and shared model'} together: what this folder holds and what you edit` };
    const modes = [own];
    if (resolved && on) modes.push({ label: 'Combined', mode: 'combined', description: 'editable copy: only this model’s own content for the file, without what extends brings in. Use it when Omni refuses a fully resolved save' });
    if (resolved && !on) modes.push({ label: 'Combined', mode: 'combined', readOnly: true, description: 'only this model’s own content for the file and the schema, without what extends brings in' });
    if (on) modes.push(
      { label: 'Staged', mode: 'staged', description: 'editable: only what this branch stores. Use it to bring back something marked ignored' },
      { label: 'Merged', mode: 'merged', description: 'editable: shared model and branch, without the schema. Use it to remove an override so the definition underneath shows' });
    else modes.push({ label: 'Model', mode: 'extension', description: 'only what the shared model stores for the file' });
    if (!resolved) modes.push({ label: 'Fully resolved', mode: 'fully-resolved', description: 'Combined, with anything brought in by extends' });
    const pick = mode ? modes.find(m => m.mode === mode) : await vscode.window.showQuickPick(modes, { placeHolder: `Open ${path.basename(rel)} as…` });
    if (!pick) return;
    if (pick === own && rel !== 'relationships.yaml') return vscode.window.showTextDocument(this.uri(rel));
    if (on && LAYER_MODES[pick.mode] && !pick.readOnly && rel !== 'relationships.yaml') {
      const copy = await this.queue(`Opening ${path.basename(rel)} as ${pick.label}`, () => this.omni.openLayer(rel, pick.mode));
      if (!copy) return;
      const layerDoc = await vscode.workspace.openTextDocument(this.uri(copy));
      await vscode.window.showTextDocument(layerDoc, { viewColumn: vscode.ViewColumn.Beside, preview: false });
      return layerDoc;
    }
    const uri = vscode.Uri.from({ scheme: LAYER_SCHEME, path: '/' + rel.split(path.sep).join('/'), query: `mode=${pick.mode}&label=${encodeURIComponent(pick.label)}&at=${Date.now()}` });
    const doc = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.Beside, preview: true, preserveFocus: false });
    return doc;
  }
}

async function initFolder(context) {
  const folder = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
  if (!folder) { vscode.window.showErrorMessage('Open an empty folder first, then run this again.'); return; }
  const root = folder.uri.fsPath;
  if (fs.existsSync(path.join(root, '.git'))) {
    const go = await vscode.window.showWarningMessage('This folder is a git repository. Omni writes these files, so keep them out of a git clone.', { modal: true }, 'Use it anyway');
    if (!go) return;
  }
  const c = new Controller(context, root);
  if (!c.omni.hasState() && c.omni.localFiles().length) {
    const go = await vscode.window.showWarningMessage('This folder already has .yaml files. Files with the same names as the model’s will be replaced.', { modal: true }, 'Use it anyway');
    if (!go) return;
  }
  let models;
  try { models = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Listing Omni models' }, () => c.omni.listModels()); }
  catch (e) { vscode.window.showErrorMessage(`Omni: ${e.message}`); return; }
  const PASTE = { label: '$(link) Paste a model ID…', paste: true };
  const pick = await vscode.window.showQuickPick([PASTE, ...models.map(m => ({ label: m.name, description: m.id, id: m.id }))],
    { placeHolder: 'Omni shared model for this folder', matchOnDescription: true });
  if (!pick) return;
  let modelId = pick.id, modelName = pick.paste ? null : pick.label;
  if (pick.paste) {
    modelId = await vscode.window.showInputBox({ prompt: 'Omni model ID (the UUID in the model’s URL)', validateInput: v => /^[0-9a-f-]{36}$/i.test(v.trim()) ? null : 'Paste the model UUID' });
    if (!modelId) return;
    modelId = modelId.trim();
  }
  ctl = c;
  await c.queue('Fetching the model from Omni', async () => {
    const r = await c.omni.init({ modelId, modelName });
    c.log(`Connected to ${c.omni.label()}: ${r.total} files`);
    c.attach();
    vscode.window.showInformationMessage(`Connected to ${c.omni.label()}. Pick a branch from the status bar to start editing.`, 'Switch or create branch')
      .then(p => { if (p) c.switchBranch().catch(e => vscode.window.showErrorMessage(`Omni: ${e.message}`)); });
  });
}

function activate(context) {
  const reg = (id, fn) => context.subscriptions.push(vscode.commands.registerCommand(id, fn));
  const need = fn => (...a) => (ctl && ctl.scm ? fn(...a) : vscode.window.showInformationMessage('Run "Omni: Connect this folder to a model" first.'));

  context.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider(BASE_SCHEME, {
    provideTextDocumentContent: uri => {
      if (!ctl) return '';
      const f = path.join(ctl.root, BASE_DIR, path.relative(ctl.root, uri.fsPath));
      return fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '';
    },
  }));

  reg('omniBranch.init', () => initFolder(context));
  reg('omniBranch.pull', need(() => ctl.pull()));
  reg('omniBranch.switchBranch', need(() => ctl.switchBranch().catch(e => vscode.window.showErrorMessage(`Omni: ${e.message}`))));
  reg('omniBranch.validate', need(() => ctl.validate(true)));
  reg('omniBranch.commit', need(() => ctl.commit()));
  reg('omniBranch.takeRemote', need(a => ctl.takeRemote(a)));
  reg('omniBranch.deleteRemote', need(a => ctl.deleteRemote(a)));
  reg('omniBranch.revertFile', need(a => ctl.revertFile(a)));
  reg('omniBranch.refreshSchema', need(() => ctl.refreshSchema()));
  reg('omniBranch.setDbtEnvironment', need(() => ctl.setDbtEnvironment()));
  reg('omniBranch.dbtSync', need(() => ctl.dbtSync()));
  reg('omniBranch.merge', need(() => ctl.merge()));
  reg('omniBranch.openInOmni', need(() => ctl.openInOmni()));
  reg('omniBranch.loadSchema', need(a => ctl.loadSchema(a && a.schema)));
  reg('omniBranch.refreshSchemas', need(() => ctl.schemaStates('names').catch(e => vscode.window.showErrorMessage(`Omni: ${e.message}`))));
  // the Omni Model tree, under the files in the Explorer. Its change event lives here, so a folder connected after
  // start-up still refreshes it.
  activate.modelTree = new vscode.EventEmitter();
  const modelProvider = {
    onDidChangeTreeData: activate.modelTree.event,
    getTreeItem: x => x,
    getChildren: node => (ctl ? ctl.schemaProvider().getChildren(node) : []),
    getParent: node => (ctl ? ctl.schemaProvider().getParent(node) : undefined),
  };
  activate.modelView = vscode.window.createTreeView
    ? vscode.window.createTreeView('omniBranch.model', { treeDataProvider: modelProvider, showCollapseAll: true })
    : vscode.window.registerTreeDataProvider('omniBranch.model', modelProvider);
  context.subscriptions.push(activate.modelView);
  reg('omniBranch.newFile', need(a => ctl.newFile(a)));
  reg('omniBranch.renameFile', need(a => ctl.renameFile(a)));
  reg('omniBranch.unloadSchema', need(a => ctl.unloadSchema(a)));
  reg('omniBranch.showAllSchemas', need(() => ctl.showSchemas(true)));
  reg('omniBranch.showFolderSchemas', need(() => ctl.showSchemas(false)));
  reg('omniBranch.viewAs', need(a => ctl.viewAs(a)));
  reg('omniBranch.toggleLayers', need(() => ctl.toggleLayers()));
  if (vscode.languages.registerHoverProvider) {
    context.subscriptions.push(vscode.languages.registerHoverProvider({ scheme: 'file', language: 'yaml' }, { provideHover: (doc, pos) => (ctl ? ctl.hover(doc, pos) : null) }));
  }
  if (vscode.window.registerFileDecorationProvider && vscode.EventEmitter) {
    const fire = new vscode.EventEmitter();
    context.subscriptions.push(vscode.window.registerFileDecorationProvider({ onDidChangeFileDecorations: fire.event, provideFileDecoration: uri => (ctl ? ctl.fileBadge(uri) : undefined) }));
    activate.fileBadges = fire;
  }
  if (vscode.workspace.onDidChangeTextDocument) context.subscriptions.push(vscode.workspace.onDidChangeTextDocument(e => { if (ctl && ctl.layersOn() && e.document.uri.scheme === 'file') ctl.paintSoon(); }));
  if (vscode.window.onDidChangeVisibleTextEditors) context.subscriptions.push(vscode.window.onDidChangeVisibleTextEditors(() => ctl && ctl.paintAll()));

  context.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider(LAYER_SCHEME, {
    provideTextDocumentContent: async uri => {
      if (!ctl) return '';
      const q = new URLSearchParams(uri.query);
      const rel = uri.path.replace(/^\//, '').split('/').join(path.sep);
      try {
        const text = await ctl.omni.readAs(rel, q.get('mode'));
        const head = `# ${q.get('label')} mode, read only: ${ctl.omni.label()}\n`;
        return text === null ? `${head}# Nothing is stored for this file in this mode.\n` : head + text;
      } catch (e) { return `# Omni could not show this file in ${q.get('label')} mode: ${e.message}\n`; }
    },
  }));
  reg('omniBranch.showLog', () => ctl && ctl.out.show());

  context.subscriptions.push(vscode.workspace.onDidSaveTextDocument(doc => ctl && ctl.onSave(doc)));
  if (vscode.window.onDidChangeActiveTextEditor) context.subscriptions.push(vscode.window.onDidChangeActiveTextEditor(ed => { if (ctl) { ctl.refreshStatus(); ctl.paintAll(); if (ed && ed.document) ctl.revealFile(ed.document.uri); } }));

  const folder = vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders[0];
  if (folder && fs.existsSync(path.join(folder.uri.fsPath, STATE_FILE))) {
    try {
      ctl = new Controller(context, folder.uri.fsPath);
      ctl.attach();
      ctl.log(`Connected to ${ctl.omni.label()}`);
      if (vscode.workspace.getConfiguration('omniBranch').get('pullOnOpen')) ctl.pull();
    } catch (e) { vscode.window.showErrorMessage(`Omni: could not read ${STATE_FILE}: ${e.message}`); }
  }
  return { controller: () => ctl, modelView: () => activate.modelView };
}

function deactivate() { ctl = null; }

module.exports = { activate, deactivate };
