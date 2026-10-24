/*
 * SQL -> AST parsing wrapper around node-sql-parser (loaded globally via the
 * CDN <script> tag before this file). Pure logic only: never touches
 * document/localStorage, so it can be tested standalone.
 */

const DIALECT_MAP = {
  postgres: "postgresql",
  mysql: "mysql",
  sqlserver: "transactsql",
  sqlite: "sqlite",
};

let parserInstance = null;
function getParser() {
  if (!parserInstance) {
    parserInstance = new Parser();
  }
  return parserInstance;
}

function parseSql(sql, dialect) {
  const database = DIALECT_MAP[dialect] || "postgresql";
  try {
    const ast = getParser().astify(sql, { database, parseOptions: { includeLocations: true } });
    const statements = Array.isArray(ast) ? ast : [ast];
    return { ok: true, statement: statements[0], multipleStatements: statements.length > 1 };
  } catch (e) {
    const loc = e && e.location && e.location.start;
    const where = loc ? ` near line ${loc.line}, column ${loc.column}` : "";
    return { ok: false, message: `Syntax issue${where}.` };
  }
}

// Unwraps the library's inconsistent column_ref.table/column shapes: a flat
// string in most dialects/positions, or {type:"default", value} / {expr:{value}}
// elsewhere (confirmed empirically to differ even within the same statement).
function refName(x) {
  if (x == null) {
    return null;
  }
  if (typeof x === "string") {
    return x;
  }
  if (typeof x === "object") {
    if ("value" in x) {
      return x.value;
    }
    if (x.expr && typeof x.expr === "object" && "value" in x.expr) {
      return x.expr.value;
    }
  }
  return null;
}

function collectTableAliases(statement) {
  const aliases = new Map();
  (statement.from || []).forEach((entry) => {
    if (entry && typeof entry.table === "string") {
      const alias = entry.as || entry.table;
      aliases.set(alias, entry.table);
    }
  });
  return aliases;
}

function walkNodes(node, visit) {
  if (node == null || typeof node !== "object") {
    return;
  }
  if (Array.isArray(node)) {
    node.forEach((child) => walkNodes(child, visit));
    return;
  }
  visit(node);
  Object.keys(node).forEach((key) => {
    if (key !== "loc") {
      walkNodes(node[key], visit);
    }
  });
}

// Replaces detectColumns: every alias.column reference anywhere in the
// statement (SELECT list, WHERE, JOIN conditions, GROUP BY, ORDER BY, ...).
function collectAllColumnRefs(statement) {
  const aliasMap = collectTableAliases(statement);
  const refs = [];
  walkNodes(statement, (node) => {
    if (node.type !== "column_ref") {
      return;
    }
    const alias = refName(node.table);
    const column = refName(node.column);
    if (!column || column === "*") {
      return;
    }
    const table = (alias && aliasMap.get(alias)) || alias;
    refs.push({ alias, table, column });
  });
  return refs;
}

// Replaces filterClauses + appearsInFilter: which alias.column / bare-column
// references appear in a genuine filter position (WHERE, JOIN ON, HAVING,
// JOIN USING), as opposed to merely appearing in the SELECT list or ORDER BY.
function collectFilterKeys(statement) {
  const qualified = new Set();
  const bare = new Set();

  function collectQualified(node) {
    walkNodes(node, (n) => {
      if (n.type !== "column_ref") {
        return;
      }
      const alias = refName(n.table);
      const column = refName(n.column);
      if (alias && column) {
        qualified.add(`${alias}.${column}`.toLowerCase());
      }
    });
  }

  collectQualified(statement.where);
  collectQualified(statement.having);
  (statement.from || []).forEach((entry) => {
    if (entry.on) {
      collectQualified(entry.on);
    }
    if (entry.using) {
      entry.using.forEach((u) => {
        const column = refName(u);
        if (column) {
          bare.add(column.toLowerCase());
        }
      });
    }
  });

  return { qualified, bare };
}

function appearsInFilter(alias, column, filterKeys) {
  if (!column) {
    return false;
  }
  if (alias && filterKeys.qualified.has(`${alias}.${column}`.toLowerCase())) {
    return true;
  }
  return filterKeys.bare.has(column.toLowerCase());
}

// Replaces the /select\s+\*/i regex. Also catches qualified wildcards (o.*),
// which that regex missed - same anti-pattern, no extra cost to detect.
function findSelectStar(statement) {
  if (!statement.columns || statement.columns.length !== 1) {
    return null;
  }
  const col = statement.columns[0];
  if (!col.expr || col.expr.type !== "column_ref") {
    return null;
  }
  if (refName(col.expr.column) !== "*") {
    return null;
  }
  return { alias: refName(col.expr.table) };
}

