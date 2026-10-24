# SQL Query Optimizer

A client-side SQL linter and query lab. Paste a query (and optionally table
schema notes or an `EXPLAIN` plan), and it flags common performance
anti-patterns, suggests indexes, and rewrites a couple of safe patterns
automatically.

No backend, no build step — open `sql-optimizer.html` in a browser and it
runs. SQL parsing uses [`node-sql-parser`](https://github.com/taozhi8833998/node-sql-parser),
loaded from a CDN (see [Dependencies](#dependencies)), so the first load
needs network access; the browser caches it after that.

## Features

- **Static analysis** — flags `SELECT *`, missing `WHERE` filters, function-wrapped
  predicates (`LOWER()`, `YEAR()`, ...), fragile `NOT IN`, leading-wildcard
  `LIKE`, unbounded `ORDER BY`, and missing join predicates (including
  implicit comma-joins).
- **Index suggestions** — proposes single-column and compound indexes based on
  columns used in `WHERE`/`JOIN`/`ORDER BY`, cross-checked against indexes you
  list in the Schema panel.
- **EXPLAIN plan analysis** — paste `EXPLAIN`/`EXPLAIN ANALYZE` output to catch
  sequential scans, disk spills, bad row estimates, and slow plan nodes, with
  a rendered plan tree.
- **Natural-language query builder** — describe what you want ("total order
  value per customer in 2025, top 20") and get a starting query built from
  your schema notes.
- **Score, diff, and local history** — a 0–100 score with a cost breakdown,
  a before/after diff view, and saved runs (via `localStorage`).

## Scope and limitations

This is a heuristic linter. SQL structure — tables, columns, aliases, joins,
predicates — is parsed into a real AST (`node-sql-parser`) rather than
guessed from regexes, so it no longer misparses things like a `%`-containing
string literal or keywords used as function arguments (e.g.
`EXTRACT(YEAR FROM ...)`). It still won't handle deeply nested subqueries,
CTEs, or window functions correctly — that's unexplored territory for the
analysis, not a known-broken one — and if a query doesn't parse at all
(invalid syntax, an unsupported dialect-specific construct, or just a
mid-edit paste), the AST-based checks are skipped for that run and a
"Couldn't fully parse this query" finding explains why, rather than silently
falling back to a less reliable check.

The Schema/Notes panel, the EXPLAIN panel, and the natural-language query
builder's intent text are not SQL, so they're still parsed with plain text
patterns — that's the right tool for free-form notes, not a gap.

Formatting (the multi-line layout in the Query/Optimized panels) and the
diff view are also still regex-based; that's cosmetic text layout on SQL
that's already confirmed to parse, so the earlier correctness concerns don't
apply there.

**The "Optimized Query" panel only auto-rewrites two patterns**:
`SELECT *` (including qualified wildcards like `o.*`, replaced with a
placeholder comment) and a dialect-specific year-equality predicate
(`EXTRACT(YEAR FROM col) = year` on Postgres, `strftime('%Y', col) = 'year'`
on SQLite, `YEAR(col) = year` on MySQL/SQL Server — rewritten to a sargable
date range). Both rewrites are located via the AST and spliced into the
original text by character offset, not by regex substitution. Every other
finding — missing join predicates, `NOT IN`, leading-wildcard `LIKE`,
unbounded sorts, etc. — is flagged with an explanation but left for you to
fix manually, since rewriting those safely requires understanding intent the
tool doesn't have.

A multi-statement paste (`SELECT 1; SELECT 2;`) is flagged and only the
first statement is analyzed, rather than treating the whole blob as one
query.

The dialect selector (Postgres/MySQL/SQL Server/SQLite) adjusts some analysis
and generated SQL: date-extraction rewrites recognize each dialect's idiom
(`EXTRACT(YEAR FROM ...)` for Postgres, `strftime('%Y', ...)` for SQLite,
`YEAR(...)` for MySQL/SQL Server), suggested `CREATE INDEX` statements use
each engine's non-locking syntax where available (`CONCURRENTLY` on
Postgres, `ALGORITHM=INPLACE, LOCK=NONE` on MySQL, `WITH (ONLINE = ON)` on
SQL Server), and the leading-wildcard `LIKE` finding recommends the
matching full-text option (pg_trgm, FULLTEXT, Full-Text Search, FTS5). Other
checks (missing WHERE, NOT IN, unbounded sorts, join predicates) remain
dialect-agnostic since the underlying risk is the same across engines.

## Files

- `sql-optimizer.html` — layout
- `sql-optimizer.css` — styling, with light/dark theme support via
  `prefers-color-scheme`
- `sql-parser.js` — SQL → AST parsing wrapper around `node-sql-parser`
  (dialect mapping, column/alias/join extraction, the two auto-rewrites);
  pure logic, no DOM access
- `sql-optimizer.js` — analysis logic, UI rendering, and state

## Dependencies

- [`node-sql-parser`](https://github.com/taozhi8833998/node-sql-parser)
  `5.4.0`, loaded via a pinned, integrity-checked `<script>` tag from unpkg
  in `sql-optimizer.html`. No npm install, no build step — it's a plain
  global (`Parser`) like every other script here.

## Running

```
open sql-optimizer.html
```

or serve the directory with any static file server. The first load needs
network access to fetch the CDN script above; the browser caches it after
that.
