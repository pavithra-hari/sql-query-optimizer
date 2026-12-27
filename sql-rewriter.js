/*
 * Semantics-preserving rewrites applied to a clone of the parsed AST. Every
 * rule records what it changed and why, so the UI can explain the rewrite
 * step by step. Rules bail out (leave the query alone) whenever they can't
 * be sure the result means the same thing.
 *
 * Pure logic: depends only on sql-parser.js helpers.
 */

function cloneAst(node) {
  return JSON.parse(JSON.stringify(node, (key, value) => (key === "loc" ? undefined : value)));
}

// Depth-first expression mapper: `fn(node, parent)` returns a replacement
// node, or the same node to keep descending.
function mapExpr(node, fn, parent = null) {
  if (!node || typeof node !== "object") {
    return node;
  }
  if (Array.isArray(node)) {
    return node.map((child) => mapExpr(child, fn, parent));
  }
  const replaced = fn(node, parent);
  if (replaced !== node) {
    return replaced;
  }
  Object.keys(node).forEach((key) => {
    if (key !== "loc") {
      node[key] = mapExpr(node[key], fn, node);
    }
  });
  return node;
}

function mapFilters(ast, fn) {
  if (ast.where) {
    ast.where = mapExpr(ast.where, fn);
  }
  if (ast.having) {
    ast.having = mapExpr(ast.having, fn);
  }
  (ast.from || []).forEach((entry) => {
    if (entry.on) {
      entry.on = mapExpr(entry.on, fn);
    }
  });
}

function columnText(col) {
  return col.alias ? `${col.alias}.${col.column}` : col.column;
}

function fromEntryText(entry) {
  const table = entry.db ? `${entry.db}.${entry.table}` : entry.table;
  return entry.as ? `${table} ${entry.as}` : table;
}

// FROM a, b, c WHERE a.x = b.y AND ... -> FROM a INNER JOIN b ON a.x = b.y ...
// Only applied when every comma-joined table can be given an ON clause from
// WHERE, so we never emit a mix of commas and JOINs (which some engines
// parse with different precedence).
function rewriteCommaJoins(ast, dialect, changes) {
  const from = ast.from || [];
  if (from.length < 2 || !from.slice(1).some((entry) => !entry.join)) {
    return;
  }
  let conjuncts = splitAnd(ast.where);
  const seen = new Set([fromAlias(from[0])]);
  const plan = [];
  for (let i = 1; i < from.length; i += 1) {
    const entry = from[i];
    const alias = fromAlias(entry);
    if (!entry.join) {
      const links = conjuncts.filter((c) => linksAlias(c, alias, seen));
      if (!links.length) {
        return;
      }
      conjuncts = conjuncts.filter((c) => !links.includes(c));
      plan.push({ entry, links });
    }
    seen.add(alias);
  }

  const before = `FROM ${from.map(fromEntryText).join(", ")}`;
  plan.forEach(({ entry, links }) => {
    entry.join = "INNER JOIN";
    entry.on = joinAnd(links);
  });
  ast.where = joinAnd(conjuncts);
  const after = [
    `FROM ${fromEntryText(from[0])}`,
    ...from.slice(1).map((entry) => `${entry.join} ${fromEntryText(entry)} ON ${exprToSql(entry.on, dialect)}`),
  ].join("\n");

  changes.push({
    title: "Comma joins → explicit INNER JOINs",
    why:
      "The join conditions were mixed in with the filters in WHERE. Moving each one into its own JOIN ... ON makes " +
      "the query's shape obvious, and means a forgotten condition can't silently turn into a Cartesian product " +
      "(every row times every row).",
    before,
    after,
    caveat: "Same rows, same plan: databases treat both forms identically. This one is about correctness and readability.",
  });
}

function dateRangeFor(node, dialect) {
  if (node.type !== "binary_expr" || node.operator !== "=") {
    return null;
  }
  for (const [fnSide, valueSide] of [[node.left, node.right], [node.right, node.left]]) {
    const yearCol = yearFunctionColumn(fnSide, dialect);
    const year = yearCol && extractYearLiteral(valueSide);
    if (yearCol && year) {
      return { col: yearCol, start: `${year}-01-01`, end: `${year + 1}-01-01` };
    }
    const dateCol = dateFunctionColumn(fnSide, dialect);
    if (dateCol && valueSide && valueSide.type === "single_quote_string" && /^\d{4}-\d{2}-\d{2}$/.test(valueSide.value)) {
      const next = new Date(`${valueSide.value}T00:00:00Z`);
      if (Number.isNaN(next.getTime())) {
        continue;
      }
      next.setUTCDate(next.getUTCDate() + 1);
      return { col: dateCol, start: valueSide.value, end: next.toISOString().slice(0, 10) };
    }
  }
  return null;
}