function extractYearLiteral(node) {
  if (!node) {
    return null;
  }
  if (node.type === "number") {
    return node.value;
  }
  if (node.type === "single_quote_string") {
    return parseInt(node.value, 10);
  }
  return null;
}

// Dialect-exclusive dispatch, matching the old regex table's behavior
// exactly: postgres only recognizes EXTRACT(YEAR FROM ...), sqlite only
// recognizes strftime('%Y', ...), and everything else (mysql, sqlserver, any
// unrecognized dialect string - mirroring mysql's original intentional
// fallthrough) only recognizes the generic YEAR(...) function form. Each
// dialect's grammar still happens to parse the *other* forms as a generic
// function-call node, so without this gating e.g. a postgres-dialect query
// using YEAR(...) would also match, which the original implementation never did.
function yearFunctionColumn(fnNode, dialect) {
  if (dialect === "postgres") {
    if (fnNode.type !== "extract") {
      return null;
    }
    if (!fnNode.args || !fnNode.args.field || fnNode.args.field.toUpperCase() !== "YEAR") {
      return null;
    }
    const src = fnNode.args.source;
    if (!src || src.type !== "column_ref") {
      return null;
    }
    return { alias: refName(src.table), column: refName(src.column) };
  }

  if (fnNode.type !== "function") {
    return null;
  }
  const nameNode = fnNode.name && fnNode.name.name && fnNode.name.name[0];
  const name = nameNode && refName(nameNode);
  if (!name) {
    return null;
  }
  const args = fnNode.args && fnNode.args.value;
  if (!args || !args.length) {
    return null;
  }

  if (dialect === "sqlite") {
    if (name.toLowerCase() !== "strftime") {
      return null;
    }
    const formatArg = args[0];
    const colNode = args[1];
    if (!formatArg || formatArg.value !== "%Y" || !colNode || colNode.type !== "column_ref") {
      return null;
    }
    return { alias: refName(colNode.table), column: refName(colNode.column) };
  }

  if (name.toUpperCase() !== "YEAR") {
    return null;
  }
  const colNode = args[0];
  if (!colNode || colNode.type !== "column_ref") {
    return null;
  }
  return { alias: refName(colNode.table), column: refName(colNode.column) };
}

// Some dialects attach trailing whitespace to a node's own .loc span
// (confirmed empirically: mysql's YEAR() binary_expr includes the space
// before the next AND), which would otherwise swallow the separator needed
// before whatever follows when the span is spliced out.
function trimTrailingWhitespace(text, startOffset, endOffset) {
  let end = endOffset;
  while (end > startOffset && /\s/.test(text[end - 1])) {
    end -= 1;
  }
  return end;
}

// Some dialects (confirmed empirically: sqlite) don't attach .loc to a
// top-level binary_expr even with includeLocations:true, though its operand
// (the function-call node) does carry one. Fall back to anchoring on the
// left operand's span and scanning forward for the trailing "= <literal>".
function resolveBinaryExprLoc(node, originalSql) {
  if (node.loc) {
    return node.loc;
  }
  if (!node.left || !node.left.loc || !originalSql) {
    return null;
  }
  const tail = originalSql.slice(node.left.loc.end.offset);
  const match = tail.match(/^\s*=\s*('?\d{4}'?)/);
  if (!match) {
    return null;
  }
  return {
    start: node.left.loc.start,
    end: { offset: node.left.loc.end.offset + match[0].length },
  };
}

// Replaces the dateExtractionRewrite regex table. Dialect dispatch mirrors
// today's behavior: postgres uses EXTRACT(YEAR FROM ...), sqlite uses
// strftime('%Y', ...), everything else (including mysql's intentional
// fallthrough) uses the generic YEAR(...) function form.
function findExtractYearEquals(statement, dialect, originalSql) {
  let found = null;

  function visit(node) {
    if (!node || typeof node !== "object" || found) {
      return;
    }
    if (node.type === "binary_expr" && node.operator === "=") {
      const colInfo = yearFunctionColumn(node.left, dialect);
      const year = extractYearLiteral(node.right);
      if (colInfo && colInfo.column && year) {
        const loc = resolveBinaryExprLoc(node, originalSql);
        if (loc && originalSql) {
          const trimmedEnd = trimTrailingWhitespace(originalSql, loc.start.offset, loc.end.offset);
          found = {
            loc: { start: loc.start, end: { offset: trimmedEnd } },
            alias: colInfo.alias,
            column: colInfo.column,
            year,
          };
        } else if (loc) {
          found = { loc, alias: colInfo.alias, column: colInfo.column, year };
        }
        return;
      }
    }
    Object.keys(node).forEach((key) => {
      if (key !== "loc") {
        visit(node[key]);
      }
    });
  }

  visit(statement.where);
  return found;
}

