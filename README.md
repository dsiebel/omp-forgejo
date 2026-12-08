# omp-forgejo

Forgejo tools for [omp](https://omp.sh) and pi, installed as a plugin from this repository.
The tools return compact, human-readable summaries instead of raw API responses; the API
token never appears in tool output.

## Tools

| Tool | Purpose |
| --- | --- |
| `forgejo` | Pull requests, commits, CI status/timeline, comments, and merging. |
| `forgejo_issue` | Issues, issue comments/timeline, and labels. |
| `forgejo_review` | Pull-request reviews and inline-review replies. |
| `forgejo_repo` | Repository metadata, permissions, branch protection, and file retrieval. |

`repo` defaults to `owner/name` inferred from the workspace's `origin` remote.

## Install

Both agents install directly from this repository and resolve the manifest entries
(`omp.extensions`, `pi.extensions`) to `src/index.ts`. No build step; both embed Bun.

```sh
# omp
omp plugin install 'ssh://git@git.home.dsiebel.de/OSS/omp-forgejo.git#v0.1.0'

# pi
pi install      'ssh://git@git.home.dsiebel.de/OSS/omp-forgejo.git#v0.1.0'
```

Pin a tag or commit for reproducible hosts. `omp plugin upgrade omp-forgejo` only moves
the checkout when the recorded ref is a branch; with a tag or commit it reports
`up to date`. To move a pinned host, install the new ref.

Local development, without tagging:

```sh
omp plugin link /path/to/omp-forgejo
```

## Configuration

Set `FORGEJO_URL` to override the default `https://forgejo.home.dsiebel.de`.

Two identities keep review activity off the account that authors code changes:

| Identity | Environment | File fallback | Used by |
| --- | --- | --- | --- |
| code | `FORGEJO_TOKEN`, `FORGEJO_TOKEN_FILE` | `~/.config/forgejo/token` | `forgejo`, `forgejo_issue`, `forgejo_repo` |
| review | `FORGEJO_REVIEWER_TOKEN`, `FORGEJO_REVIEWER_TOKEN_FILE` | `~/.config/forgejo/reviewer_token` | `forgejo_review` |

`forgejo_review` falls back to the code token when no reviewer identity is configured.

## Dependency updates

Renovate runs on the Forgejo instance with `requireConfig: required`, so this repository
opts in by carrying `renovate.json` (`config:recommended`). There is nothing to install:
`@earendil-works/pi-ai`, `@earendil-works/pi-coding-agent`, and `typebox` are optional
peer dependencies, resolved at runtime from the host's bundled modules, so their ranges
are compatibility floors rather than installable copies. Renovate bumps those floors on
new releases; the repository has no CI pipeline, so verify a PR by re-linking the plugin
(`omp plugin link "$PWD"`) and exercising the affected tool.

## Notes

- Git content changes stay ordinary `git` operations; the API token is for issues, PRs,
  reviews, and metadata, not Git authentication.
- `pr-status` reports Forgejo commit statuses, not Woodpecker pipeline logs or artifacts.