// YEAR(col) = 2025 / EXTRACT(YEAR FROM col) = 2025 / DATE(col) = '...'
// -> col >= start AND col < end
function rewriteDateFunctions(ast, dialect, changes) {
  mapFilters(ast, (node, parent) => {
    const range = dateRangeFor(node, dialect);
    if (!range) {
      return node;
    }
    const col = columnText(range.col);
    // SQL Server can read 'YYYY-MM-DD' as year-day-month on a datetime column
    // under some language settings; 'YYYYMMDD' is unambiguous everywhere.
    const literal = (date) => (dialect === "sqlserver" ? date.replace(/-/g, "") : date);
    const replacement = parseExpr(`${col} >= '${literal(range.start)}' AND ${col} < '${literal(range.end)}'`, dialect);
    // Inside an OR (or anything but an AND chain) the new AND needs
    // parentheses to read unambiguously.
    replacement.parentheses = !!parent && (parent.operator !== "AND" || !!node.parentheses);
    changes.push({
      title: "Date function → sargable date range",
      why:
        `Wrapping ${col} in a function forces the database to compute it for every row, and it can't use an index on ` +
        `${col}. A plain range on the raw column returns exactly the same rows and lets an index seek straight to them.`,
      before: exprToSql(node, dialect),
      after: exprToSql({ ...replacement, parentheses: false }, dialect),
      caveat: `Assumes ${col} is a date or timestamp column.`,
    });
    return replacement;
  });
}

// x NOT IN (SELECT y FROM t WHERE w) -> NOT EXISTS (SELECT 1 FROM t WHERE w AND t.y = x)
function rewriteNotIn(ast, dialect, changes, schemaTables) {
  const outerAliases = new Set((ast.from || []).map(fromAlias));
  const outerTables = new Map((ast.from || []).map((entry) => [fromAlias(entry), entry.table]));
  const singleOuter = (ast.from || []).length === 1 ? fromAlias(ast.from[0]) : null;

  mapFilters(ast, (node) => {
    if (node.type !== "binary_expr" || node.operator !== "NOT IN") {
      return node;
    }
    const sub = subqueryOf(node.right);
    if (
      !sub ||
      sub.type !== "select" ||
      sub._next ||
      sub.groupby ||
      sub.having ||
      (sub.limit && sub.limit.value && sub.limit.value.length) ||
      !sub.from ||
      sub.from.length !== 1 ||
      typeof sub.from[0].table !== "string" ||
      !sub.columns ||
      sub.columns.length !== 1
    ) {
      return node;
    }
    const inner = columnInfo(sub.columns[0].expr);
    const entry = sub.from[0];
    const innerAlias = fromAlias(entry);
    if (!inner || (inner.alias && inner.alias !== innerAlias) || outerAliases.has(innerAlias)) {
      return node;
    }
    // The outer side must be unambiguous once it moves inside the subquery,
    // where an unqualified name would resolve to the inner table first.
    const outer = columnInfo(node.left);
    if (!outer || (!outer.alias && !singleOuter)) {
      return node;
    }
    // NOT IN and NOT EXISTS also disagree when the outer value is NULL (NOT IN
    // drops the row, NOT EXISTS keeps it). Only rewrite when the schema notes
    // prove the outer column can't be NULL (a PK or NOT NULL column).
    const outerAlias = outer.alias || singleOuter;
    const outerTable = outerTables.get(outerAlias);
    const outerSchema = typeof outerTable === "string" && schemaTables.find((t) => t.name.toLowerCase() === outerTable.toLowerCase());
    if (!outerSchema || !outerSchema.notNull.includes(outer.column.toLowerCase())) {
      return node;
    }
    const outerText = columnText({ alias: outerAlias, column: outer.column });
    const innerWhere = sub.where ? `(${exprToSql(sub.where, dialect)}) AND ` : "";
    const text =
      `NOT EXISTS (SELECT 1 FROM ${fromEntryText(entry)} ` +
      `WHERE ${innerWhere}${innerAlias}.${inner.column} = ${outerText})`;
    const replacement = parseExpr(text, dialect);
    changes.push({
      title: "NOT IN (subquery) → NOT EXISTS",
      why:
        "If the subquery ever returns a NULL, NOT IN quietly returns no rows at all, a classic silent bug. NOT EXISTS " +
        "has the NULL-safe meaning you almost always want, and the planner can run it as an anti-join that stops at " +
        "the first match instead of comparing against the whole list.",
      before: exprToSql(node, dialect),
      after: text,
      caveat:
        `Rewritten only because ${outerTable}.${outer.column} can't be NULL (per your schema notes). Results then differ ` +
        `only if ${entry.table}.${inner.column} contains NULLs, where the original wrongly returned nothing.`,
    });
    return replacement;
  });
}

