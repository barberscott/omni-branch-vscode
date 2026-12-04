'use strict';
// What a coding agent working in the folder needs: the instruction files the extension writes on connect,
// and the name of the results file it keeps current. No Omni or VS Code calls.

const RESULTS_FILE = 'results.json'; // under .omni/
const SCHEMAS_FILE = 'schemas.json'; // under .omni/: every schema the connection has
const LOAD_DIR = 'load-schema';       // under .omni/: a file named for a schema here asks for it
const MARK = '<!-- omni-branch: written by the Omni Branch extension, which rewrites it when the extension updates. Delete this line to keep your own version. -->';

const TEXT = `# Working on this Omni model

This folder is an Omni model. The Omni Branch extension in VS Code keeps it in step with Omni. Each \`.yaml\` file is one model file: a view, a topic, \`relationships\` or \`model\`.

## How to change the model

- Edit, create or delete the \`.yaml\` files in this folder. While the folder is on a branch, the extension sends each change to that branch in Omni within a few seconds and runs Omni's validator.
- Do not write to Omni yourself. No \`omni models yaml-create\`, \`yaml-delete\`, \`create-branch\`, \`delete-branch\`, \`commit\`, \`merge-branch\`, \`refresh\`, \`branch-dbt\` or \`dbt-sync\`, and no other command or API call that changes Omni. A write that goes around this folder leaves these files out of date, and the next save conflicts.
- Never commit or merge. A person does that.
- Reading through the Omni CLI is fine: \`omni models validate\`, \`omni query run\`, \`omni models yaml-get\`. The model ID and branch ID are in \`.omni/results.json\`.
- Do not create, edit or delete anything under \`.omni/\`. The one exception is asking for a schema, below.

## After every change, read what Omni said

Read \`.omni/results.json\` a few seconds after you write. If \`busy\` is true, wait and read it again.

- \`branch\`: the branch your changes go to. If it is null the folder is on the shared model and nothing you write reaches Omni: stop and tell the person to switch to a branch.
- \`files["<path>"].result\` for each file you changed:
  - \`saved\`: it is on the branch. If \`reformatted\` is true or \`storedAs\` is set, read the folder again before your next edit.
  - \`refused\`: Omni did not take it and \`message\` says why. Fix the file and write it again.
  - \`conflict\`: the file changed in Omni since this folder last read it. Stop and tell the person; they choose in VS Code.
  - \`kept local\`: the folder is on the shared model. Tell the person.
  - \`replaced\`: after a conflict the person took Omni's version, so your change is gone. Read the file again.
  - \`deleted\` or \`delete failed\`: the outcome of deleting a file.
  - No entry, and the file is not in \`notInOmni\`: the file matches what Omni has, so there was nothing to send.
- \`validation.issues\`: what Omni's validator reports for the whole branch. An error in a file you changed is yours to fix. Errors that were there before you started are not.
- \`notInOmni\`: files whose content here is not what Omni has. After a save that worked, your file is not in this list.

A change is done when its file reads \`saved\`, \`busy\` is false, and validation shows no new error from it.

## What differs from the Omni skills

Use the Omni skills for how to model: fields, measures, keys, topics, joins, and how to test with a query. Ignore their steps for creating a branch and writing YAML through the CLI. In this folder:

- A file here is the whole file as Omni's Combined mode shows it: the schema, the shared model and the branch together. Change only what you mean to and leave the rest as it is. The extension chooses the write mode.
- A file that uses \`extends\` also holds what it inherits. Edit it the same way.
- Never leave a file empty. To remove a model file, delete it. To rename one, delete it and create the new one.
- A new view with \`sql:\` is stored by Omni as \`<name>.query.view\`, and the file here is renamed to match.

## A view in a schema that is not in the folder

The folder holds only some of the connection's schemas. \`.omni/schemas.json\` lists every schema under \`inFolder\`, \`partlyInFolder\` or \`notInFolder\`. A schema that is partly in the folder has only the views the shared model or the branch stores changes for; the rest of its views exist in Omni and are not here.

- To bring one in, or the rest of one that is partly here, create an empty file named for the schema in \`.omni/load-schema/\`, for example \`.omni/load-schema/SALES\`. Use the name as \`.omni/schemas.json\` gives it.
- The extension reads the schema's views from Omni into the folder and removes your file. This changes nothing in Omni. While your file is still there the answer is not in yet: wait and look again. Then read \`schemaRequests["<name>"].result\` in \`.omni/results.json\`:
  - \`loaded\` or \`already in folder\`: \`folders\` says where its files are.
  - \`no views\`: Omni has no views for this schema. Tell the person.
  - \`unknown schema\`: the name is not in \`.omni/schemas.json\`.
  - \`failed\`: \`message\` says why. Tell the person.
- Do not create a view file for a database table yourself. Load its schema.
- \`virtual\` in \`.omni/schemas.json\`, when it is there, names the schemas Omni makes: the \`omni_dbt\` ones from dbt models, and the ones the model file declares under \`dynamic_schemas\`, each a copy of another schema. Their views are files like any other and are edited the same way. A view in a dynamic schema and the view it copies are two files: a change saved to one does not appear in the other.
- If \`.omni/schemas.json\` is missing, ask the person to run "Omni: Reload the list of schemas" in VS Code.
`;

const FILES = { 'AGENTS.md': `${MARK}\n${TEXT}`, 'CLAUDE.md': `${MARK}\n@AGENTS.md\n` };

module.exports = { RESULTS_FILE, SCHEMAS_FILE, LOAD_DIR, MARK, FILES };
