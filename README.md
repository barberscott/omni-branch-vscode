# Omni Branch (prototype)

Work on an Omni model from VS Code's Source Control panel. A folder is connected to one shared model, and you
switch onto its branches from the status bar. Everything goes through the Omni CLI, and reads and writes follow
the rules in `omni-agent-skills`. This is a prototype for trying the idea. It is not an Omni product.

For a quick look, see [a tour in pictures](docs/tour.md).

## What it does

| In VS Code | What happens |
|---|---|
| **Omni: Connect this folder to a model** | Lists your shared models (or takes a model ID) and writes the model's files into the folder. You start on the shared model |
| Model and branch name in the status bar, or the branch button at the top of the Source Control panel | Switch to another branch, back to the shared model, or create a branch. The files in the folder change to match |
| Switching with edits that are not in Omni | You choose to bring them along or discard them. Brought along onto a branch, they are saved to it. The switch is refused if the target's copy of an edited file is different |
| Save a file on a branch | Sends the whole file to the Omni branch. Omni's formatted version comes back into the editor |
| Save a file on the shared model | Stays on this computer, with a note on the file. Switch to a branch to send it to Omni |
| A file changed on disk by another program, such as a coding agent | Sent the same way as a save from the editor, with the same checks |
| A new file, saved or written to disk on a branch | Created on the branch. If Omni stores it under another name (a view with `sql:` becomes `<name>.query.view`), the folder follows |
| A file deleted on disk or in the editor, on a branch | Deleted on the branch. A file the branch added is removed. A file the shared model has is marked ignored on the branch, as Omni's own editor does, and leaves the shared model when the branch merges. More than five at once asks first |
| A rename | A delete and an add |
| Right-click a changed or deleted file, **Revert to the shared model's version** | Drops everything the branch stores for that file, a delete included |
| A save Omni refuses (a misspelled key, an empty file) | An error on the file in the Problems panel. Nothing reaches the branch |
| After each save on a branch | Omni's model validator runs, and its errors show in the Problems panel on the line of the field |
| Source Control panel | **Branch changes**: files the branch stores a change to. Click one for a diff. Below it, when there are any, the files that differ from the shared model with nothing stored for them on the branch, under the name of the dbt environment when that is the reason. Those are not changes: there is nothing in them to revert, commit or merge |
| Sync button, or **Omni: Pull from Omni** | Fetches again. Files with edits that are not in Omni are left alone |
| A save to a file someone else changed on the branch | Refused as a conflict. You choose whether to take Omni's version |
| Commit message box, then Commit | Runs `omni models commit`, which pushes the branch to git, and offers the pull request page and the branch in Omni |
| **Omni: Merge branch into the shared model** | Shown only where the model does not require a pull request and the sign-in may merge. Asks first, with a choice to delete the branch after |
| Database button, **Omni: Refresh schema from the database** | Shown only to a Connection Admin. Runs on the branch when on one, waits for the job, then pulls |
| Click the **dbt environment** row under Virtual schemas, or **Omni: Choose this branch's dbt environment and dbt branch** | On a branch of a model with dbt: pick one of the connection's dbt environments, then the dbt git branch it compiles (empty for Omni's default). The two are set on the Omni branch and are apart from it, so any Omni branch can read any environment and any dbt branch. Nothing is recompiled: the folder is pulled and shows that environment's models as they were last compiled |
| The sync button on the **dbt environment** row, or **Omni: Recompile this branch's dbt environment** | Recompiles the environment from the dbt branch set on this Omni branch, then pulls. It asks first, because the recompile reaches every Omni branch that reads the same environment |
| `Combined` in the status bar, or **Omni: Open this file in another mode** | On a branch, opens an editable Staged or Merged copy beside the Combined file. Saving the copy writes that layer and updates the folder. Model and Fully resolved open read only |
| A file `extends` brings content into: a view or topic with `extends:`, or any file in a model that extends another (a spoke on a hub) | Held fully resolved, automatically: its own content plus what it inherits, including files only the extended model defines. The status bar says `Fully resolved` for such a file. A save stores only what differs from the inherited definition |
| A fully resolved save Omni refuses (a file with `extends` on a field or an inline view) | Reported on the file, with nothing stored, and an offer to open an editable Combined copy that takes only the change |
| `Layers off` in the status bar, or **Omni: Show or hide where each line comes from** | Optional, off by default. On, a coloured bar in the gutter beside each line shows its layer: grey schema, blue shared model, green this branch, purple inherited through `extends`, amber typed and not in Omni yet. Hovering a line names the layer, the branch or the parent, and what a layer hides there. Files get a letter in the lists: `B` branch, `M` shared model, `E` from an extended model |
| **Omni** in the Activity Bar: the **Model** tree | The model arranged as Omni's own model editor arranges it. **Settings**: the model file and the relationships file. **Composite topics**, when there are any. **Topics**, by label, with the file name beside each. **Virtual schemas**, when there are any: the `omni_dbt` schemas a dbt connection makes, marked `dbt`, and the dynamic schemas the model file declares, each saying which schema it copies. On a branch its first row names the dbt environment the branch reads. **Schemas**: views that belong to no schema first, then the schemas in name order. To start it lists only the schemas in the folder, with a last row saying how many more the connection has; that row, or the button on **Schemas**, switches to every schema, as the mode switch in Omni's editor does. The files are the real files in the folder. A schema that is not in the folder has a cloud for its icon, sits in its place in the order, and opening it loads its views from Omni, with a notification while it loads. That is a read: it changes nothing in Omni. A schema Omni has not loaded, with only the views put in use here, says how many of how many, and has a row that brings in the rest. The tree follows the file being edited. Right-click a file to rename it, delete it from the branch, revert it, or open it in another mode; the title bar has the branch switcher, **New model file** and pull. The built-in file tree cannot do the loading: VS Code tells no extension when a folder there is opened, and an extension's own tree is told. Omni reports only schema names, so which schemas are here, partly here or not here comes from counting each one's views in the folder against a read of the schema by name |
| A coding agent working in the folder | On connect the extension writes `AGENTS.md` and a `CLAUDE.md` that points to it: edit the files, do not write to Omni through the CLI, never commit or merge. A file you have made your own is left alone (`omniBranch.agentFiles` turns this off). It also keeps `.omni/results.json` current: the branch, whether work is still running, what Omni said about each changed file (saved, refused with the reason, conflict, kept local, deleted), and the validator's errors with file and line. An agent reads it after writing, since it cannot see the Problems panel |
| A coding agent that needs a schema that is not in the folder | `.omni/schemas.json` lists every schema the connection has as in the folder, partly in it, or not in it, and names the virtual ones with what each is made from. The agent creates an empty file named for the schema in `.omni/load-schema/`; the extension loads the schema's views, removes the file, and puts the outcome under `schemaRequests` in `.omni/results.json` (loaded, already in folder, no views, unknown schema, failed). A notification tells the person an agent asked. Nothing changes in Omni |

## How it reads and writes

- **The folder holds Combined mode**, which is how Omni's own editor saves: the whole file is read, and the whole file is written back. It covers changes, additions and removals.
- **Fully resolved is applied where `extends` is in play.** When any file in the model has a top-level `extends:`, the model is also read fully resolved. A file whose fully resolved content differs from its Combined content is held fully resolved and saved with the `fullyResolved` flag, so Omni stores only the change and a spoke does not store copies of what its hub provides. The model file stays in Combined, and so does a file with `extends` on a field or an inline view. After each save in such a model the folder is refreshed, because a change to one file changes the fully resolved content of every file that inherits from it.
- **Two jobs need another mode, so Staged and Merged are editable on a branch:**

  | Job | Mode | What the save does |
  |---|---|---|
  | Bring back a field or file that the branch marks ignored. Combined does not show ignored entries | Staged | Writes the branch's own copy of the file (extension mode) |
  | Remove an override so the schema's, dbt's or a parent model's definition shows through. Removing the field in Combined would hide it altogether | Merged | Writes the shared model and branch together (merged mode); the branch stores `ignored: shallow` |

  A Merged save is refused while the file has entries marked ignored, because it would bring them back. After one, the extension warns if the branch ends up storing schema properties.
- **`relationships`** is held as the model's own entries and saved in merged mode on a branch, so relationships Omni generates are not copied into the model.
- **A view the shared model writes with `sql:`** is saved in extension mode on a branch, and the extension warns if the branch ends up storing its own copy of the SQL.
- **A view the branch stores in a schema Omni has not loaded** comes back in the branch's read and not in the shared model's. Its shared copy is read by schema name, so it shows as a change that can be diffed and reverted.
- **Virtual schemas read and save like any other schema.** Which ones are virtual follows Omni's own rule: a name that starts with `omni_dbt`, or a name under `dynamic_schemas` in the model file. A view in a dynamic schema and the view it copies are two files, and a change saved to one does not appear in the other.
- **A branch can differ from the shared model without storing a change.** A branch that reads a dbt development environment gets that environment's views (another `target_schema`, columns built only there), and a branch can have its own schema. A file that differs, is in step with Omni, and has nothing in the branch's Staged read is listed apart from the branch's changes.
- **A dbt environment keeps one set of compiled models.** Observed: after a dbt sync on one Omni branch, another Omni branch reading the same environment showed the newly compiled dbt branch's models, and branches that defer to production followed a recompile of production. So choosing an environment or dbt branch here only sets them on the branch, which moved nothing on other branches, and the recompile is a separate command that asks first. Omni reported the compiled models as up to date even when the dbt branch set on the Omni branch was not the one last compiled, and the CLI does not say which dbt branch that was.
- **Omni's plain read returns only the schemas it has loaded.** A schema whose views drop out of that read (after a schema refresh on a branch, for one) is read by name from then on, so its files stay in the folder.
- **The layer view compares reads.** No read says which layer a line is from. Staged holds only what the branch stores, the Model read only what the shared model stores, Combined adds the schema, and Fully resolved adds what `extends` brings in. A property's line carries the layer that stores it; a field's own line carries the earliest layer with anything under it. The view costs one extra read of the model per pull and one small read per save, made only while it is on.
- **Protection follows the model.** The extension reads the model's git settings and the sign-in's permissions. The shared model is never written from here: changes go to a branch, then a pull request or a merge.

## Install

1. Install the [Omni CLI](https://github.com/exploreomni/cli) and sign it in (`omni config`).
2. Build the package: clone this repository and run `npm run package` (needs Node.js). It writes `omni-branch-<version>.vsix`.
3. In VS Code: `Cmd+Shift+P`, **Extensions: Install from VSIX...**, and pick that file.
4. Open an empty folder that is not a git clone, and run **Omni: Connect this folder to a model**.

Settings: `omniBranch.cliPath`, `omniBranch.profile` (an Omni CLI profile name), `omniBranch.validateOnSave`,
`omniBranch.pullOnOpen`, `omniBranch.watchFiles`, `omniBranch.sendDeletes`, `omniBranch.agentFiles`.

## Limits

- No local history: a save on a branch goes straight to that branch in Omni. Merging happens in the pull request.
- The model file and the relationships file cannot be deleted.
- The folder shows one branch at a time. Switching replaces the files.
- The shared model's own layer (Model mode) and Fully resolved are read only. A file written to disk in a Staged or Merged copy by another program is not sent: those copies save from the editor.
- A spoke is handled as its own model. A change that spans a hub and its spokes on one org-wide branch is not, and neither are shared extension models.
- A file only an extended model defines cannot be deleted from the model that extends it.
- The layer view shows a property this model sets over an inherited one as this model's, with nothing saying it replaces something. A field a layer hides has no line, so it is named in the hover on its parent.
- The folder names a fully resolved file as the fully resolved read does, which can differ from the stored name (`x.query.view` for a stored `x.view`).
- The file watcher runs while the folder is open in VS Code.
- State is in `.omni/` (the last pull's checksums and the shared model's copy of each file, used for diffs).

## Tests

- `node test/layers-unit.js` (also `npm test`): the line-to-layer reader on fixed text. It makes no Omni calls.
- The other suites are not in this repository, because they run against a private test model: the Omni CLI layer, the VS Code layer with a stand-in for the editor, the extension inside a real VS Code, and a real coding agent working in the folder.

## License and credit

MIT: use it, change it and share it, as is and with no warranty. Keep the copyright notice in [LICENSE](LICENSE) with any copy, which is the credit asked for.

Written by Scott Barber with [Claude Code](https://claude.com/claude-code). It is a personal prototype. Omni does not ship or support it.
