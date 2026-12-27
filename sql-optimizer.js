const sqlInput = document.querySelector("#sqlInput");
const schemaInput = document.querySelector("#schemaInput");
const dialectInput = document.querySelector("#dialect");
const optimizeButton = document.querySelector("#optimize");
const sampleButton = document.querySelector("#loadSample");
const copyButton = document.querySelector("#copyOutput");
const buildQueryButton = document.querySelector("#buildQuery");
const analyzeExplainButton = document.querySelector("#analyzeExplain");
const saveRunButton = document.querySelector("#saveRun");
const queryStats = document.querySelector("#queryStats");
const optimizedOutput = document.querySelector("#optimizedOutput");
const tabContent = document.querySelector("#tabContent");
const tabs = document.querySelectorAll(".tab");
const intentInput = document.querySelector("#intentInput");
const explainInput = document.querySelector("#explainInput");
const useOptimizedButton = document.querySelector("#useOptimized");
const afterScoreBadge = document.querySelector("#afterScore");

const scoreRing = document.querySelector("#scoreRing");
const scoreValue = document.querySelector("#scoreValue");
const scoreTitle = document.querySelector("#scoreTitle");
const scoreText = document.querySelector("#scoreText");
const costMetric = document.querySelector("#costMetric");
const riskMetric = document.querySelector("#riskMetric");
const indexMetric = document.querySelector("#indexMetric");

let activeTab = "changes";
let lastReport = null;
const historyKey = "sqlOptimizerHistory";

// Every issue here has a safe automatic rewrite except the unbounded ORDER BY,
// which needs a LIMIT only the caller can choose - so the demo shows both
// what the optimizer fixes and what it honestly leaves for a human.
const sampleSql = `SELECT *
FROM orders o, customers c, order_items oi
WHERE o.customer_id = c.id
  AND oi.order_id = o.id
  AND EXTRACT(YEAR FROM o.created_at) = 2025
  AND (o.status = 'shipped' OR o.status = 'delivered')
  AND c.id NOT IN (SELECT customer_id FROM refunds)
ORDER BY o.created_at DESC;`;

const sampleSchema = `orders(id PK, customer_id, status, created_at, total)
customers(id PK, email, name, region)
order_items(id PK, order_id, sku, quantity, unit_price)
refunds(id PK, customer_id, amount, created_at)

Existing indexes:
orders(customer_id)`;

const sampleIntent = "Show each customer and their total order value for completed orders in 2025, highest spenders first, only top 20.";

const sampleExplain = `Sort  (cost=26120.40..26225.40 rows=42000 width=96) (actual time=1890.112..1902.551 rows=38120 loops=1)
  Sort Key: o.created_at DESC
  Sort Method: external merge  Disk: 4120kB
  ->  Nested Loop  (cost=0.84..25340.18 rows=42000 width=96) (actual time=2.104..1842.551 rows=38120 loops=1)
        ->  Seq Scan on orders o  (cost=0.00..18420.00 rows=82000 width=40) (actual time=0.088..961.443 rows=79000 loops=1)
              Filter: ((EXTRACT(year FROM created_at) = 2025) AND (status = ANY ('{shipped,delivered}'::text[])))
              Rows Removed by Filter: 214000
        ->  Index Scan using customers_pkey on customers c  (cost=0.42..0.51 rows=1 width=56) (actual time=0.006..0.006 rows=1 loops=79000)
              Filter: (NOT (hashed SubPlan 1))
              SubPlan 1
                ->  Seq Scan on refunds  (cost=0.00..412.00 rows=21000 width=8) (actual time=0.011..4.210 rows=21000 loops=1)`;

function updateStats() {
  const text = sqlInput.value.trim();
  const lines = text ? text.split(/\n/).length : 0;
  queryStats.textContent = `${lines} line${lines === 1 ? "" : "s"}`;
}

function normalizeWhitespace(sql) {
  return sql
    .replace(/\s+/g, " ")
    .replace(/\s*,\s*/g, ", ")
    .replace(/\s*;\s*$/, "")
    .trim();
}

// Replaces string literals and top-level parenthesized groups with
// placeholders, so clause-level formatting only ever touches depth 0: a
// subquery stays on one line, and ' AND ' inside a string is left alone.
function maskNested(sql) {
  const pieces = [];
  let out = "";
  let depth = 0;
  let groupStart = -1;
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === "'") {
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === "'" && sql[j + 1] === "'") {
          j += 2;
        } else if (sql[j] === "'") {
          break;
        } else {
          j += 1;
        }
      }
      if (depth === 0) {
        pieces.push(sql.slice(i, j + 1));
        out += `\u0001${pieces.length - 1}\u0001`;
      }
      i = j + 1;
      continue;
    }
    if (ch === "(") {
      if (depth === 0) {
        groupStart = i;
      }
      depth += 1;
    } else if (ch === ")" && depth > 0) {
      depth -= 1;
      if (depth === 0) {
        pieces.push(sql.slice(groupStart, i + 1));
        out += `\u0001${pieces.length - 1}\u0001`;
        i += 1;
        continue;
      }
    } else if (depth === 0) {
      out += ch;
    }
    i += 1;
  }
  if (depth > 0) {
    out += sql.slice(groupStart);
  }
  return {
    masked: out,
    restore: (text) => text.replace(/\u0001(\d+)\u0001/g, (match, index) => pieces[Number(index)]),
  };
}

function formatSql(sql) {
  const keywords = [
    "SELECT",
    "FROM",
    "WHERE",
    "GROUP BY",
    "HAVING",
    "ORDER BY",
    "LIMIT",
    "OFFSET",
    "INNER JOIN",
    "LEFT JOIN",
    "RIGHT JOIN",
    "FULL JOIN",
    "CROSS JOIN",
    "UNION",
  ];
  const { masked, restore } = maskNested(normalizeWhitespace(sql));
  let formatted = masked;

  keywords.forEach((keyword) => {
    const pattern = new RegExp(`\\s+${keyword}\\s+`, "gi");
    formatted = formatted.replace(pattern, `\n${keyword} `);
  });

  formatted = formatted.replace(
    /\s+(JOIN)\s+/gi,
    (match, keyword, offset, text) => {
      const prefix = text.slice(Math.max(0, offset - 6), offset).toUpperCase();
      return /(INNER|LEFT|RIGHT|FULL|CROSS)\s*$/.test(prefix) ? match : `\n${keyword} `;
    }
  );
  formatted = formatted.replace(/\s+AND\s+/gi, "\n  AND ");
  formatted = formatted.replace(/\s+OR\s+/gi, "\n  OR ");
  formatted = formatted.replace(/\s+ON\s+/gi, "\n  ON ");
  return `${restore(formatted)};`;
}

