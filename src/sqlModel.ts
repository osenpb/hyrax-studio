// Lee un script de PostgreSQL (CREATE TABLE, ALTER TABLE … ADD e índices únicos) y lo convierte en el mismo grafo
// que dibuja el diagrama ER, sin base de datos. No valida el SQL: lo que no describe tablas se salta, y solo se avisa
// de lo que dejaría el dibujo incompleto. Tolera algunas costumbres de MySQL (acentos graves, KEY, AUTO_INCREMENT)
// porque es habitual en SQL generado.

import type { ErGraph, ErRelation, ErTable } from "./api";

export interface ModelWarning {
  line: number;
  /** Clave de traducción, con marcadores que se rellenan con `params`. */
  message: string;
  params: Record<string, string>;
}

export interface SqlModel {
  graph: ErGraph;
  warnings: ModelWarning[];
  /** Dónde empieza la sentencia que crea cada tabla (`schema.tabla`). */
  positions: Map<string, number>;
}

interface Token {
  /** `word`: palabra sin comillas; `name`: identificador entre comillas; `text`: cadena o bloque `$$`. */
  kind: "word" | "name" | "text" | "punct";
  value: string;
  from: number;
  to: number;
}

function tokenize(sql: string): Token[] {
  const tokens: Token[] = [];
  const n = sql.length;
  let i = 0;
  const push = (kind: Token["kind"], value: string, from: number) => tokens.push({ kind, value, from, to: i });

  while (i < n) {
    const c = sql[i];
    const from = i;
    if (/\s/.test(c)) {
      i++;
    } else if ((c === "-" && sql[i + 1] === "-") || c === "#") {
      while (i < n && sql[i] !== "\n") i++;
    } else if (c === "/" && sql[i + 1] === "*") {
      const end = sql.indexOf("*/", i + 2);
      i = end < 0 ? n : end + 2;
    } else if (c === "'" || c === '"' || c === "`") {
      let value = "";
      i++;
      while (i < n) {
        if (sql[i] === c) {
          if (sql[i + 1] !== c) break;
          i++;
        }
        value += sql[i++];
      }
      i++;
      push(c === "'" ? "text" : "name", value, from);
    } else if (c === "$" && /^\$([A-Za-z_]\w*)?\$/.test(sql.slice(i, i + 64))) {
      const tag = /^\$([A-Za-z_]\w*)?\$/.exec(sql.slice(i, i + 64))![0];
      const end = sql.indexOf(tag, i + tag.length);
      i = end < 0 ? n : end + tag.length;
      push("text", "", from);
    } else if (/[\p{L}\p{N}_]/u.test(c)) {
      while (i < n && /[\p{L}\p{N}_$]/u.test(sql[i])) i++;
      push("word", sql.slice(from, i), from);
    } else {
      i++;
      push("punct", c, from);
    }
  }
  return tokens;
}

function statements(tokens: Token[]): Token[][] {
  const out: Token[][] = [];
  let current: Token[] = [];
  for (const token of tokens) {
    if (token.kind === "punct" && token.value === ";") {
      if (current.length) out.push(current);
      current = [];
    } else {
      current.push(token);
    }
  }
  if (current.length) out.push(current);
  return out;
}

/** Recorre los tokens de una sentencia. */
class Cursor {
  i = 0;
  constructor(readonly tokens: Token[]) {}

  get done() {
    return this.i >= this.tokens.length;
  }

  is(...words: string[]): boolean {
    return words.every((w, n) => {
      const t = this.tokens[this.i + n];
      return t !== undefined && (t.kind === "word" || t.kind === "punct") && t.value.toLowerCase() === w;
    });
  }

  eat(...words: string[]): boolean {
    if (!this.is(...words)) return false;
    this.i += words.length;
    return true;
  }

  next(): Token | undefined {
    return this.tokens[this.i++];
  }

  /** Un identificador; sin comillas PostgreSQL lo pasa a minúsculas. */
  identifier(): string | null {
    const t = this.tokens[this.i];
    if (!t || (t.kind !== "word" && t.kind !== "name")) return null;
    this.i++;
    return t.kind === "word" ? t.value.toLowerCase() : t.value;
  }

