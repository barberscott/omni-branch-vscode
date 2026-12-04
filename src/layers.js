// Where each line of a model file comes from: the schema, the shared model, the branch, or `extends`.
// No single read says so. Comparing reads does: Staged holds only what the branch stores, the Model read only
// what the shared model stores, Combined adds the schema, and Fully resolved adds what `extends` brings in.
// This file has no Omni or VS Code calls: it reads YAML structure and compares.
'use strict';

const SEP = '\u0001'; // joins the keys of a path; keys themselves can contain dots

/**
 * Give each line of a YAML file the path of the property it belongs to.
 * Returns { lines: [{ path, leaf } | null], leaves: Set, all: Set }.
 * Reads structure by indentation, which is how Omni writes these files. A block scalar, a multi-line value and
 * a list all belong to the key that opens them.
 */
function indexPaths(text) {
  const src = String(text || '').split('\n');
  const lines = new Array(src.length).fill(null), leaves = new Set(), all = new Set();
  const stack = []; // open containers: { indent, key }
  let run = null;   // the value being continued: { indent, entry, list }
  for (let i = 0; i < src.length; i++) {
    const raw = src[i];
    if (!raw.trim()) continue;
    const indent = raw.length - raw.trimStart().length, body = raw.slice(indent);
    if (run && (indent > run.indent || (run.list && indent === run.indent && body.startsWith('-')))) { lines[i] = run.entry; continue; }
    run = null;
    if (body.startsWith('#')) continue;
    const m = body.match(/^("(?:[^"\\]|\\.)*"|'[^']*'|[^\s:#-][^:]*?|-(?=[^\s]))\s*:(?:\s+(.*))?$/);
    if (!m) continue; // not a key line (a stray list item at the top, a document marker)
    while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
    const key = m[1].replace(/^["']|["']$/g, ''), value = (m[2] || '').replace(/\s+#.*$/, '').trim();
    const path = [...stack.map(s => s.key), key].join(SEP);
    all.add(path);
    if (!value) {
      // a container, or a list written on the following lines
      let j = i + 1; while (j < src.length && (!src[j].trim() || src[j].trim().startsWith('#'))) j++;
      const next = j < src.length ? src[j] : '';
      const nIndent = next.length - next.trimStart().length;
      if (next.trimStart().startsWith('-') && nIndent >= indent) {
        const entry = { path, leaf: true }; lines[i] = entry; leaves.add(path); run = { indent, entry, list: true };
      } else if (nIndent > indent) {
        lines[i] = { path, leaf: false }; stack.push({ indent, key });
      } else { lines[i] = { path, leaf: true }; leaves.add(path); } // an empty value
    } else {
      const entry = { path, leaf: true }; lines[i] = entry; leaves.add(path); run = { indent, entry, list: false };
    }
  }
  return { lines, leaves, all };
}

/** The properties a layer's own copy of a file stores, with what it hides. */
function layerPaths(text) {
  const idx = indexPaths(text), hidden = [];
  for (const p of idx.leaves) if (p.endsWith(SEP + 'ignored') || p === 'ignored') hidden.push(p.split(SEP).slice(0, -1).join(SEP));
  // A layer that sets a primary key on a dimension it inherits stores it as a view-level property naming the field.
  const pk = String(text || '').match(/^custom_compound_primary_key_sql:\s*(.*)$/m);
  if (pk) for (const f of pk[1].matchAll(/\$\{(?:[\w]+\.)?(\w+)\}/g)) idx.leaves.add(['dimensions', f[1], 'primary_key'].join(SEP));
  return { leaves: idx.leaves, all: idx.all, hidden };
}

/** The items of a file that is one top-level list (the relationships file), each with its lines. */
function listItems(text) {
  const src = String(text || '').split('\n'), items = [];
  let cur = null;
  src.forEach((raw, i) => {
    if (/^- /.test(raw) || raw === '-') { cur = { start: i, end: i, text: [] }; items.push(cur); }
    if (cur && raw.trim() && !raw.trim().startsWith('#')) { cur.text.push(raw.replace(/^- /, '  ').trim()); cur.end = i; }
  });
  for (const it of items) it.id = it.text.join('\n');
  return items;
}

const ORDER = { schema: 0, extends: 1, shared: 2, branch: 3, local: 4 };

/**
 * The layer behind each line of `text`.
 *   staged, model: the branch's and the shared model's own copies of the file ('' when they store nothing)
 *   own:           for a file held fully resolved, its Combined content (null when only an extended model defines it);
 *                  undefined for a file held in Combined
 *   base:          the shared model's version of the file as the folder holds it ('' when the shared model has none)
 *   inStep:        the file is exactly what Omni has
 * Returns { lines: [layer | null], hidden: { branch: [paths], shared: [paths] } }.
 * A property's line carries the layer that stores it. A container line (a field, `dimensions:`) carries the
 * earliest layer that contributes anything under it, so a schema field with a label from the shared model reads schema.
 */
function provenance({ text, staged = '', model = '', own, base = '', inStep = true }) {
  const src = String(text || '').split('\n');
  if (/^- /m.test(text) && !/^[^\s#-][^:]*:/m.test(text)) { // one top-level list
    const inStaged = new Set(listItems(staged).map(x => x.id)), inModel = new Set(listItems(model).map(x => x.id));
    const out = new Array(src.length).fill(null);
    for (const it of listItems(text)) { const layer = inStaged.has(it.id) ? 'branch' : inModel.has(it.id) ? 'shared' : inStep ? 'schema' : 'local'; for (let i = it.start; i <= it.end; i++) if (src[i].trim()) out[i] = layer; }
    return { lines: out, hidden: { branch: [], shared: [] } };
  }
  const idx = indexPaths(text), st = layerPaths(staged), md = layerPaths(model);
  const ownIdx = own === undefined ? null : indexPaths(own || ''), baseIdx = indexPaths(base);
  const leafLayer = p => {
    if (st.leaves.has(p)) return 'branch';
    if (md.leaves.has(p)) return 'shared';
    if (!inStep && !baseIdx.leaves.has(p)) return 'local';
    if (ownIdx && !ownIdx.leaves.has(p)) return 'extends';
    return 'schema';
  };
  const byPath = new Map();
  for (const e of idx.lines) if (e && e.leaf && !byPath.has(e.path)) byPath.set(e.path, leafLayer(e.path));
  const containerLayer = p => {
    let best = null;
    for (const [q, layer] of byPath) if (q.startsWith(p + SEP) && (best === null || ORDER[layer] < ORDER[best])) best = layer;
    return best;
  };
  const cache = new Map();
  const lines = idx.lines.map(e => {
    if (!e) return null;
    if (e.leaf) return byPath.get(e.path);
    if (!cache.has(e.path)) cache.set(e.path, containerLayer(e.path));
    return cache.get(e.path);
  });
  return { lines, hidden: { branch: st.hidden, shared: md.hidden }, paths: idx.lines.map(e => (e ? e.path : null)) };
}

const show = p => String(p || '').split(SEP).join(' › ');
module.exports = { indexPaths, layerPaths, listItems, provenance, show, SEP };