// Existing indexes as ordered column lists, from the "Existing indexes:"
// section plus any column marked PK in a table definition. Order matters:
// an index on (a, b) serves lookups on a, or a then b - not b alone.
function existingIndexes(schema) {
  const indexes = [];
  let inIndexSection = false;

  schema.split(/\n/).forEach((line) => {
    const trimmed = line.trim();
    if (!trimmed) {
      return;
    }

    if (/^(?:existing\s+)?indexe?s?\s*:?$/i.test(trimmed)) {
      inIndexSection = true;
      return;
    }

    const tableColumns = trimmed.match(/^([a-z_][\w.]*)\s*\(([^)]+)\)/i);
    if (tableColumns) {
      const table = tableColumns[1].split(".").pop().toLowerCase();
      const parts = tableColumns[2].split(",").map((part) => part.trim()).filter(Boolean);
      if (inIndexSection) {
        indexes.push({ table, columns: parts.map((part) => part.split(/\s+/)[0].toLowerCase()) });
      } else {
        parts
          .filter((part) => /\b(?:pk|primary(?:\s+key)?)\b/i.test(part))
          .forEach((part) => indexes.push({ table, columns: [part.split(/\s+/)[0].toLowerCase()] }));
      }
      return;
    }

    const inline = trimmed.match(/^(?:idx|index|key)\b[:\s]*([a-z_][\w]*)[\s,]+([a-z_][\w]*)/i);
    if (inline) {
      indexes.push({ table: inline[1].toLowerCase(), columns: [inline[2].toLowerCase()] });
    }
  });

  return indexes;
}

function indexCovers(indexes, table, columns) {
  const t = table.toLowerCase();
  const cols = columns.map((c) => c.toLowerCase());
  return indexes.some((index) => index.table === t && cols.every((col, i) => index.columns[i] === col));
}

// Scoring is driven only by the query text, so the same query always gets
// the same score - and pasting the optimized query back in reproduces the
// "after" score exactly. (EXPLAIN findings are reported separately: a plan
// is only true for the query it was captured from.)
// Two buckets, so the score is honest about what a fix buys: "perf" means
// the database does less work; "style" covers correctness bugs and
// readability (same plan, fewer ways to break).
const CATEGORY_LABELS = { perf: "Performance", style: "Correctness & style" };

function penalize(report, points, severity, title, body, category) {
  report.cost += points;
  report.costs[category] += points;
  if (severity === "high") {
    report.risks += 1;
  }
  report.findings.push({ severity, title, body });
  report.breakdown.push({ severity: "high", impact: -points, title: `${title} · ${CATEGORY_LABELS[category]}`, body });
}

// Tables whose every column is selected: through a star, or through an
// explicit list that names every column in the schema notes. Expanding
// SELECT * into a full list reads exactly as much data, so it scores the same.
function fullySelectedTables(statement, schemaTables) {
  const from = statement.from || [];
  const stars = findSelectStars(statement);
  const full = new Set(stars.flatMap((s) => (s.alias ? [s.alias] : from.map(fromAlias))));
  const selected = new Set(
    (statement.columns || [])
      .map((col) => col && columnInfo(col.expr))
      .filter(Boolean)
      .map((col) => `${col.alias || ""}.${col.column}`.toLowerCase())
  );
  from.forEach((entry) => {
    const alias = fromAlias(entry);
    const table = typeof entry.table === "string" && schemaTables.find((t) => t.name.toLowerCase() === entry.table.toLowerCase());
    if (!table || full.has(alias)) {
      return;
    }
    const bare = from.length === 1;
    const all = table.columns.every(
      (name) => selected.has(`${alias}.${name}`.toLowerCase()) || (bare && selected.has(`.${name}`.toLowerCase()))
    );
    if (all) {
      full.add(alias);
    }
  });
  return [...full];
}

