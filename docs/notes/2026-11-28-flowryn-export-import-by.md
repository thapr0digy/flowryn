# Move a home to a new machine: `flowryn export` / `flowryn import`

- Status: done
- Open: not yet run on a real second machine

A fresh install lacked everything that makes the fleet yours: config.toml, the leader's preferences, laws, the backlog and the database's history. Now:

```sh
flowryn export ~/flowryn-home.tar               # old machine; --with-data adds data_dir
flowryn import ~/flowryn-home.tar               # new machine, before its daemon first starts
flowryn daemon install && flowryn lead
```

The bundle is one tar file (`src/bundle/bundle.ts`) holding only these names, with `manifest.json` (format, Flowryn version, PROTO, migration number, created time):

| In the bundle | From and to |
|---|---|
| `config.toml` | `~/.flowryn/config.toml`, copied as it is |
| `preferences.md` | `~/.flowryn/leader/preferences.md` |
| `laws.md` | `~/.flowryn/laws.md`, when present |
| `flowryn.db` | `<state_dir>/flowryn.db`, by `VACUUM INTO`: consistent while the daemon runs |
| `backlog.md`, `todos.md`, `done-archive.md` | `[tasks] backlog` and `todos`, and tasks-axi's archive beside the backlog (by default they live in data_dir, so they come along without `--with-data`) |
| `<data_dir name>/` | data_dir, only with `--with-data`: reports, review pages, worktrees (tens of GB on a busy home) |

Shipped leader files (style.md, system-prompt.md, the skill and plugin) are not exported: `flowryn lead` writes them again. Neither is the launchd agent: `flowryn daemon install` writes it.

Import places the files at the paths the bundle's own config.toml names, so it writes no live state:

- It refuses while a daemon answers on the socket or holds the state directory's lock, in an agent pane (both verbs are your terminal's alone: the bundle holds every scope), and when the state directory already has a database (or, with data in the bundle, data_dir is not empty) unless `--force`.
- It refuses a database from a newer migration than this build, by the manifest and by the file itself. An older one migrates on the daemon's first start, as any database does.
- Whatever it replaces is renamed to `<path>.replaced-<ms>`, never deleted, and listed under `replaced`. A file inside a data directory the same import just placed (a backlog kept in data_dir, say) came from the bundle, so it is overwritten, not listed.
- Absolute paths in config.toml that do not exist on this machine (project paths, tools, a run temp root) are listed under `missing_paths`: edit config.toml before you start the daemon. A different username on the new machine means every such path; the import does not rewrite them.

## Security

- The bundle is created new (an existing file is refused) with mode 0600, and nothing is uploaded; the reply says so.
- config.toml is copied as it is. Export lists the keys that look like secrets, by the same rule that redacts `flowryn config` (`redactConfig`, src/config/effective.ts), by name and never by value.
- Import lists the archive before extracting anything: only the names above at the top, and at most one data directory whose members have no absolute path and no `.`, `..` or empty component. The known files are extracted into a private staging directory and must be plain files (a symlink is refused); the manifest must name exactly the files present. The data directory is extracted by tar into a staging directory beside data_dir; bsdtar and GNU tar both refuse `..` and absolute members by default.
- Not in scope: syncing between machines, cloud storage, encrypting the bundle.

## Errors

`bundle_failed` (tar exited non-zero or ran out of time), `bundle_invalid` (a bundle export did not write), `import_refused` (a daemon runs, existing state without `--force`, or a newer migration), `already_exists` (export's file exists).

## Tests

`test/unit/bundle.test.ts`: member names, secret keys, missing paths, a newer migration, a symlinked or unlisted member. `test/integration/bundle.test.ts`: a seeded home exported, the home removed, a fresh install at the same path imports it and shows the same fleet, backlog, preferences and laws; `--force`; `--with-data`; export while the daemon runs; refusals while it runs and in an agent pane.
