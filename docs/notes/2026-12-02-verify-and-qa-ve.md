# Verify and QA wait for Docker disk space; QA teardown removes its volumes

- Status: done
- Open: not yet run live against a nearly full Colima disk

From the corrections scout (corrections-become-check-kv, appsec-signal, 2026-12-02): the same correction came twice in one day. The shared Colima `default` VM's disk filled, a verify failed with "No space left on device", and the leader freed space and steered a retry. `docker system df` showed leftover `flowryn-r…` volumes and about 10 GB of build cache that nothing removes, and the QA skill's teardown ran `docker compose … down` without `-v`.

## The Docker disk hold

The host check (`src/sched/host.ts`) also reads the Docker VM's free data disk: `colima ssh -- df -Pk /var/lib/docker`, the Available column, through `runBounded` like the CPU pressure read. One reading serves the checks for 30 s (`VM_READ_MS`), as the CPU reading does.

| Reading | Holds | Releases | Never holds when |
|---|---|---|---|
| Docker VM disk, GB free | under 5 GB (`DOCKER_DISK_HOLD_GB`) | over 6 GB (`DOCKER_DISK_RELEASE_GB`) | the read fails, colima is absent, the VM is stopped, or `pressure = false` |

- **It holds Docker work only.** The verdict carries it as `docker_hold`, apart from `ok`, so the host check still passes and other work starts. A stage grant that takes a `docker_env` slot (the `qa` stage) is refused with rule `capacity.docker_disk`; the verify queue (and `verify start`) holds every verify, since verifies run the project's Docker-backed steps. Panels, asks and other stages are not held. One predicate decides each: `dockerHoldFor(verdict, needs)` for a grant, `admitsDocker(verdict)` for a verify.
- **Running work is never interrupted.** The hold is read only when a grant or a verify start is tried; a run or verify already holding its slot carries on.
- **The wait names the space and what frees it**: `Docker work waits: Docker VM disk 3.2 GB free, under 5 GB; run \`docker builder prune\` and remove leftover flowryn-* volumes`. The refusal's captain step gives the commands (`docker builder prune`; `docker volume ls --filter name=flowryn-` lists the leftovers to `docker volume rm`). `flowryn capacity` shows `docker_work: waits: …` and a waiting `qa` stage's why as `Docker VM disk`; a queued verify's `waitingOn` and the dashboard's estimate line say the same.
- **Recorded on start and end.** The scheduler stores the hold in its host state and appends `sched.docker_disk_held` / `sched.docker_disk_ok` when it starts or ends, not on every changed figure, so a waiting run's explanation stays one row while the free figure moves.
- **Unreadable: no hold.** A failed or unparsable read is a verdict note (`Docker VM disk not read (…)`), logged once when it changes (`sched: host check reads unknown, not holding: …`), and holds nothing.
- **A constant, not a config key.** 5 GB is a few image layers and a test database, enough that one more QA or verify start does not run the disk out; the VM was grown to 80 GB on 2026-12-02. It is read and held on with `[capacity.host] pressure` on (the default), like the VM's CPU pressure, so `pressure = false` (what test homes set) never runs colima. A host probe may report it as `vm_disk_free_gb`.
- **Not done here:** automatic pruning, and resizing the VM.

## QA teardown

The QA skill's step 6 (`src/skills/stages.ts`) now runs `docker compose -p flowryn-$FLOWRYN_RUN down -v` (its own compose project's volumes only) or `docker rm -fv`, so a QA run leaves no named or anonymous volumes behind.

## Tests

`test/unit/host-check.test.ts` "Docker VM disk": the df parse, the hold and its band, Docker-only scope (`dockerHoldFor`, `admitsDocker`), an unreadable figure (failed, absent and garbled colima stand-ins) holding nothing, the argv and the 30 s reuse, and a probe. `test/unit/explanations.test.ts`: a `qa` stage waits with `capacity.docker_disk` while a gpu stage starts, then starts once the hold ends, with both events. `test/unit/verify-queue.test.ts`: the hold keeps the verify queue waiting. `test/unit/qa-template.test.ts`: the teardown's `down -v`.
