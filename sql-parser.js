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

function databaseFor(dialect) {
  return DIALECT_MAP[dialect] || "postgresql";
}

function parseSql(sql, dialect) {
  try {
    const ast = getParser().astify(sql, { database: databaseFor(dialect), parseOptions: { includeLocations: true } });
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

function fromAlias(entry) {
  return entry.as || entry.table;
}

// Aliases from the top-level FROM and from every nested subquery, so a
// column like r.customer_id inside a NOT EXISTS (...) still resolves to its
// real table for index suggestions.
function collectTableAliases(statement) {
  const aliases = new Map();
  walkNodes(statement, (node) => {
    if (!Array.isArray(node.from)) {
      return;
    }
    node.from.forEach((entry) => {
      if (entry && typeof entry.table === "string" && !aliases.has(fromAlias(entry))) {
        aliases.set(fromAlias(entry), entry.table);
      }
    });
  });
  return aliases;
}

function columnInfo(node) {
  if (!node || node.type !== "column_ref") {
    return null;
  }
  const column = refName(node.column);
  if (!column || column === "*") {
    return null;
  }
  return { alias: refName(node.table), column };
}

function containsColumnRef(node) {
  let found = false;
  walkNodes(node, (n) => {
    if (columnInfo(n)) {
      found = true;
    }
  });
  return found;
}

function isLiteral(node) {
  return !!node && ["number", "single_quote_string", "string", "bool", "null", "date", "datetime", "timestamp"].includes(node.type);
}

// Splits a top-level AND chain into its conjuncts. A parenthesized AND is
// kept whole: the parentheses were the user's grouping, not ours to undo.
function splitAnd(node) {
  if (!node) {
    return [];
  }
  if (node.type === "binary_expr" && node.operator === "AND" && !node.parentheses) {
    return [...splitAnd(node.left), ...splitAnd(node.right)];
  }
  return [node];
}

function joinAnd(conjuncts) {
  if (!conjuncts.length) {
    return null;
  }
  return conjuncts.reduce((left, right) => ({ type: "binary_expr", operator: "AND", left, right }));
}

// alias.col = alias2.col equality linking `alias` to one of `others`.
function linksAlias(conjunct, alias, others) {
  if (!conjunct || conjunct.type !== "binary_expr" || conjunct.operator !== "=") {
    return false;
  }
  const left = columnInfo(conjunct.left);
  const right = columnInfo(conjunct.right);
  if (!left || !right || !left.alias || !right.alias) {
    return false;
  }
  return (left.alias === alias && others.has(right.alias)) || (right.alias === alias && others.has(left.alias));
}

// Every star in the SELECT list, bare (*) or qualified (o.*), in any
// position - not just a lone `SELECT *`.
function findSelectStars(statement) {
  return (statement.columns || [])
    .map((col, index) => ({ col, index }))
    .filter(({ col }) => col && col.expr && col.expr.type === "column_ref" && refName(col.expr.column) === "*")
    .map(({ col, index }) => ({ index, alias: refName(col.expr.table) }));
}

function extractYearLiteral(node) {
  if (!node) {
    return null;
  }
  if (node.type === "number") {
    return node.value;
  }
  if (node.type === "single_quote_string" && /^\d{4}$/.test(node.value)) {
    return parseInt(node.value, 10);
  }
  return null;
}

function functionName(fnNode) {
  const nameNode = fnNode.name && fnNode.name.name && fnNode.name.name[0];
  return (nameNode && refName(nameNode)) || "";
}

// Recognizes the year-extraction idiom each dialect actually supports:
// EXTRACT(YEAR FROM col) on Postgres and MySQL, YEAR(col) on MySQL and SQL
// Server, strftime('%Y', col) on SQLite.
function yearFunctionColumn(fnNode, dialect) {
  if (!fnNode) {
    return null;
  }
  if (fnNode.type === "extract") {
    if (dialect !== "postgres" && dialect !== "mysql") {
      return null;
    }
    const field = fnNode.args && fnNode.args.field;
    return field && field.toUpperCase() === "YEAR" ? columnInfo(fnNode.args.source) : null;
  }
  if (fnNode.type !== "function") {
    return null;
  }
  const name = functionName(fnNode).toLowerCase();
  const args = (fnNode.args && fnNode.args.value) || [];
  if (dialect === "sqlite") {
    return name === "strftime" && args[0] && args[0].value === "%Y" ? columnInfo(args[1]) : null;
  }
  if (dialect === "mysql" || dialect === "sqlserver") {
    return name === "year" && args.length === 1 ? columnInfo(args[0]) : null;
  }
  return null;
}

// DATE(col) = 'YYYY-MM-DD' on MySQL and SQLite.
function dateFunctionColumn(fnNode, dialect) {
  if (!fnNode || fnNode.type !== "function" || (dialect !== "mysql" && dialect !== "sqlite")) {
    return null;
  }
  const args = (fnNode.args && fnNode.args.value) || [];
  return functionName(fnNode).toLowerCase() === "date" && args.length === 1 ? columnInfo(args[0]) : null;
}

function hasNotInSubquery(statement) {
  let found = false;
  walkNodes(statement.where, (node) => {
    if (node.type === "binary_expr" && node.operator === "NOT IN" && subqueryOf(node.right)) {
      found = true;
    }
  });
  return found;
}

function subqueryOf(node) {
  const value = node && node.type === "expr_list" && node.value;
  return value && value.length === 1 && value[0] && value[0].ast ? value[0].ast : null;
}

// Leaves of an OR chain, flattened across parentheses (OR is associative).
function orLeaves(node) {
  if (node && node.type === "binary_expr" && node.operator === "OR") {
    return [...orLeaves(node.left), ...orLeaves(node.right)];
  }
  return [node];
}

// col = 'a' OR col = 'b' OR ... on one column: equivalent to col IN (...).
function sameColumnEqualityChain(node) {
  const leaves = orLeaves(node);
  if (leaves.length < 2) {
    return null;
  }
  let key = null;
  let column = null;
  const values = [];
  for (const leaf of leaves) {
    if (!leaf || leaf.type !== "binary_expr" || leaf.operator !== "=") {
      return null;
    }
    const [colSide, valueSide] = columnInfo(leaf.left) ? [leaf.left, leaf.right] : [leaf.right, leaf.left];
    const col = columnInfo(colSide);
    if (!col || !isLiteral(valueSide)) {
      return null;
    }
    const thisKey = `${col.alias || ""}.${col.column}`.toLowerCase();
    if (key && key !== thisKey) {
      return null;
    }
    key = thisKey;
    column = column || colSide;
    values.push(valueSide);
  }
  return { column, values };
}

// Counts maximal OR chains in WHERE, split into same-column equality chains
// (harmless, just verbose) and OR across different columns (selectivity risk).
function orIssues(statement) {
  const result = { sameColumn: 0, mixed: 0 };
  function scan(node) {
    if (!node || typeof node !== "object") {
      return;
    }
    if (node.type === "binary_expr" && node.operator === "OR") {
      if (sameColumnEqualityChain(node)) {
        result.sameColumn += 1;
      } else {
        result.mixed += 1;
      }
      orLeaves(node).forEach((leaf) => scan(leaf));
      return;
    }
    Object.keys(node).forEach((key) => {
      if (key !== "loc") {
        scan(node[key]);
      }
    });
  }
  scan(statement.where);
  return result;
}

function likeHasLeadingWildcard(statement) {
  let found = false;
  walkNodes(statement.where, (node) => {
    if (
      node.type === "binary_expr" &&
      /LIKE$/i.test(node.operator || "") &&
      node.right &&
      typeof node.right.value === "string" &&
      node.right.value.startsWith("%")
    ) {
      found = true;
    }
  });
  return found;
}

const COMPARISON_OPERATORS = new Set(["=", "!=", "<>", "<", ">", "<=", ">=", "IN", "NOT IN", "LIKE", "NOT LIKE", "ILIKE", "BETWEEN"]);

// A comparison where a column is wrapped in a function (LOWER(email) = ...).
// A function applied only to constants (created_at > NOW()) is fine and is
// not counted: the column side is still bare, so an index can be used.
function functionWrappedPredicates(statement, dialect) {
  const found = [];
  const isWrappedColumn = (side) =>
    side && (side.type === "function" || side.type === "extract") && containsColumnRef(side);
  function scan(node) {
    walkNodes(node, (n) => {
      if (n.type !== "binary_expr" || !COMPARISON_OPERATORS.has(n.operator)) {
        return;
      }
      [n.left, n.right].forEach((side) => {
        if (isWrappedColumn(side)) {
          found.push({
            node: n,
            rewritable: !!(yearFunctionColumn(side, dialect) || dateFunctionColumn(side, dialect)),
          });
        }
      });
    });
  }
  scan(statement.where);
  scan(statement.having);
  (statement.from || []).forEach((entry) => scan(entry.on));
  return found;
}

function hasUnboundedOrderBy(statement) {
  if (!statement.orderby || !statement.orderby.length) {
    return false;
  }
  const hasLimit = !!(statement.limit && statement.limit.value && statement.limit.value.length);
  return !hasLimit && !statement.top;
}

// Classifies the FROM clause:
//  - implicitJoins: comma-separated tables (FROM a, b) whose join conditions
//    live in WHERE - works, but easy to break.
//  - disconnected: comma-joined tables with no join condition anywhere,
//    i.e. a real Cartesian product.
//  - missingOn: explicit JOINs with no ON/USING.
function joinIssues(statement) {
  const from = statement.from || [];
  const conjuncts = splitAnd(statement.where);
  const commaAliases = [];
  const missingOn = [];

  for (let i = 1; i < from.length; i += 1) {
    const entry = from[i];
    if (!entry.join) {
      commaAliases.push(fromAlias(entry));
    } else if (!/cross/i.test(entry.join) && !entry.on && !(entry.using && entry.using.length)) {
      missingOn.push(fromAlias(entry));
    }
  }

  // A comma-joined table is "connected" if WHERE links it, directly or
  // through other tables, to the rest of the query.
  const connected = new Set(from.length ? [fromAlias(from[0])] : []);
  from.slice(1).forEach((entry) => {
    if (entry.join) {
      connected.add(fromAlias(entry));
    }
  });
  let grew = true;
  while (grew) {
    grew = false;
    commaAliases.forEach((alias) => {
      if (!connected.has(alias) && conjuncts.some((c) => linksAlias(c, alias, connected))) {
        connected.add(alias);
        grew = true;
      }
    });
  }

  return {
    implicitJoins: commaAliases.length > 0,
    disconnected: commaAliases.filter((alias) => !connected.has(alias)),
    missingOn,
  };
}

function resolveTable(alias, aliasMap, statement) {
  if (alias) {
    return aliasMap.get(alias) || alias;
  }
  // An unqualified column is unambiguous when the query reads one table.
  const from = statement.from || [];
  return from.length === 1 && typeof from[0].table === "string" ? from[0].table : null;
}

// How each column is used in a filter position (WHERE / JOIN ON / HAVING,
// including subqueries): compared to a constant with = or IN ("eq"), with a
// range operator ("range"), or to another column ("join").
function classifyPredicates(statement) {
  const aliasMap = collectTableAliases(statement);
  const usage = new Map();

  function mark(colNode, kind) {
    const col = columnInfo(colNode);
    if (!col) {
      return;
    }
    const table = resolveTable(col.alias, aliasMap, statement);
    if (!table) {
      return;
    }
    const key = `${table}.${col.column}`.toLowerCase();
    if (!usage.has(key)) {
      usage.set(key, { table, column: col.column, eq: false, range: false, join: false });
    }
    usage.get(key)[kind] = true;
  }

  function scan(node) {
    walkNodes(node, (n) => {
      if (n.type !== "binary_expr") {
        return;
      }
      const leftCol = columnInfo(n.left);
      const rightCol = columnInfo(n.right);
      if (leftCol && rightCol) {
        if (n.operator === "=") {
          mark(n.left, "join");
          mark(n.right, "join");
        }
        return;
      }
      const colNode = leftCol ? n.left : rightCol ? n.right : null;
      if (!colNode) {
        return;
      }
      if (n.operator === "=" || n.operator === "IN") {
        mark(colNode, "eq");
      } else if (["<", ">", "<=", ">=", "BETWEEN"].includes(n.operator)) {
        mark(colNode, "range");
      }
    });
  }

  walkNodes(statement, (node) => {
    if (node.where) {
      scan(node.where);
    }
    if (node.having) {
      scan(node.having);
    }
    if (Array.isArray(node.from)) {
      node.from.forEach((entry) => entry && scan(entry.on));
    }
  });

  return usage;
}

function orderByColumn(statement) {
  const first = statement.orderby && statement.orderby[0];
  const col = first && columnInfo(first.expr);
  if (!col) {
    return null;
  }
  const table = resolveTable(col.alias, collectTableAliases(statement), statement);
  return table ? { table, column: col.column } : null;
}

const RESERVED_WORDS = new Set(
  (
    "all alter analyze and any as asc between by case cast check collate column constraint create cross current_date " +
    "current_time current_timestamp current_user database date day default delete desc distinct drop else end except " +
    "exists explain false fetch first for foreign from full grant group having in index inner insert intersect interval " +
    "into is join key last lateral left level like limit minus month natural next not null of offset on only or order " +
    "outer over partition percent primary range rank recursive references right row rows schema select session set " +
    "size table then time timestamp to top trigger true union unique update user using value values view when where " +
    "window with year"
  ).split(" ")
);

// sqlify quotes every identifier ("o".customer_id, `orders`, [o]). Strip
// quotes from plain identifiers so the output reads like hand-written SQL,
// leaving string literals and identifiers that genuinely need quoting alone.
// Postgres folds unquoted names to lowercase, so only lowercase names are
// unquoted there.
function unquoteIdentifiers(sql, dialect) {
  const plain = dialect === "postgres" ? /^[a-z_][a-z0-9_]*$/ : /^[a-z_][a-z0-9_]*$/i;
  const closers = { '"': '"', "`": "`", "[": "]" };
  let out = "";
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
      out += sql.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (closers[ch]) {
      const end = sql.indexOf(closers[ch], i + 1);
      if (end > i) {
        const name = sql.slice(i + 1, end);
        out += plain.test(name) && !RESERVED_WORDS.has(name.toLowerCase()) ? name : sql.slice(i, end + 1);
        i = end + 1;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

function astToSql(ast, dialect) {
  return unquoteIdentifiers(getParser().sqlify(ast, { database: databaseFor(dialect) }), dialect);
}

function exprToSql(node, dialect) {
  return unquoteIdentifiers(getParser().exprToSQL(node, { database: databaseFor(dialect) }), dialect);
}

// Builds an expression AST in the right dialect's shape by parsing a small
// snippet, rather than hand-assembling nodes the library might render
// differently per dialect.
function parseExpr(text, dialect) {
  const ast = getParser().astify(`SELECT 1 FROM t__ WHERE ${text}`, { database: databaseFor(dialect) });
  return (Array.isArray(ast) ? ast[0] : ast).where;
}

function parseColumns(columnList, dialect) {
  const ast = getParser().astify(`SELECT ${columnList.join(", ")} FROM t__`, { database: databaseFor(dialect) });
  return (Array.isArray(ast) ? ast[0] : ast).columns;
}