function scoreStatement(report, statement, dialect, schemaTables) {
  const from = statement.from || [];

  if (findSelectStars(statement).length) {
    penalize(
      report,
      10,
      "high",
      "Avoid SELECT *",
      "The result's shape silently changes whenever someone adds a column, which breaks code that reads by position." +
        (schemaTables.length ? "" : " Add table definitions under Schema & Notes and the optimizer will expand it for you."),
      "style"
    );
  }

  const fullTables = statement.type === "select" ? fullySelectedTables(statement, schemaTables) : [];
  if (fullTables.length) {
    penalize(
      report,
      Math.min(15, 5 * fullTables.length),
      "medium",
      `Reads every column of ${fullTables.join(", ")}`,
      "Every column is read and sent, so there's more I/O and no index-only scans. Delete the columns your code never uses.",
      "perf"
    );
  }

  const needsWhere = (statement.type === "select" && from.length) || statement.type === "update" || statement.type === "delete";
  if (needsWhere && !statement.where) {
    penalize(report, 25, "high", "Missing WHERE filter", "With no WHERE clause the database must read every row.", "perf");
  }

  const joins = joinIssues(statement);
  const cartesian = [...joins.disconnected, ...joins.missingOn];
  if (cartesian.length) {
    penalize(
      report,
      25,
      "high",
      "Cartesian product",
      `Nothing connects ${cartesian.join(", ")} to the rest of the query, so every row is paired with every other row. ` +
        "Add the missing join condition.",
      "style"
    );
  } else if (joins.implicitJoins) {
    penalize(
      report,
      12,
      "medium",
      "Implicit comma joins",
      "Join conditions are mixed in with the filters in WHERE. Explicit JOIN ... ON is clearer and harder to break.",
      "style"
    );
  }

  const wrapped = functionWrappedPredicates(statement, dialect);
  if (wrapped.length) {
    const manual = wrapped.some((w) => !w.rewritable);
    penalize(
      report,
      Math.min(36, 18 * wrapped.length),
      "medium",
      `Function-wrapped column${wrapped.length > 1 ? "s" : ""} in a filter`,
      "Wrapping a column in a function means the database evaluates it per row and can't use a normal index on it." +
        (manual
          ? " Store the value pre-normalized, or create an expression index on exactly that function call."
          : " Date functions like this can be rewritten as a plain range."),
      "perf"
    );
  }

  if (hasNotInSubquery(statement)) {
    penalize(
      report,
      15,
      "medium",
      "NOT IN (subquery) is NULL-fragile",
      "If the subquery returns a single NULL, NOT IN returns no rows at all. NOT EXISTS is NULL-safe and plans as an anti-join. " +
        "It's only rewritten automatically when the outer column is a PK or marked NOT NULL in the schema notes.",
      "style"
    );
  }

  const ors = orIssues(statement);
  if (ors.sameColumn) {
    penalize(report, Math.min(12, 6 * ors.sameColumn), "medium", "OR chain on one column", "col = a OR col = b is an IN list in disguise. Most planners already treat it as one.", "style");
  }
  if (ors.mixed) {
    penalize(
      report,
      Math.min(20, 10 * ors.mixed),
      "medium",
      "OR across different columns",
      "OR across columns often prevents a single index from serving the filter. Consider UNION ALL of the separately indexed branches.",
      "perf"
    );
  }

  if (likeHasLeadingWildcard(statement)) {
    const fullTextAlternative = {
      postgres: "consider a trigram index (CREATE EXTENSION pg_trgm; CREATE INDEX ... USING GIN (col gin_trgm_ops))",
      mysql: "consider a FULLTEXT index instead of LIKE for substring search",
      sqlserver: "consider Full-Text Search (CREATE FULLTEXT INDEX) instead of LIKE for substring search",
      sqlite: "consider an FTS5 virtual table instead of LIKE for substring search",
    }[dialect] || "consider a full-text search index instead of LIKE for substring search";
    penalize(report, 16, "high", "Leading wildcard search", `LIKE '%value' can't use a standard b-tree index; ${fullTextAlternative}.`, "perf");
  }

  if (hasUnboundedOrderBy(statement)) {
    penalize(
      report,
      12,
      "medium",
      "Unbounded sort",
      "ORDER BY with no LIMIT sorts the entire result. If the caller only shows a page, add LIMIT (only you know the right size).",
      "perf"
    );
  }

  if (!report.findings.length) {
    report.findings.push({ severity: "good", title: "Looks reasonably efficient", body: "No anti-patterns were detected by the static analyzer." });
  }
}

function indexStatement(table, column, dialect) {
  const name = `idx_${table}_${column}`.replace(/[^\w]+/g, "_").replace(/_$/, "");
  if (dialect === "postgres") {
    return `CREATE INDEX CONCURRENTLY ${name} ON ${table} (${column}); -- run outside a transaction block`;
  }
  if (dialect === "mysql") {
    return `CREATE INDEX ${name} ON ${table} (${column}) ALGORITHM=INPLACE, LOCK=NONE; -- requires InnoDB`;
  }
  if (dialect === "sqlserver") {
    return `CREATE INDEX ${name} ON ${table} (${column}) WITH (ONLINE = ON); -- ONLINE requires Enterprise/Azure SQL`;
  }
  return `CREATE INDEX ${name} ON ${table} (${column});`;
}

// Per table: one compound index ordered equality columns first, then a single
// range column (or the ORDER BY column), which is the order a b-tree can
// actually use. Join keys and leftover filter columns get single-column
// indexes. Anything an existing index already covers is skipped.
function suggestIndexes(statement, existing, dialect) {
  const usage = classifyPredicates(statement);
  const order = orderByColumn(statement);
  const byTable = new Map();
  usage.forEach((u) => {
    const key = u.table.toLowerCase();
    if (!byTable.has(key)) {
      byTable.set(key, { table: u.table, cols: [] });
    }
    byTable.get(key).cols.push(u);
  });
  if (order && !byTable.has(order.table.toLowerCase())) {
    byTable.set(order.table.toLowerCase(), { table: order.table, cols: [] });
  }

  const suggestions = [];
  byTable.forEach(({ table, cols }, key) => {
    const eq = cols.filter((c) => c.eq).map((c) => c.column);
    const range = cols.filter((c) => c.range && !c.eq).map((c) => c.column);
    const compound = [...eq, ...range.slice(0, 1)];
    const orderHere = order && order.table.toLowerCase() === key ? order.column : null;
    if (orderHere && !range.length && !compound.includes(orderHere)) {
      compound.push(orderHere);
    }
    const covered = new Set();
    if (compound.length >= 2) {
      const cols3 = compound.slice(0, 3);
      cols3.forEach((c) => covered.add(c.toLowerCase()));
      if (!indexCovers(existing, table, cols3)) {
        const tail = cols3[cols3.length - 1];
        suggestions.push({
          severity: "good",
          title: `${table} (${cols3.join(", ")}): filter on ${cols3.slice(0, -1).join(", ")}, then range/sort on ${tail}`,
          body: indexStatement(table, cols3.join(", "), dialect),
        });
      }
    }
    const singles = cols.map((c) => c.column);
    if (orderHere && !singles.includes(orderHere)) {
      singles.push(orderHere);
    }
    singles.forEach((column) => {
      if (covered.has(column.toLowerCase()) || indexCovers(existing, table, [column])) {
        return;
      }
      const use = cols.find((c) => c.column === column);
      const role = !use ? "sort" : use.join && !use.eq && !use.range ? "join key" : "filter";
      suggestions.push({ severity: "good", title: `${table}.${column} (${role})`, body: indexStatement(table, column, dialect) });
    });
  });
  return suggestions;
}

// Line diff via longest common subsequence, so one inserted line doesn't
// mark everything after it as changed.
function buildDiff(original, optimized) {
  const a = formatComparableSql(original).split("\n").filter(Boolean);
  const b = formatComparableSql(optimized).split("\n").filter(Boolean);
  const lcs = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }
  const rows = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      rows.push({ severity: "good", marker: "=", body: a[i] });
      i += 1;
      j += 1;
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) {
      rows.push({ severity: "high", marker: "-", body: a[i] });
      i += 1;
    } else {
      rows.push({ severity: "good", marker: "+", body: b[j] });
      j += 1;
    }
  }
  a.slice(i).forEach((line) => rows.push({ severity: "high", marker: "-", body: line }));
  b.slice(j).forEach((line) => rows.push({ severity: "good", marker: "+", body: line }));

  return rows.some((row) => row.marker !== "=")
    ? rows
    : [{ severity: "good", marker: "=", body: "No text-level query changes were made." }];
}

