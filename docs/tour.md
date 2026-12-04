# A tour in pictures

Six screenshots of the extension at work, taken on a demo model. The [README](../README.md) has the full list of
what it does and how it behaves.

## The model, arranged as Omni's editor arranges it

The **Omni** icon in the Activity Bar opens the Model tree: Settings, Topics, then Schemas. The files are the real
files in the folder. The letters on the right show where a file's content comes from when the layer view is on:
`M` the shared model stores something for it, `B` this branch does.

![The Omni Model tree with one schema open](img/model-tree.png)

The status bar shows the model and the branch, the mode the current file is held in, and whether the layer view is
on.

## Schemas that are not in the folder

To start, the tree lists only the schemas in the folder, with a last row saying how many more the connection has.
Showing every schema puts each one in its place by name. A cloud marks a schema that is not in the folder, and
opening one loads its views from Omni. That is a read: nothing changes in Omni.

![Schemas in the folder next to schemas that are not](img/schemas-not-in-folder.png)

## Where each line comes from

With **Layers on**, a bar beside each line shows its layer: grey for the schema, blue for the shared model, green
for this branch. Here the two measures at the bottom are the branch's, and the rest of the view comes from the
schema.

![A view with the branch's lines marked green](img/layers.png)

## Changes on the branch

Source Control lists the files the branch stores a change to. Clicking one compares it with the shared model. The
commit box pushes the branch to git where the model is connected to git.

![Source Control with two branch changes and a comparison open](img/changes.png)

## Virtual schemas

A model's virtual schemas get their own section: the `omni_dbt` schemas a dbt connection makes, and the dynamic
schemas a model file declares. On a branch, the first row names the dbt environment the branch reads.

![Virtual schemas, with the dbt environment as the first row](img/virtual-schemas.png)

## Differences that are not the branch's

A branch that reads a dbt development environment can differ from the shared model without storing a change. Here
`users` differs only in the schema dbt built it in. Files like that are listed under the environment's name, apart
from the branch's own changes, and have nothing to revert, commit or merge.

![A file that differs only by dbt environment, listed apart from branch changes](img/changes-by-environment.png)
