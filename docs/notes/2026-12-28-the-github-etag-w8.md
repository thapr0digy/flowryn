# The GitHub ETag cache keeps every watched URL

- Status: partial
- Open: approval-only PRs are still read every pass (see "Not built"); the hourly `github spend:` lines are to be checked live once the `[github] poll_ms = 180000` stopgap is removed

GitHub does not charge a conditional request answered 304, so the ETag cache in `src/forge/github.ts` is what keeps the delivery watcher under the 5,000 requests an hour limit. On 2026-12-28 the limit ran out every hour: from about 11:34Z `watch.reviews` 304s fell from about 1,300 to about 15 an hour.

## Cause

- The cache held 500 entries and a 304 hit did not refresh an entry's place, so it evicted first in, first out: the URLs read every pass were the first to go.
- The watcher reads up to about 10 URLs per watched PR (the pull, check runs and status, three feedback lists, its files and the CODEOWNERS paths). About 100 PRs touch about 1,000 URLs, read in turn each pass. With a 500-entry cache every read evicts one the pass needs later, so almost every read was a full, charged answer.

## Change

- A 304 hit re-inserts its entry (`remember`), so eviction is least recently used.
- `MAX_CACHE` is 2,000: twice the ~1,000 URLs of ~100 PRs, so a new head's URLs fit while the old head's age out. No config key: the bound follows from what the watcher reads.
- The count alone does not bound memory: a page of PR files keeps its patches and a `fileText` read caches the whole contents answer (up to a 1 MB file in base64) before it refuses a file over 256 KB. So the cache also counts the bytes of the answers it holds (the-github-etag-tt): `MAX_CACHE_BYTES` is 32 MB, about twice ~1,000 watched answers of a typical 5 to 20 KB, and least recently used entries are evicted until both bounds hold. An answer over `MAX_CACHED_ANSWER_BYTES` (1 MB) is not cached at all: the read succeeds and the next one is a full answer. Bytes are the answer's size as sent; the parsed object in memory is somewhat larger.
- A mutation still drops every cached read of its repository (`forget`), so a stale 304 never hides a merge or a close.
- Cached bodies stay in memory only; nothing is logged or written.

## Expected spend at the default `poll_ms` (60 s), ~100 watched PRs

- Requests: a quiet PR costs about 124 watcher requests an hour (60 pulls, 12 check reads of 2, 12 feedback reads of 3, a few review-post reads; `test/unit/github-spend.test.ts` "a simulated hour"). For 100 PRs that is about 12,400 requests an hour. With the cache thrashing nearly all were charged, far past 5,000.
- Charged: with the cache working only changed answers are charged. A quiet PR costs nothing after its first reads. Each move of main changes every open PR's pull answer (GitHub recomputes the test merge), about 100 to 200 charged reads per move, and an active PR costs about one read per change to its checks, reviews or head. At 10 main moves and 20 active PRs an hour that is roughly 1,000 to 2,000 + 400: well under 5,000.

## Not built: a slower cadence for approval-only PRs

The task asked to read PRs that wait only on a human approval every 10 minutes rather than every pass, if that is a small watcher change. It is not: the same pull is also read every pass by the review posts' readers (`src/watch/review-facts.ts`, `src/watch/review-search.ts`) and every 5 polls by the review watcher, so slowing `watch.prs` alone saves no request. And with the cache working an unchanged PR answers 304, which GitHub does not charge, so the saving would be mostly uncharged requests.

## Tests

`test/unit/forge.test.ts` "the ETag cache holds the watched set": a URL read every pass stays cached while 2,499 others are read once (fails at the old code: 2,495 of 2,499 hits); 1,000 URLs read in turn are all 304s the second time round (old code: 0); a mutation drops only its own repository's cached reads; 40 answers of 900 KB keep only the newest within 32 MB, so the first read is a full answer and the last a 304 (count-only code: both 304s); an answer over 1 MB is read twice with no 304 (count-only code: one).