  qualified(): { schema: string; name: string } | null {
    let name = this.identifier();
    if (name === null) return null;
    let schema = "public";
    while (this.eat(".")) {
      const part = this.identifier();
      if (part === null) return null;
      schema = name;
      name = part;
    }
    return { schema, name };
  }

  /** El contenido de un paréntesis equilibrado, partido por las comas del primer nivel. */
  group(): Token[][] | null {
    if (!this.eat("(")) return null;
    const parts: Token[][] = [];
    let part: Token[] = [];
    let depth = 0;
    while (!this.done) {
      const t = this.next()!;
      if (t.kind === "punct") {
        if (t.value === "(") depth++;
        else if (t.value === ")") {
          if (depth === 0) {
            if (part.length) parts.push(part);
            return parts;
          }
          depth--;
        } else if (t.value === "," && depth === 0) {
          parts.push(part);
          part = [];
          continue;
        }
      }
      part.push(t);
    }
    return null;
  }

  /** Los nombres de una lista `(a, b DESC)`; las expresiones dan `null`. */
  names(): string[] | null {
    const parts = this.group();
    if (!parts) return null;
    const out: string[] = [];
    for (const part of parts) {
      const c = new Cursor(part);
      const name = c.identifier();
      if (name === null || c.is("(")) return null;
      out.push(name);
    }
    return out;
  }
}

interface Column {
  name: string;
  dataType: string;
  nullable: boolean;
}

interface Table {
  schema: string;
  name: string;
  columns: Column[];
  primary: string[];
  uniques: string[][];
  from: number;
}

interface Foreign {
  name: string | null;
  table: Table;
  columns: string[];
  target: { schema: string; name: string };
  targetColumns: string[];
  onDelete: string;
  onUpdate: string;
  from: number;
}

/** Palabras con las que termina el tipo de una columna y empiezan sus restricciones. */
const AFTER_TYPE = new Set([
  "constraint", "not", "null", "default", "primary", "unique", "references", "check", "generated", "collate",
  "auto_increment", "autoincrement", "comment", "on", "deferrable", "initially", "storage", "compression", "key",
]);

const key = (schema: string, name: string) => `${schema}.${name}`;

function action(c: Cursor): string {
  if (c.eat("set", "null")) return "SET NULL";
  if (c.eat("set", "default")) return "SET DEFAULT";
  if (c.eat("no", "action")) return "NO ACTION";
  return (c.next()?.value ?? "").toUpperCase();
}

/** Lo que sigue a `REFERENCES`. */
function reference(c: Cursor) {
  const target = c.qualified();
  if (!target) return null;
  const targetColumns = c.is("(") ? (c.names() ?? []) : [];
  let onDelete = "NO ACTION";
  let onUpdate = "NO ACTION";
  for (;;) {
    if (c.eat("on", "delete")) onDelete = action(c);
    else if (c.eat("on", "update")) onUpdate = action(c);
    else if (c.eat("match")) c.next();
    else break;
  }
  return { target, targetColumns, onDelete, onUpdate };
}

/**
 * `KEY nombre (columnas)` dentro del CREATE TABLE, de MySQL. Una columna llamada `key` también puede ir seguida de un
 * tipo con paréntesis (`key varchar(40)`): se distingue porque ahí lo que hay dentro es un número.
 */
function isMysqlIndex(c: Cursor): boolean {
  if (!c.is("key") && !c.is("index")) return false;
  const paren = [1, 2].find((n) => c.tokens[c.i + n]?.value === "(");
  return paren !== undefined && !/^\d+$/.test(c.tokens[c.i + paren + 1]?.value ?? "");
}

