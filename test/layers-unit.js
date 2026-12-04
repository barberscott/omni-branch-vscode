// The line-to-property reader and the layer lookup, on fixed text. No Omni calls.
'use strict';
const { indexPaths, provenance, SEP } = require('../src/layers');
let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { (ok ? pass++ : fail++); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`); };
const P = (...k) => k.join(SEP);

const view = `# Reference this view as ecomm__orders
schema: ECOMM
table_name: ORDERS
extends: [ base_orders ]
sql: |
  SELECT *
  FROM x

dimensions:
  id:
    sql: '"ID"'
    primary_key: true

  status:
    sql: '"STATUS"'
    label: Order Status
    description: Added on the branch
    all_values: [ a, b ]

  "odd key: here":
    sql: x

  created_at:
    sql: '"CREATED_AT"'
    timeframes:
      - date
      - month

measures:
  count:
    aggregate_type: count

  revenue:
    sql: \${sale_price}
    aggregate_type: sum
    filters:
      users.state: { is: CA }
`;
const idx = indexPaths(view), L = view.split('\n');
const at = s => L.findIndex(l => l.includes(s));
const pathAt = s => (idx.lines[at(s)] || {}).path;
check('top-level keys', pathAt('schema: ECOMM') === 'schema' && pathAt('extends:') === 'extends');
check('a block scalar’s lines belong to its key', pathAt('SELECT *') === 'sql' && pathAt('FROM x') === 'sql');
check('nested property paths', pathAt('label: Order Status') === P('dimensions', 'status', 'label') && pathAt("primary_key") === P('dimensions', 'id', 'primary_key'));
check('a field line is a container, a property line is a leaf', idx.lines[at('  status:')].leaf === false && idx.lines[at('label: Order Status')].leaf === true);
check('a quoted key with a colon', pathAt('odd key') === P('dimensions', 'odd key: here'));
check('a block list belongs to its key', pathAt('- month') === P('dimensions', 'created_at', 'timeframes') && idx.lines[at('timeframes:')].leaf === true);
check('a key with a dot stays one key', pathAt('users.state') === P('measures', 'revenue', 'filters', 'users.state'));
check('comments and blank lines carry nothing', idx.lines[0] === null && idx.lines[at('SELECT') + 2] === null);

const staged = '# Reference this view as ecomm__orders\ndimensions:\n  status:\n    description: Added on the branch\n\nmeasures:\n  old_measure:\n    ignored: true\n';
const model = '# Reference this view as ecomm__orders\ncustom_compound_primary_key_sql: [ "${ecomm__orders.id}" ]\ndimensions:\n  status:\n    label: Order Status\n\nmeasures:\n  revenue:\n    sql: ${sale_price}\n    aggregate_type: sum\n    filters:\n      users.state: { is: CA }\n';
const own = view.replace(/\n  count:\n    aggregate_type: count\n/, '\n').replace("    all_values: [ a, b ]\n", '');
const pr = provenance({ text: view, staged, model, own, base: view.replace('    description: Added on the branch\n', '') });
const layerAt = s => pr.lines[at(s)];
check('a property the branch stores reads branch', layerAt('description: Added on the branch') === 'branch');
check('a property the shared model stores reads shared', layerAt('label: Order Status') === 'shared' && layerAt('aggregate_type: sum') === 'shared');
check('a property neither stores reads schema', layerAt("sql: '\"STATUS\"'") === 'schema' && layerAt('table_name') === 'schema');
check('a property absent from the file’s own content reads extends', layerAt('all_values') === 'extends' && layerAt('aggregate_type: count') === 'extends');
check('a field line carries the earliest layer under it', layerAt('  status:') === 'schema' && layerAt('  revenue:') === 'shared' && layerAt('  count:') === 'extends' && layerAt('measures:') === 'extends');
check('a primary key the shared model sets on an inherited field reads shared', layerAt('primary_key: true') === 'shared');
check('what a layer hides is listed', JSON.stringify(pr.hidden.branch) === JSON.stringify([P('measures', 'old_measure')]));
const edited = view.replace('    label: Order Status\n', '    label: Order Status\n    group_label: Typed and not saved\n');
const pr2 = provenance({ text: edited, staged, model, own, base: view, inStep: false });
check('a property typed and not yet saved reads local', pr2.lines[edited.split('\n').findIndex(l => l.includes('group_label'))] === 'local');

const rel = '- join_from_view: a\n  join_to_view: b\n  on_sql: ${a.id} = ${b.id}\n\n- join_from_view: a\n  join_to_view: c\n  on_sql: ${a.id} = ${c.id}\n';
const prr = provenance({ text: rel, staged: '- join_from_view: a\n  join_to_view: c\n  on_sql: ${a.id} = ${c.id}\n', model: '- join_from_view: a\n  join_to_view: b\n  on_sql: ${a.id} = ${b.id}\n' });
check('relationships: each entry reads as the layer that stores it', prr.lines[0] === 'shared' && prr.lines[2] === 'shared' && prr.lines[3] === null && prr.lines[4] === 'branch' && prr.lines[6] === 'branch', JSON.stringify(prr.lines));
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
