# Repository rules for AI assistants

- Never add Claude (or any AI assistant) as an author, co-author or contributor.
  No `Co-Authored-By` trailers, session links, "Generated with ..." lines or other
  attribution in commits, pull request descriptions, code, comments or docs.
  Commits are authored by the human who makes them.
- CI enforces this with `scripts/check-attribution.mjs`; enable the local hook with
  `git config core.hooksPath .githooks`.
