# Accepted API breaks

Each file here records one change that breaks clients of the API on purpose. It says what breaks, what clients must do, and which findings of the API check belong to it.

The check stops a pull request whose `docs/openapi.json` breaks clients. If the break is not intended, undo it. If it is intended:

1. Add a file with a short name, such as `remove-asset-size.md`. The summary of the stopped run prints its content. If the pull request already adds a file, the summary prints only the missing lines, and you add them to that file. [CONTRIBUTING.md](../../CONTRIBUTING.md#api-breaks) has the commands for your machine.
2. Replace the two comments with words for the people who use the API.
3. Commit the file in the same pull request.

Whoever approves the pull request decides whether the break is accepted.

The findings in the new files must be exactly those of the check. When the API changes again, update them. A pull request can add several files, and then they count together. A file that `main` already has accepts nothing new, also when it is changed or only gets a new name, so leave the old files as they are. A link or a submodule accepts nothing.

In a stack of pull requests, the files of the ones below count too until they are on `main`. If your change removes something larger that holds a field they removed, the check no longer reports that field. Then remove its lines from their file.

If a change breaks clients and the check does not see it, add a file without findings.

## Example

````markdown
## What breaks

`GET /api/v1/assets` no longer returns `size`.

## What clients must do

Read `size` from `GET /api/v1/assets/{id}`. Clients that do not use `size` need no change.

## Findings

```text
[response-required-property-removed] GET /api/v1/assets removed the required property `assets/items/size` from the response with the `200` status
```
````
