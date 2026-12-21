# One shell quoter and one object guard

- Status: done
- Open: the object guards in `src/runtime/hc/client.ts` and `src/runtime/hc/runtime.ts` (`fold-hcclient-call-pm` rewrote those files but kept its own guards; fold them in a follow-up)

A drift fix from the weekly maintainability scout: seven local shell quoters (three safe sets) and a dozen local object guards become two helpers.

- `shellQuote(text, { bare })` in `src/util/shell-word.ts` builds the Claude hook commands (worker adapter and leader bridge settings), the pane shell's `SHELL=` restore, the typed launch line's length (`typedLength`), `flowryn init`'s install lines and the zsh completion script. Always it single-quotes, writing `'` as `'\''`. With `bare` it leaves a word bare when every character is in the file's `BARE` set and it does not start with `=` (zsh's `=cmd` expansion).
- `shellWord` (same file) stays the quoter for words a hook reads back with `readShellWords`. The merge-wait hints in `src/attention/human-waits.ts` (`flowryn approve|merge <task> --allow-red <check>`) now use it, as `src/policy/merge.ts` already did: a check named `it's red` is written `"it's red"`, which the leader's hook reads, where the old local copy wrote a form the hook refuses as unreadable.
- `isRecord(value)` in `src/util/record.ts`: an object, not null, not an array.

Behaviour otherwise stays: hook command text and settings files are byte-identical. In bare mode a leading `=` is now quoted (launch line, install lines), and the install lines leave `%`, `+` and `,` bare where they quoted them.

Tests: `test/unit/shell-word.test.ts` (exact quoting, a real `/bin/sh` round-trip of awkward words in both modes, what bare leaves bare, bare words read back exactly, `isRecord`), and a case in `test/unit/human-waits.test.ts` for the quoted check name.