/** Una restricción de tabla; devuelve `false` si el trozo no lo es (y entonces es una columna). */
function tableConstraint(c: Cursor, table: Table, foreigns: Foreign[]): boolean {
  const start = c.i;
  const from = c.tokens[c.i]?.from ?? table.from;
  const name = c.eat("constraint") ? c.identifier() : null;
  if (c.eat("primary", "key")) {
    table.primary = c.names() ?? table.primary;
  } else if (c.eat("foreign", "key")) {
    if (!c.is("(")) c.identifier();
    const columns = c.names();
    const ref = columns && c.eat("references") ? reference(c) : null;
    if (columns && ref) foreigns.push({ name, table, columns, from, ...ref });
  } else if (c.eat("unique")) {
    if (!c.eat("key")) c.eat("index");
    if (!c.is("(") && !c.is("nulls")) c.identifier();
    while (!c.done && !c.is("(")) c.next();
    const columns = c.names();
    if (columns) table.uniques.push(columns);
  } else if (c.is("check", "(") || c.is("exclude") || c.is("like") || c.is("fulltext") || c.is("spatial") || isMysqlIndex(c)) {
    return true;
  } else {
    c.i = start;
    return false;
  }
  return true;
}

function column(sql: string, c: Cursor, table: Table, foreigns: Foreign[]): void {
  const from = c.tokens[c.i]?.from ?? table.from;
  const name = c.identifier();
  if (name === null) return;

  const typeStart = c.i;
  let depth = 0;
  while (!c.done) {
    const t = c.tokens[c.i];
    if (t.value === "(") depth++;
    else if (t.value === ")") depth--;
    else if (depth === 0 && t.kind === "word" && AFTER_TYPE.has(t.value.toLowerCase())) break;
    c.i++;
  }
  const typeTokens = c.tokens.slice(typeStart, c.i);
  const dataType = typeTokens.length
    ? sql.slice(typeTokens[0].from, typeTokens[typeTokens.length - 1].to).replace(/\s+/g, " ")
    : "";
  const col: Column = { name, dataType, nullable: !/^(small|big)?serial\d?$/i.test(dataType) };
  table.columns.push(col);

  let constraint: string | null = null;
  while (!c.done) {
    if (c.eat("constraint")) {
      constraint = c.identifier();
    } else if (c.eat("not", "null")) {
      col.nullable = false;
    } else if (c.eat("primary", "key")) {
      table.primary = [name];
    } else if (c.eat("unique")) {
      c.eat("key");
      table.uniques.push([name]);
    } else if (c.eat("references")) {
      const ref = reference(c);
      if (ref) foreigns.push({ name: constraint, table, columns: [name], from, ...ref });
    } else if (c.is("(")) {
      c.group();
    } else {
      c.next();
    }
  }
}

function createTable(sql: string, c: Cursor, foreigns: Foreign[]): Table | "skip" | "broken" {
  c.eat("if", "not", "exists");
  const id = c.qualified();
  if (!id) return "broken";
  // CREATE TABLE … AS SELECT y las particiones no traen columnas que dibujar.
  if (!c.is("(")) return "skip";
  const parts = c.group();
  if (!parts) return "broken";
  const table: Table = { ...id, columns: [], primary: [], uniques: [], from: c.tokens[0].from };
  for (const part of parts) {
    const inner = new Cursor(part);
    if (!tableConstraint(inner, table, foreigns)) column(sql, inner, table, foreigns);
  }
  return table;
}

function alterTable(sql: string, c: Cursor, tables: Map<string, Table>, foreigns: Foreign[]): { missing: string } | null {
  c.eat("if", "exists");
  c.eat("only");
  const id = c.qualified();
  if (!id) return null;
  // Las acciones van separadas por comas del primer nivel.
  const actions: Token[][] = [[]];
  let depth = 0;
  for (const t of c.tokens.slice(c.i)) {
    if (t.value === "(") depth++;
    else if (t.value === ")") depth--;
    if (t.value === "," && depth === 0) actions.push([]);
    else actions[actions.length - 1].push(t);
  }
  const adds = actions.map((a) => new Cursor(a)).filter((a) => a.eat("add"));
  if (adds.length === 0) return null;
  const table = tables.get(key(id.schema, id.name));
  if (!table) return { missing: id.name };
  for (const add of adds) {
    if (tableConstraint(add, table, foreigns)) continue;
    add.eat("column");
    add.eat("if", "not", "exists");
    column(sql, add, table, foreigns);
  }
  return null;
}