function hasNotIn(statement) {
  let found = false;
  walkNodes(statement.where, (node) => {
    if (node.type === "binary_expr" && node.operator === "NOT IN") {
      found = true;
    }
  });
  return found;
}

function hasOr(statement) {
  let found = false;
  walkNodes(statement.where, (node) => {
    if (node.type === "binary_expr" && node.operator === "OR") {
      found = true;
    }
  });
  return found;
}

function likeHasLeadingWildcard(statement) {
  let found = false;
  walkNodes(statement.where, (node) => {
    if (
      node.type === "binary_expr" &&
      node.operator === "LIKE" &&
      node.right &&
      node.right.type === "single_quote_string" &&
      typeof node.right.value === "string" &&
      node.right.value.startsWith("%")
    ) {
      found = true;
    }
  });
  return found;
}

const COMPARISON_OPERATORS = new Set(["=", "!=", "<>", "<", ">", "<=", ">="]);

// Deliberately broader than the old regex (which matched LOWER/UPPER/DATE/
// YEAR/MONTH/EXTRACT/STRFTIME anywhere in the whole query, including the
// SELECT list): this checks any function/extract operand of a comparison
// inside WHERE/HAVING/ON specifically, which is both more correct (it's a
// predicate check, not a "function appears somewhere" check) and more
// general (covers any function name, not a hardcoded list).
function hasFunctionWrappedPredicate(statement) {
  let found = false;
  function scan(node) {
    walkNodes(node, (n) => {
      if (n.type !== "binary_expr" || !COMPARISON_OPERATORS.has(n.operator)) {
        return;
      }
      const sideIsFunction = (side) => side && (side.type === "function" || side.type === "extract");
      if (sideIsFunction(n.left) || sideIsFunction(n.right)) {
        found = true;
      }
    });
  }
  scan(statement.where);
  scan(statement.having);
  (statement.from || []).forEach((entry) => {
    if (entry.on) {
      scan(entry.on);
    }
  });
  return found;
}

function hasUnboundedOrderBy(statement) {
  if (!statement.orderby || !statement.orderby.length) {
    return false;
  }
  const hasLimit = !!(statement.limit && statement.limit.value && statement.limit.value.length);
  const hasTop = !!statement.top;
  return !hasLimit && !hasTop;
}

// Replaces extractFromClause + the hasImplicitCommaJoin/joinCount/
// crossJoinCount/joinPredicateCount arithmetic.
function joinIssues(statement) {
  const from = statement.from || [];
  let hasCommaJoin = false;
  let hasMissingPredicateJoin = false;

  for (let i = 1; i < from.length; i += 1) {
    const entry = from[i];
    if (!entry.join) {
      hasCommaJoin = true;
    } else if (!/cross/i.test(entry.join) && !entry.on && !(entry.using && entry.using.length)) {
      hasMissingPredicateJoin = true;
    }
  }

  return { hasCommaJoin, hasMissingPredicateJoin };
}

// Replaces the dedicated ORDER BY alias.column regex inside
// compoundIndexCandidates.
function orderByColumn(statement) {
  const aliasMap = collectTableAliases(statement);
  const first = statement.orderby && statement.orderby[0];
  if (!first || !first.expr || first.expr.type !== "column_ref") {
    return null;
  }
  const alias = refName(first.expr.table);
  const column = refName(first.expr.column);
  if (!alias || !column) {
    return null;
  }
  const table = aliasMap.get(alias) || alias;
  return { alias, table, column };
}

// Generic offset-based text splicer: applies {startOffset, endOffset,
// replacement} edits right-to-left so earlier offsets stay valid as later
// ones are replaced.
function spliceSql(original, edits) {
  const sorted = [...edits].sort((a, b) => b.startOffset - a.startOffset);
  let result = original;
  sorted.forEach(({ startOffset, endOffset, replacement }) => {
    result = result.slice(0, startOffset) + replacement + result.slice(endOffset);
  });
  return result;
}