// col = 'a' OR col = 'b' -> col IN ('a', 'b')
function rewriteOrChains(ast, dialect, changes) {
  mapFilters(ast, (node) => {
    if (node.type !== "binary_expr" || node.operator !== "OR") {
      return node;
    }
    const chain = sameColumnEqualityChain(node);
    if (!chain) {
      return node;
    }
    const text = `${exprToSql(chain.column, dialect)} IN (${chain.values.map((v) => exprToSql(v, dialect)).join(", ")})`;
    changes.push({
      title: "OR chain → IN list",
      why:
        "Several ORs on the same column are one condition in disguise. An IN list says that directly and is easier " +
        "to extend without misplacing parentheses.",
      before: exprToSql({ ...node, parentheses: false }, dialect),
      after: text,
      caveat: "Identical results, and usually the same plan: most planners already treat this OR chain as an IN list.",
    });
    return parseExpr(text, dialect);
  });
}

// SELECT * / SELECT o.* -> explicit columns from the schema notes. Join keys
// that an INNER JOIN guarantees are equal to a column already in the list
// are dropped, since they'd just repeat the same value.
function expandSelectStar(ast, dialect, schemaTables, changes) {
  const stars = findSelectStars(ast);
  if (!stars.length || !schemaTables.length) {
    return;
  }
  const from = ast.from || [];
  const schemaByName = new Map(schemaTables.map((t) => [t.name.toLowerCase(), t]));
  const expanded = [];
  for (const col of ast.columns) {
    const star = stars.find((s) => ast.columns[s.index] === col);
    if (!star) {
      expanded.push({ node: col });
      continue;
    }
    const targets = star.alias ? from.filter((entry) => fromAlias(entry) === star.alias) : from;
    for (const entry of targets) {
      const table = typeof entry.table === "string" && schemaByName.get(entry.table.toLowerCase());
      if (!table) {
        return;
      }
      // One un-aliased table: bare names read naturally (SELECT id, status FROM orders).
      const qualifier = from.length === 1 && !entry.as ? "" : `${fromAlias(entry)}.`;
      table.columns.forEach((name) => expanded.push({ text: `${qualifier}${name}` }));
    }
  }

  const listed = new Set(expanded.filter((c) => c.text).map((c) => c.text.toLowerCase()));
  const dropped = [];
  from.forEach((entry, i) => {
    if (i === 0 || !/^(inner\s+)?join$/i.test((entry.join || "").trim())) {
      return;
    }
    const alias = fromAlias(entry);
    splitAnd(entry.on).forEach((c) => {
      if (c.type !== "binary_expr" || c.operator !== "=") {
        return;
      }
      const l = columnInfo(c.left);
      const r = columnInfo(c.right);
      if (!l || !r) {
        return;
      }
      const [mine, theirs] = l.alias === alias ? [l, r] : r.alias === alias ? [r, l] : [null, null];
      if (mine && theirs.alias !== alias && listed.has(columnText(theirs).toLowerCase())) {
        dropped.push({ drop: columnText(mine).toLowerCase(), equals: columnText(theirs) });
      }
    });
  });
  const dropSet = new Set(dropped.map((d) => d.drop));
  const finalCols = expanded.filter((c) => !(c.text && dropSet.has(c.text.toLowerCase())));
  const parsed = parseColumns(finalCols.filter((c) => c.text).map((c) => c.text), dialect);
  let p = 0;
  ast.columns = finalCols.map((c) => (c.text ? parsed[p++] : c.node));

  const droppedNote = dropped.length
    ? ` Left out ${dropped.map((d) => d.drop).join(" and ")}: the join guarantees ${dropped.length === 1 ? "it equals" : "they equal"} ` +
      `${dropped.map((d) => d.equals).join(" and ")}, which ${dropped.length === 1 ? "is" : "are"} already in the list.`
    : "";
  changes.push({
    title: "SELECT * → explicit column list",
    why:
      "SELECT * silently changes the result's shape whenever someone adds a column, which breaks code that reads " +
      `columns by position. An explicit list, expanded from your schema notes, fixes that.${droppedNote}`,
    before: "SELECT *",
    after: `SELECT ${finalCols.filter((c) => c.text).map((c) => c.text).join(", ")}`,
    caveat:
      "Mostly not a speedup: the same data is still read. The performance win comes from deleting the columns your " +
      "code never uses, and the score only credits that once you do.",
  });
}

function rewriteStatement(statement, dialect, schemaTables) {
  const ast = cloneAst(statement);
  const changes = [];
  const rules = [rewriteDateFunctions, rewriteNotIn, rewriteOrChains];
  if (ast.type === "select") {
    rules.unshift(rewriteCommaJoins);
  }
  rules.forEach((rule) => rule(ast, dialect, changes, schemaTables));
  if (ast.type === "select") {
    // Last, so it sees the final JOIN ... ON clauses.
    expandSelectStar(ast, dialect, schemaTables, changes);
  }
  return { ast, changes };
}