function analyzeSql(rawSql, schema, dialect, explainText, options = {}) {
  const report = {
    findings: [],
    indexes: [],
    changes: [],
    remaining: [],
    explain: [],
    tree: [],
    breakdown: [],
    diff: [],
    history: [],
    cost: 0,
    costs: { perf: 0, style: 0 },
    risks: 0,
    original: rawSql.trim(),
    optimized: rawSql.trim(),
    parseFailed: false,
    afterScore: null,
  };

  if (!options.staticOnly) {
    if (options.explainStale) {
      report.explain.push({
        severity: "medium",
        title: "EXPLAIN plan is for a different query",
        body: "The query changed since this plan was pasted, so it isn't analyzed. Run EXPLAIN ANALYZE on the current query and paste the new plan.",
      });
    } else {
      const explainFindings = analyzeExplain(explainText);
      report.explain.push(...explainFindings.items);
      report.tree.push(...explainFindings.nodes);
    }
    if (!report.explain.length) {
      report.explain.push({
        severity: "medium",
        title: "No EXPLAIN plan pasted",
        body: "For complex queries, paste EXPLAIN ANALYZE output here to catch real scan, join, sort, and estimate problems.",
      });
    }
    report.history = readHistory();
  }

  const trimmedSql = rawSql.trim();
  if (!trimmedSql) {
    report.parseFailed = true;
    report.findings.push({ severity: "medium", title: "No query entered", body: "Paste a SELECT, UPDATE, or DELETE statement to analyze." });
    report.optimized = "No SQL query provided.";
    return report;
  }

  const parsed = parseSql(trimmedSql, dialect);
  if (!parsed.ok) {
    report.parseFailed = true;
    report.findings.push({
      severity: "medium",
      title: "Couldn't fully parse this query",
      body: `${parsed.message} Checks and rewrites are skipped until the query parses cleanly in the selected dialect.`,
    });
    return report;
  }

  if (parsed.multipleStatements) {
    report.findings.push({ severity: "medium", title: "Multiple statements detected", body: "Analyzing the first statement only." });
  }

  const schemaTables = parseSchemaTables(schema);
  const statement = parsed.statement;
  scoreStatement(report, statement, dialect, schemaTables);
  if (options.staticOnly) {
    return report;
  }

  let finalAst = statement;
  const rewrite = rewriteStatement(statement, dialect, schemaTables);
  if (rewrite.changes.length) {
    let candidate = null;
    try {
      candidate = astToSql(rewrite.ast, dialect);
    } catch {
      candidate = null;
    }
    // Never hand back SQL we can't parse ourselves.
    if (candidate && parseSql(candidate, dialect).ok) {
      report.optimized = formatSql(candidate);
      report.changes = rewrite.changes;
      finalAst = rewrite.ast;
    } else {
      report.findings.push({
        severity: "medium",
        title: "Rewrite skipped",
        body: "The rewritten query didn't re-parse cleanly in this dialect, so the original is shown unchanged.",
      });
    }
  }

  report.indexes = suggestIndexes(finalAst, existingIndexes(schema), dialect);
  const after = analyzeSql(report.optimized, schema, dialect, "", { staticOnly: true });
  report.afterScore = after.parseFailed ? null : scoreFromReport(after);
  report.afterCosts = after.parseFailed ? null : after.costs;
  report.remaining = after.findings.filter((f) => f.severity !== "good");
  report.diff = buildDiff(report.original, report.optimized);
  return report;
}

function formatComparableSql(sql) {
  if (!sql.trim()) {
    return "";
  }
  return formatSql(sql).replace(/;$/, "");
}

function parseSchemaTables(schema) {
  const tables = [];
  let inIndexSection = false;

  schema.split(/\n/).forEach((line) => {
    const trimmed = line.trim();
    if (!trimmed) {
      return;
    }
    if (/^(?:existing\s+)?indexe?s?\s*:?$/i.test(trimmed)) {
      inIndexSection = true;
      return;
    }
    if (inIndexSection) {
      return;
    }

    const match = trimmed.match(/^([a-z_][\w.]*)\s*\(([^)]+)\)/i);
    if (match) {
      const parts = match[2].split(",").map((column) => column.trim()).filter(Boolean);
      tables.push({
        name: match[1].split(".").pop(),
        columns: parts.map((part) => part.split(/\s+/)[0]),
        // Columns that can never be NULL: primary keys, or marked NOT NULL.
        notNull: parts
          .filter((part) => /\b(?:pk|primary(?:\s+key)?|not\s+null)\b/i.test(part))
          .map((part) => part.split(/\s+/)[0].toLowerCase()),
      });
    }
  });

  return tables;
}

function chooseTable(tables, intent) {
  const lowered = intent.toLowerCase();
  if (/\btotal|sum|revenue|spend|spent|amount|sales|orders?\b/.test(lowered)) {
    const factTable = tables.find((table) =>
      table.columns.some((column) => /total|amount|price|revenue|cost|created|date/.test(column))
    );
    if (factTable) {
      return factTable;
    }
  }
  return (
    tables.find((table) => lowered.includes(table.name.toLowerCase())) ||
    tables.find((table) => lowered.includes(table.name.toLowerCase().replace(/s$/, ""))) ||
    tables[0] || { name: "your_table", columns: ["id", "created_at"] }
  );
}

function matchingColumns(table, intent, fallbacks) {
  const lowered = intent.toLowerCase();
  const matches = table.columns.filter((column) => {
    const readable = column.replace(/_/g, " ").toLowerCase();
    return lowered.includes(column.toLowerCase()) || lowered.includes(readable);
  });
  return matches.length ? matches : fallbacks.filter((column) => table.columns.includes(column));
}

