# Project-scoped session access

Use an explicit directory when reading another project's sessions:

```ts
import { readTeamworkEvents } from "@pennixrv/trellis-core/teamwork";
import { readMemContext } from "@pennixrv/trellis-core/mem";

const events = await readTeamworkEvents({
  sessionId: "review",
  cwd: "/work/repo/packages/cli",
});

const context = readMemContext({
  sessionId: "full-session-id",
  filter: { cwd: "/work/repo", platform: "codex" },
});
```

Teamwork honors an explicit `cwd` even when `scope` is omitted. Root and child
directories can own different sessions with the same name. Existing paths use
their physical identity, so relative paths, symlinks and a real `cd` agree.
An explicit `cwd` defaults to project scope: a global homonym cannot satisfy
that query. Use `scope: "global"` when global storage is intended.
An explicit `projectKey` addresses the stored bucket directly; without `cwd`,
`TRELLIS_TEAMWORK_PROJECT` remains the detached-worker override.

Old Teamwork buckets stay in place. Resolution uses their creation directory
to find the owner across aliases, and rejects multiple buckets for the same
owner. Explicit directory queries never fall back to an unrelated project.
When old creation metadata is missing, fallback is limited to the caller's
current or lexical legacy bucket.
Without an explicit directory or scope, a unique cross-project match remains
readable. Use `scope: "global"` to select global storage.

Directory-scoped listing and prune previews check each session's creation
directory, including sessions stored together because of lossy bucket names.
An intentionally pinned bucket override still selects that exact bucket;
all-project listing and unscoped pruning retain their broader enumeration.

Memory preserves project-and-descendant filtering. Context and extraction
honor the same directory, platform and date filters as listing and search.
Exact IDs win over prefixes; multiple exact matches or an ambiguous prefix
throw `MemSessionAmbiguousError`. Narrow the directory or platform, or use a
full ID. Directory aliases and historical Claude/Pi bucket names do not hide
matching sessions. Missing historical project directories remain queryable
by their absolute path.

The Memory SDK leaves directory scope unset when `filter.cwd` is omitted.
The CLI instead defaults to the current directory for `list`, `search`,
`context` and `extract`:

```bash
trellis mem context full-session-id --cwd /work/repo
trellis mem extract full-session-id --global
```

Use `--global` explicitly for cross-project CLI access. A full ID alone does
not override the current project's scope. Ambiguous lookups exit with code 2
without printing dialogue.
