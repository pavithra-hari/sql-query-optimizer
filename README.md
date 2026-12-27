# SQL Query Optimizer

**[Live demo →](https://pavithra-hari.github.io/sql-query-optimizer/)**

A client-side SQL linter and rewriter. Paste a query (plus optional schema
notes and an `EXPLAIN` plan) and it scores the query, rewrites the patterns
it can fix safely, explains every change in plain English, and suggests
indexes. If you paste the optimized query back in, it reproduces the
"after" score exactly.

No backend and no build step. It's static files, so it runs from any static
host (see [Hosting](#hosting)) or straight from disk. SQL parsing uses
[`node-sql-parser`](https://github.com/taozhi8833998/node-sql-parser),
loaded from a CDN.

## Try the demo

Click **Sample**. The sample query scores **12**, and the optimizer applies
five fixes that bring it to **83**: +28 for performance and +43 for
correctness and style.

1. Comma joins become explicit `INNER JOIN ... ON`.
2. `EXTRACT(YEAR FROM o.created_at) = 2025` becomes a sargable date range.
3. `NOT IN (subquery)` becomes the NULL-safe `NOT EXISTS`. This only happens
   when the schema notes show the outer column can't be NULL (a `PK` or
   `NOT NULL` column), because otherwise the two forms can return different
   rows.
4. `o.status = 'a' OR o.status = 'b'` becomes `o.status IN ('a', 'b')`.
5. `SELECT *` becomes an explicit column list built from the schema notes.

The remaining 17 points are performance work that only a human can decide:
an unbounded `ORDER BY` (only the caller knows the right `LIMIT`), and still
reading every column of `orders` (only you know which columns your code
uses). Click
**Use it** to load the optimized query and re-score it.

## Features

- **Score (0–100).** It starts at 100, and each anti-pattern subtracts
  points (see the Score tab). The score depends only on the query text, so
  the same query always gets the same score. Each penalty is tagged
  **Performance** (the database does less work) or **Correctness & style**
  (bugs and readability, with the same plan), and the summary reports the
  gain in each. Some fixes don't make the query faster, such as expanding
  `SELECT *` or converting comma joins, so they're credited under style,
  not performance.
- **Safe automatic rewrites** (the "What changed" tab). Each card shows
  what changed, why it's faster or safer, a before/after snippet, and any
  caveat. Every rule leaves the query untouched when it can't be sure the
  rewrite means the same thing. Examples: a comma-joined table with no join
  condition, a `NOT IN` whose outer column would become ambiguous inside the
  subquery, or a mix of commas and JOINs. The rewritten SQL is re-parsed
  before it's shown, and if it doesn't parse, the original is kept.
- **"Still worth doing by hand."** Anything the rewrite couldn't fix is
  listed with advice, such as `LIMIT`, expression indexes for `LOWER(col)`,
  or full-text search for `LIKE '%x'`.
- **Static checks:** `SELECT *` (including `o.*` mixed with other columns),
  missing `WHERE`, Cartesian products (comma-joined tables with no
  condition, or a `JOIN` without `ON`), implicit comma joins,
  function-wrapped columns in filters (a function applied only to constants,
  like `created_at > NOW()`, isn't flagged), `NOT IN (subquery)`, OR chains,
  leading-wildcard `LIKE`, and unbounded `ORDER BY`.
- **Index suggestions**, computed on the *optimized* query. A compound index
  lists equality columns first, then one range or sort column, which is the
  order a b-tree can use. Join keys get single-column indexes. Columns
  marked `PK` and existing indexes (matched by leftmost prefix) are skipped.
- **EXPLAIN plan analysis.** Paste `EXPLAIN`/`EXPLAIN ANALYZE` output to
  catch sequential scans, disk spills, bad row estimates, and slow nodes,
  with a rendered plan tree. A plan only describes the query it came from,
  so once the query changes the plan is marked stale and isn't analyzed.
- **Natural-language query builder, diff view, and saved runs** (stored in
  `localStorage`, per browser).

## Rewrite rules by dialect

| Rule | Postgres | MySQL | SQL Server | SQLite |
|---|---|---|---|---|
| Year → range | `EXTRACT(YEAR FROM c)` | `YEAR(c)`, `EXTRACT` | `YEAR(c)`, emitting `'YYYYMMDD'` literals | `strftime('%Y', c)` |
| Day → range | | `DATE(c)` | | `DATE(c)` |
| Comma joins → JOIN, NOT IN → NOT EXISTS (non-NULL outer column), OR → IN, `SELECT *` expansion | ✓ | ✓ | ✓ | ✓ |

SQL Server gets `'20250101'` rather than `'2025-01-01'` because under some
language settings it reads the dashed form as year-day-month on a
`datetime` column.

Suggested `CREATE INDEX` statements use each engine's non-locking syntax
where it has one: `CONCURRENTLY` on Postgres, `ALGORITHM=INPLACE, LOCK=NONE`
on MySQL, and `WITH (ONLINE = ON)` on SQL Server.

## Scope and limitations

This is a heuristic tool, not a planner. SQL is parsed into a real AST, but
the analysis only covers the top-level statement. CTEs, `UNION` branches,
and derived tables aren't analyzed, and window functions are untested.
Expanding `SELECT *` keeps every column, so the results stay identical. The
real I/O savings come from deleting the columns you don't read. Rewritten
SQL is regenerated from the AST, which means comments in a rewritten query
are dropped.

## Files

- `index.html`: layout
- `sql-optimizer.css`: styling, with light/dark themes via `prefers-color-scheme`
- `sql-parser.js`: AST helpers around `node-sql-parser` (detection,
  predicate classification, SQL regeneration). Pure logic, no DOM access.
- `sql-rewriter.js`: the rewrite rules. Pure logic, no DOM access.
- `sql-optimizer.js`: scoring, index suggestions, EXPLAIN analysis, and the UI

## Running locally

```
open index.html
```

The first load needs network access to fetch the pinned, integrity-checked
`node-sql-parser@5.4.0` script from unpkg. The browser caches it after that.

## Hosting

It's static files, so any static host works:

- **GitHub Pages** (public repo): go to Settings → Pages, set Source to
  "Deploy from a branch", and choose `main` / `(root)`. The site is served at
  `https://<user>.github.io/<repo>/` and redeploys on every push to `main`.
- **Netlify / Cloudflare Pages** (these also work with private repos):
  connect the repo, leave the build command empty, and set the publish
  directory to the repo root.
