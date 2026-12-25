# Init records a tool under its own name, not a hard link's

- Status: done

In verify v3459 (task a-verify-that-62), `test/unit/setup.test.ts` "records tool paths, the data and state directories and the tasks-axi files" failed under `FLOWRYN_TEST_JOBS=8 bun run test:unit`: init recorded `git = "/usr/bin/make"`. Alone, and in 96 stressed runs of the file, it passed.

## The cause

The test's fake `which` returned the machine's real `/usr/bin/git`, and `recordedToolPath` (src/init/init.ts) ran `realpath` on it. On macOS, `/usr/bin/git`, `/usr/bin/make` and the other Xcode shims are one inode with 78 hard links, and `realpath` names a hard-linked file by whichever link the kernel's name cache holds. With other tests running `make` or another shim beside it, that can be `make`. A real `flowryn init` could record the same wrong path for `git`.

## The fix

- `recordedToolPath` follows symlinks itself (lstat and readlink) and keeps the last link's file name; only its directory, which has one name, goes through `realpath`. The versioned-directory rule is unchanged. The two reads come from a `LinkReader` the caller may pass, so a test can play the kernel's answer.
- `test/unit/config.test.ts` "init keeps a tool's own name when realpath names a hard link of it" gives a reader whose `realpath` answers `make` for the file. It fails on the old code and passes now.
- `test/unit/setup.test.ts`'s fake `which` returns `/opt/bin/git`, a path this machine lacks, so the test no longer reads the real `/usr/bin`.
