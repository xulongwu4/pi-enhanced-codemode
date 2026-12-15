# Codemode read safeguards: remaining work

These two upstream P3 items are independent follow-ups, not release blockers. Work in
the order below. Check the current upstream versions and existing issues before
starting. Link any upstream issue or PR here and tick an item only after verifying
its acceptance checks.

The guard was extracted from an unreleased feature of `pi-context-engine`
based on v0.8.2. The guard's [entry point](src/extension.ts) owns the hooks and
read helpers. See [Reading files in codemode](README.md#reading-files-in-codemode)
for the contract.

## P3 follow-ups

### 1. [ ] Report skipped lines in Hashline's plain read metadata

**Upstream:** [pi-hashline-edit-pro](https://github.com/YuGiMob/pi-hashline-edit-pro),
`src/read.ts`. In 7.2.1, anchored reads expose `blockedByLongLine`, but plain
codemode reads return a string. The guard must inspect a display notice that
can refer to a line beyond the current page.

- Expose a page-specific boolean such as `details.metrics.blockedByLongLine`
  in both modes. Keep the plain string and anchored result shapes unchanged.
- In `checkNestedResult`, prefer the flag, including an explicit `false`. Keep
  the notice fallback only for readers without the flag. Remove it only when
  support for older versions ends.
- Verify with 3,000 short lines except for a 60 KiB line at 2,500. Both modes
  should report `READ_INCOMPLETE` on the first page, succeed with
  `limit: 2000`, and report `READ_LINE_TOO_LONG` when reading line 2,500.
  Also test a skipped line *inside* a page that hits the cap.

### 2. [ ] Report clipping in pi-fff search results

**Upstream:** pi-fff (observed in 0.11.0). Check `ffgrep`, `fffind` and
their overrides of Pi's search tools. Shortened lines and capped samples
can lose data without emitting a flag the guard recognizes.

- Report actual clipping through `details.truncation.truncated` or
  `structuredContent.truncated`. Do not treat a continuation cursor alone as
  clipping. Do not add pi-fff tool names or output parsers to this guard.
- Verify that a shortened match and a capped sample each trigger a warning,
  repeated calls warn once per tool per script, and normal pagination and
  display-only cuts produce no warning. Scripts must retain usable results.

## Separate maintenance item: pi-context-engine

The proposed four-way state consolidation no longer applies. The guard owns
only `scripts`. In the context engine, `shifted` corrects error locations,
`callers` tracks parent calls and `partials` tracks expansion notices. If those
three lifecycles still warrant cleanup, do it separately in that repository's
`src/extension.ts`. Preserve turn and session cleanup, error-line correction and
partial expansion notices. Do not introduce a shared state dependency.

## Deferred pending evidence: anchored pagination

Revisit `read_page({ anchors: true })` only if real traces show repeated
cap failures within the same paging loop despite observed-fit retry hints.
Do not exempt `tools.read({ anchors: true })` from strict rejection. An anchor
request is not consent to a partial result. Preserve original anchor offsets
for stale-reference checks and follow each successful read's `nextOffset`.

## Verification

Run `bun test` from the repository root. The focused suites cover
[reads](test/extension.test.ts), [SDK sessions](test/transport.test.ts),
[catalog formatting](test/catalog.test.ts) and [schemas](test/schema.test.ts).
When upgrading Pi, check the installed SDK against the pinned
`@earendil-works/pi-codemode` renderer. Verify that the SDK test still
shortens `read` while keeping `bash` native. Update the pin and fixtures if
the declaration format changed. To check Pi 1.8 compatibility, use a separate
copy with the three Pi dev dependencies set to 1.8.0 and the renderer unchanged.
Only the two structured catalog integration tests should skip.

For upstream changes,
also run the upstream suite and verify the actual tool in an isolated Pi
codemode session with the guard enabled. Do not load the standalone
`read-guard.ts` in that session: it rejects the helpers' intermediate pages.

When changing the result hooks, also load the guard and `pi-context-engine` in
both orders. Verify a large script result with two truncated calls to the same
tool retains one warning and a trailing step ref after offload. Fold the step
and use `ctx_expand` to retrieve a line from the hidden portion. Check both
readers and confirm that denied reads still fail inside the helpers.