function buildSqlFromIntent(intent, schema, dialect) {
  const tables = parseSchemaTables(schema);
  const primary = chooseTable(tables, intent);
  const lowered = intent.toLowerCase();
  const selected = matchingColumns(primary, intent, ["id", "name", "email", "status", "created_at"]).slice(0, 5);
  const selectColumns = selected.length ? selected.map((column) => `${primary.name}.${column}`) : [`${primary.name}.*`];
  const filters = [];
  const joins = [];
  const groupColumns = [];
  const orderParts = [];
  let limit = "";

  tables
    .filter((table) => table.name !== primary.name)
    .forEach((table) => {
      const singular = table.name.replace(/s$/, "");
      const foreignKey = `${singular}_id`;
      if (primary.columns.includes(foreignKey) || table.columns.includes(`${primary.name.replace(/s$/, "")}_id`)) {
        const left = primary.columns.includes(foreignKey)
          ? `${primary.name}.${foreignKey}`
          : `${primary.name}.id`;
        const right = primary.columns.includes(foreignKey)
          ? `${table.name}.id`
          : `${table.name}.${primary.name.replace(/s$/, "")}_id`;
        if (lowered.includes(table.name.toLowerCase()) || lowered.includes(singular.toLowerCase())) {
          joins.push(`JOIN ${table.name} ON ${left} = ${right}`);
        }
      }
    });

  const yearMatch = lowered.match(/\b(20\d{2}|19\d{2})\b/);
  const dateColumn = primary.columns.find((column) => /date|created|updated|time/.test(column));
  if (yearMatch && dateColumn) {
    const nextYear = Number(yearMatch[1]) + 1;
    filters.push(`${primary.name}.${dateColumn} >= '${yearMatch[1]}-01-01'`);
    filters.push(`${primary.name}.${dateColumn} < '${nextYear}-01-01'`);
  }

  ["active", "completed", "cancelled", "pending", "paid", "failed"].forEach((status) => {
    if (lowered.includes(status) && primary.columns.includes("status")) {
      filters.push(`${primary.name}.status = '${status}'`);
    }
  });

  if (/\btotal|sum|revenue|spend|spent|amount\b/.test(lowered)) {
    const amountTable =
      [primary, ...tables].find((table) =>
        table.columns.some((column) => /total|amount|price|revenue|cost/.test(column))
      ) || primary;
    const amountColumn = amountTable.columns.find((column) => /total|amount|price|revenue|cost/.test(column)) || "amount";
    selectColumns.push(`SUM(${amountTable.name}.${amountColumn}) AS total_${amountColumn}`);
    orderParts.push(`total_${amountColumn} DESC`);
  }

  if (/\bcount|number of|how many\b/.test(lowered)) {
    selectColumns.push("COUNT(*) AS row_count");
  }

  if (/\bby customer|each customer|per customer\b/.test(lowered)) {
    const customerTable = tables.find((table) => table.name === "customers");
    if (customerTable && primary.name !== "customers") {
      if (!joins.some((join) => join.includes("customers"))) {
        joins.push(`JOIN customers ON ${primary.name}.customer_id = customers.id`);
      }
      groupColumns.push("customers.id");
      selectColumns.unshift("customers.id");
      if (customerTable.columns.includes("email")) {
        selectColumns.unshift("customers.email");
        groupColumns.push("customers.email");
      }
    }
  }

  if (/\bgroup|each|per\b/.test(lowered) && !groupColumns.length) {
    const groupColumn = primary.columns.find((column) => /status|region|category|type/.test(column));
    if (groupColumn) {
      groupColumns.push(`${primary.name}.${groupColumn}`);
    }
  }

  if (/\bnewest|latest|recent|desc|highest|top\b/.test(lowered) && !orderParts.length) {
    const orderColumn =
      primary.columns.find((column) => /created|date|time|total|amount|price/.test(column)) || primary.columns[0] || "id";
    orderParts.push(`${primary.name}.${orderColumn} DESC`);
  } else if (/\boldest|ascending|lowest\b/.test(lowered)) {
    const orderColumn = primary.columns.find((column) => /created|date|time|total|amount|price/.test(column)) || "id";
    orderParts.push(`${primary.name}.${orderColumn} ASC`);
  }

  const limitMatch = lowered.match(/\btop\s+(\d+)|\blimit\s+(\d+)|\bfirst\s+(\d+)/);
  if (limitMatch) {
    limit = dialect === "sqlserver" ? "" : `LIMIT ${limitMatch[1] || limitMatch[2] || limitMatch[3]}`;
  }

  const hasAggregate = selectColumns.some((column) => /\b(?:SUM|COUNT|AVG|MIN|MAX)\s*\(/i.test(column));
  const groupSet = new Set(groupColumns);
  const finalSelectColumns = hasAggregate
    ? selectColumns.filter((column) => /\b(?:SUM|COUNT|AVG|MIN|MAX)\s*\(/i.test(column) || groupSet.has(column))
    : selectColumns;
  const uniqueSelect = [...new Set(finalSelectColumns)];
  const sqlServerTop = dialect === "sqlserver" && limitMatch ? `TOP ${limitMatch[1] || limitMatch[2] || limitMatch[3]} ` : "";
  const lines = [
    `SELECT ${sqlServerTop}${uniqueSelect.join(", ")}`,
    `FROM ${primary.name}`,
    ...joins,
  ];
  if (filters.length) {
    lines.push(`WHERE ${filters.join("\n  AND ")}`);
  }
  if (groupColumns.length) {
    lines.push(`GROUP BY ${[...new Set(groupColumns)].join(", ")}`);
  }
  if (orderParts.length) {
    lines.push(`ORDER BY ${orderParts.join(", ")}`);
  }
  if (limit) {
    lines.push(limit);
  }

  return `${lines.join("\n")};`;
}

function analyzeExplain(planText) {
  const text = planText.trim();
  const result = { items: [], nodes: [], breakdown: [], cost: 0, risks: 0 };
  if (!text) {
    return result;
  }

  const checks = [
    {
      pattern: /\b(seq scan|table scan|full table scan)\b/i,
      severity: "high",
      cost: 18,
      title: "Sequential or full table scan",
      body: "A large table scan is often the biggest bottleneck. Check filters and indexes for the scanned table.",
    },
    {
      pattern: /\bnested loop\b/i,
      severity: "medium",
      cost: 10,
      title: "Nested loop join",
      body: "Nested loops are fine for small inputs, but expensive when the outer side has many rows.",
    },
    {
      pattern: /\b(?:external merge|disk|temp)\b/i,
      severity: "high",
      cost: 16,
      title: "Sort or hash spilled to disk",
      body: "Disk spill usually means the query needs less data before sorting/hash work, better indexes, or more work memory.",
    },
    {
      pattern: /\b(?:filesort|temporary)\b/i,
      severity: "medium",
      cost: 10,
      title: "Temporary sort work",
      body: "The database is doing extra sort or temp-table work. An index matching filters and ORDER BY may help.",
    },
    {
      pattern: /\b(?:hash join|hash aggregate)\b/i,
      severity: "medium",
      cost: 6,
      title: "Hash operation",
      body: "Hash joins and aggregates can be healthy, but watch memory use and row counts on complex queries.",
    },
    {
      pattern: /\brows removed by filter\b/i,
      severity: "medium",
      cost: 8,
      title: "Many rows filtered late",
      body: "Rows are being read before being discarded. Try moving selective filters earlier or indexing them.",
    },
  ];

  checks.forEach((check) => {
    if (check.pattern.test(text)) {
      result.items.push({
        severity: check.severity,
        title: check.title,
        body: check.body,
      });
      result.cost += check.cost;
      result.risks += check.severity === "high" ? 1 : 0;
      result.breakdown.push({
        severity: check.severity,
        impact: -check.cost,
        title: check.title,
        body: check.body,
      });
    }
  });

  result.nodes = parseExplainNodes(text);

  const costMatches = [...text.matchAll(/cost=(\d+(?:\.\d+)?)\.\.(\d+(?:\.\d+)?)/gi)];
  if (costMatches.length) {
    const highestCost = Math.max(...costMatches.map((match) => Number(match[2])));
    if (highestCost > 10000) {
      result.items.push({
        severity: "high",
        title: "High estimated plan cost",
        body: `The highest estimated cost is ${Math.round(highestCost).toLocaleString()}. Focus on the node with that cost first.`,
      });
      result.cost += 14;
      result.risks += 1;
      result.breakdown.push({
        severity: "high",
        impact: -14,
        title: "High plan cost",
        body: "A high-cost plan branch deserves first inspection.",
      });
    }
  }

  const actualMatches = [...text.matchAll(/actual time=(\d+(?:\.\d+)?)\.\.(\d+(?:\.\d+)?)/gi)];
  if (actualMatches.length) {
    const slowest = Math.max(...actualMatches.map((match) => Number(match[2])));
    if (slowest > 1000) {
      result.items.push({
        severity: "high",
        title: "Slow actual runtime node",
        body: `One plan node reports about ${Math.round(slowest).toLocaleString()} ms. Tune that branch of the plan first.`,
      });
      result.cost += 14;
      result.risks += 1;
      result.breakdown.push({
        severity: "high",
        impact: -14,
        title: "Slow runtime node",
        body: "Actual runtime points to the branch users are waiting on.",
      });
    }
  }

  const estimateMatches = [...text.matchAll(/rows=(\d+)[^\n]*actual[^\n]*rows=(\d+)/gi)];
  const badEstimate = estimateMatches.some((match) => {
    const estimated = Number(match[1]);
    const actual = Number(match[2]);
    return estimated > 0 && actual > 0 && Math.max(estimated, actual) / Math.min(estimated, actual) >= 10;
  });
  if (badEstimate) {
    result.items.push({
      severity: "medium",
      title: "Row estimate mismatch",
      body: "The planner expected very different row counts than it got. Refresh statistics or add better constraints/indexes.",
    });
    result.cost += 10;
    result.breakdown.push({
      severity: "medium",
      impact: -10,
      title: "Bad row estimate",
      body: "Bad estimates often lead the planner to choose the wrong join or scan strategy.",
    });
  }

  if (!result.items.length) {
    result.items.push({
      severity: "good",
      title: "No obvious EXPLAIN red flags",
      body: "The pasted plan did not match the main scan, join, spill, or estimate warning patterns.",
    });
  }

  return result;
}

function parseExplainNodes(text) {
  const lines = text.split("\n").filter((line) => /(?:->)?\s*[A-Za-z].*(cost=|actual time=)/.test(line));
  return lines.slice(0, 24).map((line) => {
    const indent = line.match(/^\s*/)[0].length;
    const cleaned = line.replace(/^\s*->\s*/, "").trim();
    const cost = cleaned.match(/cost=(\d+(?:\.\d+)?)\.\.(\d+(?:\.\d+)?)/i);
    const actual = cleaned.match(/actual time=(\d+(?:\.\d+)?)\.\.(\d+(?:\.\d+)?)/i);
    const rows = cleaned.match(/rows=(\d+)/i);
    let severity = "good";
    if (/\b(?:seq scan|full table scan|external merge|disk)\b/i.test(cleaned)) {
      severity = "high";
    } else if (/\b(?:nested loop|sort|hash)\b/i.test(cleaned)) {
      severity = "medium";
    }

    return {
      severity,
      title: cleaned.replace(/\s*\(.*/, ""),
      body: cleaned,
      indent,
      cost: cost ? Number(cost[2]) : null,
      actual: actual ? Number(actual[2]) : null,
      rows: rows ? Number(rows[1]) : null,
    };
  });
}

function scoreFromReport(report) {
  return Math.max(5, Math.min(100, 100 - report.cost));
}

function scoreClass(score) {
  return score > 78 ? "good" : score > 55 ? "warn" : "bad";
}

function renderReport(report) {
  optimizedOutput.textContent = report.optimized;
  if (report.parseFailed) {
    scoreValue.textContent = "--";
    scoreRing.style.setProperty("--score", "0%");
    scoreRing.classList.remove("good", "warn", "bad");
    scoreRing.classList.add("bad");
    scoreTitle.textContent = "Couldn't analyze";
    scoreText.textContent = "This query didn't parse cleanly, so checks and rewrites were skipped. See the Findings tab for details.";
    costMetric.textContent = "--";
    riskMetric.textContent = "--";
    indexMetric.textContent = "--";
    afterScoreBadge.hidden = true;
    renderTab();
    return;
  }

  const score = scoreFromReport(report);
  const after = report.afterScore;
  const improved = after !== null && after > score;
  scoreValue.textContent = score;
  scoreRing.style.setProperty("--score", `${score}%`);
  scoreRing.classList.remove("good", "warn", "bad");
  scoreRing.classList.add(scoreClass(score));
  scoreTitle.textContent = score > 78 ? "Healthy shape" : score > 55 ? "Worth tuning" : "Needs attention";
  const gain = (key) => report.costs[key] - (report.afterCosts ? report.afterCosts[key] : report.costs[key]);
  scoreText.textContent = improved
    ? `${report.changes.length} automatic fix${report.changes.length === 1 ? "" : "es"} take this query from ${score} to ${after}: ` +
      `+${gain("perf")} performance, +${gain("style")} correctness & style. See "What changed".`
    : score > 78
      ? "Clean baseline. Validate with EXPLAIN ANALYZE and real table statistics."
      : "Found patterns that increase scans, sorts, or unnecessary reads. See Findings.";
  costMetric.textContent = report.cost;
  riskMetric.textContent = report.risks;
  indexMetric.textContent = report.indexes.length;

  afterScoreBadge.hidden = !improved;
  if (improved) {
    afterScoreBadge.className = `after-score ${scoreClass(after)}`;
    afterScoreBadge.textContent = `${score} → ${after}`;
  }
  useOptimizedButton.disabled = !report.changes.length;
  renderTab();
}

function renderTab() {
  const list = lastReport?.[activeTab] || [];
  tabContent.innerHTML = "";

  if (activeTab === "tree") {
    renderTree(list);
    return;
  }

  if (activeTab === "diff") {
    renderDiff(list);
    return;
  }

  if (activeTab === "breakdown") {
    renderBreakdown(list);
    return;
  }

  if (activeTab === "history") {
    renderHistory(readHistory());
    return;
  }

  if (activeTab === "changes") {
    renderChanges(lastReport);
    return;
  }

  list.forEach((item) => {
    const row = document.createElement("article");
    row.className = "finding";
    row.innerHTML = `
      <span class="severity ${item.severity}" aria-hidden="true"></span>
      <div>
        <strong></strong>
        <p></p>
      </div>
    `;
    row.querySelector("strong").textContent = item.title;
    row.querySelector("p").textContent = item.body;
    tabContent.append(row);
  });
}

function codeBlock(label, text, className) {
  const block = document.createElement("div");
  block.className = `change-code ${className}`;
  block.innerHTML = "<span></span><code></code>";
  block.querySelector("span").textContent = label;
  block.querySelector("code").textContent = text;
  return block;
}

function sectionHeading(text) {
  const heading = document.createElement("h3");
  heading.className = "changes-heading";
  heading.textContent = text;
  return heading;
}

function renderChanges(report) {
  const wrapper = document.createElement("div");
  wrapper.className = "changes-list";
  if (!report || report.parseFailed) {
    wrapper.append(emptyState("Nothing to rewrite yet", "Enter a query that parses in the selected dialect."));
    tabContent.append(wrapper);
    return;
  }

  if (!report.changes.length) {
    wrapper.append(
      emptyState("No automatic rewrites", "None of the safe rewrite rules applied to this query. Anything worth fixing by hand is listed below.")
    );
  }

  report.changes.forEach((change, index) => {
    const card = document.createElement("article");
    card.className = "change-card";
    card.innerHTML = `
      <div class="change-head"><span class="change-step"></span><strong></strong></div>
      <p class="change-why"></p>
      <div class="change-pair"></div>
      <p class="change-caveat"></p>
    `;
    card.querySelector(".change-step").textContent = index + 1;
    card.querySelector("strong").textContent = change.title;
    card.querySelector(".change-why").textContent = change.why;
    const pair = card.querySelector(".change-pair");
    pair.append(codeBlock("Before", change.before, "before"), codeBlock("After", change.after, "after"));
    card.querySelector(".change-caveat").textContent = change.caveat;
    wrapper.append(card);
  });

  wrapper.append(sectionHeading(report.remaining.length ? "Still worth doing by hand" : "Nothing left to fix by hand"));
  if (!report.remaining.length) {
    wrapper.append(emptyState("Clean", "The rewritten query passes every static check. Confirm with EXPLAIN ANALYZE on real data.", "good"));
  }
  report.remaining.forEach((item) => wrapper.append(emptyState(item.title, item.body, item.severity)));

  tabContent.append(wrapper);
}

function renderTree(nodes) {
  const wrapper = document.createElement("div");
  wrapper.className = "tree-list";
  if (!nodes.length) {
    wrapper.append(emptyState("No EXPLAIN tree yet", "Paste an EXPLAIN plan and click Analyze."));
  }

  nodes.forEach((node) => {
    const item = document.createElement("article");
    item.className = `tree-node ${node.severity}`;
    item.style.marginLeft = `${Math.min(48, node.indent * 2)}px`;
    item.innerHTML = `
      <strong></strong>
      <span class="tree-meta"></span>
      <code></code>
    `;
    item.querySelector("strong").textContent = node.title;
    item.querySelector(".tree-meta").textContent = [
      node.cost === null ? "" : `cost ${Math.round(node.cost).toLocaleString()}`,
      node.actual === null ? "" : `actual ${Math.round(node.actual).toLocaleString()} ms`,
      node.rows === null ? "" : `${node.rows.toLocaleString()} rows`,
    ].filter(Boolean).join(" · ");
    item.querySelector("code").textContent = node.body;
    wrapper.append(item);
  });

  tabContent.append(wrapper);
}

function renderDiff(rows) {
  const wrapper = document.createElement("div");
  wrapper.className = "diff-view";
  rows.forEach((row) => {
    const item = document.createElement("div");
    const className = row.marker === "+" ? "added" : row.marker === "-" ? "removed" : "";
    item.className = `diff-row ${className}`;
    item.innerHTML = "<span></span><code></code>";
    item.querySelector("span").textContent = row.marker;
    item.querySelector("code").textContent = row.body;
    wrapper.append(item);
  });
  tabContent.append(wrapper);
}

function renderBreakdown(items) {
  const wrapper = document.createElement("div");
  wrapper.className = "score-breakdown";
  if (!items.length) {
    wrapper.append(emptyState("No penalties found", "The score is currently driven by baseline cost and validation reminders."));
  }

  items.forEach((item) => {
    const row = document.createElement("article");
    row.className = `breakdown-row ${item.impact > 0 ? "good" : ""}`;
    row.innerHTML = `
      <strong></strong>
      <div>
        <strong></strong>
        <p></p>
      </div>
    `;
    row.children[0].textContent = `${item.impact > 0 ? "+" : ""}${item.impact}`;
    row.querySelector("div strong").textContent = item.title;
    row.querySelector("p").textContent = item.body;
    wrapper.append(row);
  });

  tabContent.append(wrapper);
}

function renderHistory(history) {
  const wrapper = document.createElement("div");
  wrapper.className = "history-list";
  if (!history.length) {
    wrapper.append(emptyState("No saved runs", "Click Save after optimizing to keep a local history of attempts."));
  }

  history.forEach((entry, index) => {
    const item = document.createElement("article");
    item.className = "history-item";
    item.innerHTML = `
      <strong></strong>
      <span class="history-meta"></span>
      <div class="history-actions">
        <button type="button" data-load-history="${index}">Load</button>
        <button type="button" data-delete-history="${index}">Delete</button>
      </div>
    `;
    item.querySelector("strong").textContent = entry.title;
    item.querySelector(".history-meta").textContent = `${entry.dialect} · score ${entry.score} · ${entry.savedAt}`;
    wrapper.append(item);
  });

  tabContent.append(wrapper);
}

function emptyState(title, body, severity = "medium") {
  const row = document.createElement("article");
  row.className = "finding";
  row.innerHTML = `
    <span class="severity ${severity}" aria-hidden="true"></span>
    <div>
      <strong></strong>
      <p></p>
    </div>
  `;
  row.querySelector("strong").textContent = title;
  row.querySelector("p").textContent = body;
  return row;
}

// A pasted plan only describes the query it was captured from. Remember
// which query that was, and stop analyzing the plan once the query changes.
let explainSqlSnapshot = null;

function explainIsStale() {
  return !!explainInput.value.trim() && explainSqlSnapshot !== null && normalizeWhitespace(sqlInput.value) !== explainSqlSnapshot;
}

function runOptimizer() {
  lastReport = analyzeSql(sqlInput.value, schemaInput.value, dialectInput.value, explainInput.value, {
    explainStale: explainIsStale(),
  });
  renderReport(lastReport);
}

function loadSample() {
  dialectInput.value = "postgres";
  sqlInput.value = sampleSql;
  schemaInput.value = sampleSchema;
  intentInput.value = sampleIntent;
  explainInput.value = sampleExplain;
  explainSqlSnapshot = normalizeWhitespace(sampleSql);
  activeTab = "changes";
  tabs.forEach((item) => item.classList.toggle("active", item.dataset.tab === activeTab));
  updateStats();
  runOptimizer();
}

function readHistory() {
  try {
    return JSON.parse(localStorage.getItem(historyKey) || "[]");
  } catch {
    return [];
  }
}

function writeHistory(history) {
  localStorage.setItem(historyKey, JSON.stringify(history.slice(0, 12)));
}

function saveCurrentRun() {
  if (!lastReport) {
    runOptimizer();
  }

  const history = readHistory();
  const firstLine = normalizeWhitespace(sqlInput.value).slice(0, 72) || "Untitled query";
  history.unshift({
    title: firstLine,
    savedAt: new Date().toLocaleString(),
    dialect: dialectInput.value,
    score: scoreFromReport(lastReport),
    sql: sqlInput.value,
    schema: schemaInput.value,
    intent: intentInput.value,
    explain: explainInput.value,
  });
  writeHistory(history);
  lastReport.history = readHistory();
  activeTab = "history";
  tabs.forEach((item) => item.classList.toggle("active", item.dataset.tab === activeTab));
  renderTab();
}

function loadHistoryEntry(index) {
  const entry = readHistory()[index];
  if (!entry) {
    return;
  }
  dialectInput.value = entry.dialect || "postgres";
  sqlInput.value = entry.sql || "";
  schemaInput.value = entry.schema || "";
  intentInput.value = entry.intent || "";
  explainInput.value = entry.explain || "";
  updateStats();
  runOptimizer();
}

function deleteHistoryEntry(index) {
  const history = readHistory();
  history.splice(index, 1);
  writeHistory(history);
  if (lastReport) {
    lastReport.history = readHistory();
  }
  renderTab();
}

sampleButton.addEventListener("click", loadSample);

optimizeButton.addEventListener("click", runOptimizer);
explainInput.addEventListener("input", () => {
  explainSqlSnapshot = normalizeWhitespace(sqlInput.value);
});

useOptimizedButton.addEventListener("click", () => {
  if (!lastReport || !lastReport.changes.length) {
    return;
  }
  sqlInput.value = lastReport.optimized;
  updateStats();
  runOptimizer();
});
dialectInput.addEventListener("change", runOptimizer);
saveRunButton.addEventListener("click", saveCurrentRun);

buildQueryButton.addEventListener("click", () => {
  sqlInput.value = buildSqlFromIntent(intentInput.value, schemaInput.value, dialectInput.value);
  updateStats();
  runOptimizer();
});

analyzeExplainButton.addEventListener("click", runOptimizer);

copyButton.addEventListener("click", async () => {
  const text = optimizedOutput.textContent;
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
    } else {
      const helper = document.createElement("textarea");
      helper.value = text;
      helper.setAttribute("readonly", "");
      helper.style.position = "fixed";
      helper.style.opacity = "0";
      document.body.append(helper);
      helper.select();
      document.execCommand("copy");
      helper.remove();
    }
    copyButton.textContent = "Copied";
  } catch {
    copyButton.textContent = "Copy failed";
  }

  window.setTimeout(() => {
    copyButton.innerHTML =
      '<span class="icon" aria-hidden="true"><svg viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg"><rect x="5.5" y="5.5" width="8" height="8" rx="1.3" stroke="currentColor" stroke-width="1.3"/><path d="M3.5 10.2V3.8A1.3 1.3 0 0 1 4.8 2.5h6.4" stroke="currentColor" stroke-width="1.3"/></svg></span> Copy';
  }, 1200);
});

tabs.forEach((tab) => {
  tab.addEventListener("click", () => {
    tabs.forEach((item) => item.classList.remove("active"));
    tab.classList.add("active");
    activeTab = tab.dataset.tab;
    renderTab();
  });
});

tabContent.addEventListener("click", (event) => {
  const loadButton = event.target.closest("[data-load-history]");
  const deleteButton = event.target.closest("[data-delete-history]");
  if (loadButton) {
    loadHistoryEntry(Number(loadButton.dataset.loadHistory));
  }
  if (deleteButton) {
    deleteHistoryEntry(Number(deleteButton.dataset.deleteHistory));
  }
});

sqlInput.addEventListener("input", updateStats);

loadSample();
