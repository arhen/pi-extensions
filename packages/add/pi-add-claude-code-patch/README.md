# @arhen/pi-add-claude-code-patch

Patches the installed [`pi-claude-code`](https://github.com/earendil-works/pi-claude-code)
provider in place, so a known upstream bug stops breaking sessions before
upstream ships the fix.

Each patch is an idempotent find/replace on one source file of that package,
keyed by the upstream issue it unblocks. No fork, no vendored copy.

## Current patches

| Issue | Effect |
| --- | --- |
| [#71](https://github.com/earendil-works/pi-claude-code/issues/71) | A tool result with text around an image no longer fails with `lost a text block` and sticks forever. Claude Code may merge or reorder that text; the patch falls back to Pi's own content for that message instead of throwing. The image scale note fix landed upstream in #68, so that hunk is gone. |
| (new) Claude Code trims leading messages | Stops `Claude Code request is missing its initial user message` once Claude Code trims the oldest messages to fit its model window ("snip"). The patch matches the wire's tool_use ids back to Pi's frames, restores canonical content for the surviving suffix, and leaves the trimming alone. |
| [#15](https://github.com/earendil-works/pi-claude-code/pull/15) | Stops `a ttl='1h' cache_control block must not come after a ttl='5m' cache_control block` (400) on tool rounds. Still reproduces on Claude Code 2.1.337 (`messages.2.content.0` 1h after an earlier 5m); the patch walks `tools`, `system` and `messages` (including nested tool_result blocks) and demotes the later 1h markers, so the request order is legal and the cache stays warm. |

Fixed upstream in #68 (image scale note, image removal) and #85 (#58, error tool
results as text); those patches are removed from this package.

Before the patch, one such tool result poisons the history: every later request
in that session fails with

```
Incomplete Claude Code upstream response (status unknown, capture incomplete,
relay failure Error: Claude Code request lost a text block in user message N)
```

## How it runs

- On extension load it finds the provider: `~/.pi/agent/git/github.com/earendil-works/pi-claude-code`,
  else `~/.pi/agent/npm/node_modules/@earendil-works/pi-claude-code`.
- Each hunk is applied when its `find` text occurs exactly once and its
  replacement is not already present. Anything else is reported as upstream
  drift and left untouched.
- Notifications appear at `session_start` only when something was written or
  drifted. A fresh write lands in the next Pi start.
- `pi update` of that package restores the original source; this extension
  re-patches on the following start.

## Install
```bash
pi install npm:@arhen/pi-add-claude-code-patch
```

List this package **before** the claude-code provider in `packages` so the
source is written before that provider is imported:

```json
"packages": [
  "npm:@arhen/pi-add-claude-code-patch",
  "https://github.com/earendil-works/pi-claude-code"
]
```

## Add a patch

Append one entry to `PATCHES` in `src/patches.ts`: the issue id, the file inside
the provider package, and the hunks. Keep `find` strings verbatim from that
file, including its two-space indentation. `npm test` guards the shape; the
runtime notification tells you when a hunk no longer matches.

## Remove a patch

Delete its entry. If upstream already released the fix, the hunks report as
missing — remove the entry then, not before.