export function parseModel(sql: string): SqlModel {
  const tables = new Map<string, Table>();
  const foreigns: Foreign[] = [];
  const warnings: ModelWarning[] = [];
  const line = (at: number) => sql.slice(0, at).split("\n").length;
  const warn = (at: number, message: string, params: Record<string, string> = {}) =>
    warnings.push({ line: line(at), message, params });

  for (const tokens of statements(tokenize(sql))) {
    const c = new Cursor(tokens);
    const at = tokens[0].from;
    if (c.eat("create")) {
      c.eat("or", "replace");
      while (c.eat("global") || c.eat("local") || c.eat("temporary") || c.eat("temp") || c.eat("unlogged"));
      if (c.eat("table")) {
        const found: Foreign[] = [];
        const table = createTable(sql, c, found);
        if (table === "broken") warn(at, "No se pudo leer este CREATE TABLE: revisa los paréntesis.");
        else if (table !== "skip") {
          const id = key(table.schema, table.name);
          if (tables.has(id)) warn(at, "La tabla {table} está definida dos veces.", { table: table.name });
          else {
            tables.set(id, table);
            foreigns.push(...found);
          }
        }
      } else if (c.eat("unique", "index")) {
        while (!c.done && !c.eat("on")) c.next();
        c.eat("only");
        const id = c.qualified();
        if (c.eat("using")) c.next();
        const columns = id && c.names();
        const partial = tokens.slice(c.i).some((t) => t.value.toLowerCase() === "where");
        if (id && columns && !partial) tables.get(key(id.schema, id.name))?.uniques.push(columns);
      }
    } else if (c.eat("alter", "table")) {
      const problem = alterTable(sql, c, tables, foreigns);
      if (problem) warn(at, "ALTER TABLE sobre {table}, que no está en el modelo.", { table: problem.missing });
    }
  }

  const relations: ErRelation[] = [];
  const foreignColumns = new Set<string>();
  const used = new Set<string>();
  for (const f of foreigns) {
    const from = key(f.table.schema, f.table.name);
    for (const col of f.columns) {
      if (!f.table.columns.some((c) => c.name === col)) {
        warn(f.from, "La clave foránea usa la columna {column}, que no existe en {table}.", { column: col, table: f.table.name });
      } else foreignColumns.add(`${from}.${col}`);
    }
    const target = tables.get(key(f.target.schema, f.target.name));
    if (!target) {
      warn(f.from, "{table} apunta a {target}, que no está en el modelo.", { table: f.table.name, target: f.target.name });
      continue;
    }
    const toColumns = f.targetColumns.length ? f.targetColumns : target.primary;
    const unknown = toColumns.find((col) => !target.columns.some((c) => c.name === col));
    if (unknown) {
      warn(f.from, "La clave foránea usa la columna {column}, que no existe en {table}.", { column: unknown, table: target.name });
    }
    let name = f.name ?? `${f.table.name}_${f.columns.join("_")}_fkey`;
    while (used.has(name)) name += "_";
    used.add(name);
    const same = (list: string[]) => list.length === f.columns.length && list.every((col) => f.columns.includes(col));
    relations.push({
      name,
      fromSchema: f.table.schema,
      fromTable: f.table.name,
      fromColumns: f.columns,
      toSchema: target.schema,
      toTable: target.name,
      toColumns,
      onDelete: f.onDelete,
      onUpdate: f.onUpdate,
      optional: f.columns.some(
        (col) => !f.table.primary.includes(col) && (f.table.columns.find((c) => c.name === col)?.nullable ?? true),
      ),
      oneToOne: same(f.table.primary) || f.table.uniques.some(same),
    });
  }

  const erTables: ErTable[] = [...tables.values()].map((t) => ({
    schema: t.schema,
    name: t.name,
    estimatedRows: null,
    columns: t.columns.map((c) => ({
      name: c.name,
      dataType: c.dataType,
      nullable: c.nullable && !t.primary.includes(c.name),
      primaryKey: t.primary.includes(c.name),
      foreignKey: foreignColumns.has(`${key(t.schema, t.name)}.${c.name}`),
    })),
  }));

  warnings.sort((a, b) => a.line - b.line);
  return {
    graph: { tables: erTables, relations, truncated: false },
    warnings,
    positions: new Map([...tables].map(([id, t]) => [id, t.from])),
  };
}
