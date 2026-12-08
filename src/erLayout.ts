// Disposición automática del diagrama entidad-relación, en capas: las tablas a las que apuntan las claves foráneas
// quedan a la izquierda y las que apuntan a ellas a la derecha. Dentro de cada capa se ordena por la posición media
// de las vecinas para cruzar pocas líneas. Las tablas sin relaciones van en una cuadrícula debajo.

import type { ErColumn, ErRelation, ErTable } from "./api";

export const NODE_WIDTH = 230;
export const HEADER_HEIGHT = 30;
export const ROW_HEIGHT = 20;
const FOOT_HEIGHT = 18;
const GAP_X = 130;
const COMP_GAP = 90;
const GAP_Y = 36;
/** Columnas que se muestran como máximo con «todas las columnas». */
export const MAX_SHOWN = 30;

export const tableKey = (schema: string, name: string) => `${schema}.${name}`;

export interface Visible {
  columns: ErColumn[];
  hidden: number;
}

/** Cuántas columnas dibuja cada tabla: solo las claves, todas (hasta el máximo) o ninguna (solo el nombre). */
export type ColumnMode = "keys" | "all" | "names";

export const COMPACT_WIDTH = 176;

export function nodeWidth(mode: ColumnMode): number {
  return mode === "names" ? COMPACT_WIDTH : NODE_WIDTH;
}

/** Columnas que se dibujan: solo las claves (o las primeras 3 si no hay), todas hasta el máximo, o ninguna. */
export function visibleColumns(table: ErTable, mode: ColumnMode, expanded = false): Visible {
  let columns: ErColumn[];
  if (expanded && mode !== "names") {
    columns = table.columns;
  } else if (mode === "names") {
    columns = [];
  } else if (mode === "all") {
    columns = table.columns.slice(0, MAX_SHOWN);
  } else {
    columns = table.columns.filter((c) => c.primaryKey || c.foreignKey);
    if (columns.length === 0) columns = table.columns.slice(0, 3);
  }
  return { columns, hidden: table.columns.length - columns.length };
}

export function nodeHeight(table: ErTable, mode: ColumnMode, expanded = false): number {
  if (mode === "names") return HEADER_HEIGHT + 4;
  const v = visibleColumns(table, mode, expanded);
  // El pie sirve para abrir la tabla o, ya abierta, para volver a recogerla.
  const foot = v.hidden > 0 || (expanded && visibleColumns(table, mode).hidden > 0);
  return HEADER_HEIGHT + v.columns.length * ROW_HEIGHT + (foot ? FOOT_HEIGHT : 0) + 6;
}

export interface Placed {
  key: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

interface Item {
  key: string;
  w: number;
  h: number;
}

export interface Point {
  x: number;
  y: number;
}

interface Edge {
  from: string;
  to: string;
}

/** Aristas que cierran un ciclo (el grafo sin ellas es acíclico). */
function breakCycles(keys: string[], edges: Edge[]): boolean[] {
  const out = new Map<string, number[]>();
  for (const k of keys) out.set(k, []);
  edges.forEach((e, i) => {
    if (e.from !== e.to && out.has(e.from) && out.has(e.to)) out.get(e.from)!.push(i);
  });
  const state = new Map<string, 1 | 2>();
  const flipped = edges.map(() => false);
  const visit = (k: string) => {
    state.set(k, 1);
    for (const i of out.get(k)!) {
      const t = edges[i].to;
      const st = state.get(t);
      if (st === 1) flipped[i] = true;
      else if (st === undefined) visit(t);
    }
    state.set(k, 2);
  };
  for (const k of keys) if (!state.has(k)) visit(k);
  return flipped;
}

/** Capa de cada tabla: una tabla va una capa a la derecha de todas las que referencia. Los ciclos se cortan. */
export function assignLayers(keys: string[], edges: Edge[]): Map<string, number> {
  const flipped = breakCycles(keys, edges);
  const parents = new Map<string, string[]>();
  for (const k of keys) parents.set(k, []);
  edges.forEach((e, i) => {
    if (e.from === e.to || !parents.has(e.from) || !parents.has(e.to)) return;
    if (flipped[i]) parents.get(e.to)!.push(e.from);
    else parents.get(e.from)!.push(e.to);
  });
  const layer = new Map<string, number>();
  const visit = (k: string): number => {
    const known = layer.get(k);
    if (known !== undefined) return known;
    let l = 0;
    for (const p of parents.get(k) ?? []) l = Math.max(l, visit(p) + 1);
    layer.set(k, l);
    return l;
  };
  keys.forEach(visit);
  // Una tabla de la capa 0 se acerca a la primera que la usa: líneas más cortas y sin tramos largos.
  const firstChild = new Map<string, number>();
  for (const [k, ps] of parents) for (const p of ps) firstChild.set(p, Math.min(firstChild.get(p) ?? Infinity, layer.get(k)!));
  for (const k of keys) {
    if (parents.get(k)!.length === 0 && firstChild.has(k)) layer.set(k, firstChild.get(k)! - 1);
  }
  return layer;
}

/** Nodo del grafo por capas: una tabla o un punto de paso de una línea larga. */
interface LNode {
  id: string;
  layer: number;
  h: number;
  dummy: boolean;
  up: number[];
  down: number[];
  y: number;
}

const DUMMY_H = 8;
const DUMMY_GAP = 14;

function countCrossings(layers: number[][], nodes: LNode[]): number {
  let total = 0;
  for (let l = 0; l + 1 < layers.length; l++) {
    const pos = new Map(layers[l + 1].map((n, i) => [n, i]));
    const pairs: [number, number][] = [];
    layers[l].forEach((n, i) => nodes[n].down.forEach((m) => pairs.push([i, pos.get(m)!])));
    for (let a = 0; a < pairs.length; a++) {
      for (let b = a + 1; b < pairs.length; b++) {
        if ((pairs[a][0] - pairs[b][0]) * (pairs[a][1] - pairs[b][1]) < 0) total++;
      }
    }
  }
  return total;
}

/** Reparte los nodos de una capa lo más cerca posible de sus alturas deseadas, sin solaparlos ni cambiar el orden. */
function spread(order: number[], desired: number[], nodes: LNode[]) {
  const gaps = order.slice(1).map((n, i) => (nodes[n].dummy || nodes[order[i]].dummy ? DUMMY_GAP : GAP_Y));
  const off: number[] = [];
  let acc = 0;
  order.forEach((n, i) => {
    off.push(acc);
    acc += nodes[n].h + (gaps[i] ?? 0);
  });
  // regresión isotónica por bloques: z_i = top_i - off_i debe ser no decreciente
  const blocks: { sum: number; count: number; start: number }[] = [];
  order.forEach((n, i) => {
    blocks.push({ sum: desired[i] - nodes[n].h / 2 - off[i], count: 1, start: i });
    while (blocks.length > 1) {
      const b = blocks[blocks.length - 1];
      const a = blocks[blocks.length - 2];
      if (a.sum / a.count <= b.sum / b.count) break;
      a.sum += b.sum;
      a.count += b.count;
      blocks.pop();
    }
  });
  blocks.forEach((b) => {
    const z = b.sum / b.count;
    for (let i = b.start; i < b.start + b.count; i++) nodes[order[i]].y = z + off[i];
  });
}

interface Component {
  keys: string[];
  edgeIdx: number[];
}

interface ComponentLayout {
  nodes: Map<string, Placed>;
  paths: Map<number, Point[]>;
  width: number;
  height: number;
}

function layoutComponentLR(comp: Component, byKey: Map<string, Item>, edges: Edge[]): ComponentLayout {
  const subEdges = comp.edgeIdx.map((i) => edges[i]);
  const flipped = breakCycles(comp.keys, subEdges);
  const layerOf = assignLayers(comp.keys, subEdges);

  const nodes: LNode[] = [];
  const index = new Map<string, number>();
  for (const k of comp.keys) {
    index.set(k, nodes.length);
    nodes.push({ id: k, layer: layerOf.get(k)!, h: byKey.get(k)!.h, dummy: false, up: [], down: [], y: 0 });
  }
  // cada arista une capas contiguas: las largas se parten con puntos de paso
  const chains = new Map<number, number[]>();
  subEdges.forEach((e, n) => {
    let a = index.get(flipped[n] ? e.from : e.to)!; // capa menor (izquierda)
    const b = index.get(flipped[n] ? e.to : e.from)!;
    if (a === b) return;
    const chain = [a];
    for (let l = nodes[a].layer + 1; l < nodes[b].layer; l++) {
      nodes.push({ id: `~${n}:${l}`, layer: l, h: DUMMY_H, dummy: true, up: [], down: [], y: 0 });
      const d = nodes.length - 1;
      nodes[a].down.push(d);
      nodes[d].up.push(a);
      chain.push(d);
      a = d;
    }
    nodes[a].down.push(b);
    nodes[b].up.push(a);
    chain.push(b);
    // la lista de puntos va de `from` a `to`: si la arista se invirtió, se da la vuelta
    chains.set(comp.edgeIdx[n], flipped[n] ? chain : chain.reverse());
  });

  const depth = Math.max(...nodes.map((n) => n.layer));
  // orden inicial: recorrido en profundidad desde la capa 0, para que los grupos queden juntos
  const seen = new Set<number>();
  const rank = new Map<number, number>();
  const dfs = (n: number) => {
    if (seen.has(n)) return;
    seen.add(n);
    rank.set(n, rank.size);
    [...nodes[n].down, ...nodes[n].up].sort((x, y) => nodes[x].id.localeCompare(nodes[y].id)).forEach(dfs);
  };
  nodes
    .map((_, i) => i)
    .filter((i) => nodes[i].layer === 0)
    .sort((x, y) => nodes[x].id.localeCompare(nodes[y].id))
    .forEach(dfs);
  nodes.forEach((_, i) => dfs(i));
  let layers: number[][] = Array.from({ length: depth + 1 }, () => []);
  nodes.forEach((n, i) => layers[n.layer].push(i));
  layers.forEach((c) => c.sort((a, b) => rank.get(a)! - rank.get(b)!));

  // minimización de cruces: barrido por la mediana hacia un lado y otro, con intercambio de vecinos
  const sweep = (l: number, dir: "up" | "down") => {
    const ref = layers[dir === "up" ? l - 1 : l + 1];
    const pos = new Map(ref.map((n, i) => [n, i]));
    const score = new Map<number, number>();
    layers[l].forEach((n, i) => {
      const ps = nodes[n][dir].map((m) => pos.get(m)!).sort((a, b) => a - b);
      if (ps.length === 0) return score.set(n, i);
      const mid = ps.length >> 1;
      score.set(n, ps.length % 2 ? ps[mid] : (ps[mid - 1] + ps[mid]) / 2);
    });
    layers[l] = [...layers[l]].sort((a, b) => score.get(a)! - score.get(b)! || rank.get(a)! - rank.get(b)!);
  };
  const localCrossings = (l: number) => countCrossings(layers.slice(Math.max(0, l - 1), l + 2), nodes);
  const transpose = () => {
    let improved = true;
    let guard = 0;
    while (improved && guard++ < 6) {
      improved = false;
      for (let l = 0; l < layers.length; l++) {
        for (let i = 0; i + 1 < layers[l].length; i++) {
          const before = localCrossings(l);
          [layers[l][i], layers[l][i + 1]] = [layers[l][i + 1], layers[l][i]];
          if (localCrossings(l) < before) improved = true;
          else [layers[l][i], layers[l][i + 1]] = [layers[l][i + 1], layers[l][i]];
        }
      }
    }
  };
  let best = layers.map((c) => [...c]);
  let bestCross = countCrossings(layers, nodes);
  for (let pass = 0; pass < 12 && bestCross > 0; pass++) {
    if (pass % 2 === 0) for (let l = 1; l <= depth; l++) sweep(l, "up");
    else for (let l = depth - 1; l >= 0; l--) sweep(l, "down");
    if (nodes.length <= 220) transpose();
    const c = countCrossings(layers, nodes);
    if (c < bestCross) {
      bestCross = c;
      best = layers.map((col) => [...col]);
    }
  }
  layers = best;

  // coordenadas verticales: cada nodo busca la altura media de sus vecinos, sin solaparse
  layers.forEach((col) => {
    let y = 0;
    col.forEach((n) => {
      nodes[n].y = y;
      y += nodes[n].h + (nodes[n].dummy ? DUMMY_GAP : GAP_Y);
    });
  });
  const centre = (n: number) => nodes[n].y + nodes[n].h / 2;
  const relax = (l: number, use: ("up" | "down")[]) => {
    const desired = layers[l].map((n) => {
      let sum = 0;
      let w = 0;
      for (const dir of use) {
        for (const m of nodes[n][dir]) {
          const weight = nodes[n].dummy && nodes[m].dummy ? 3 : 1;
          sum += centre(m) * weight;
          w += weight;
        }
      }
      return w ? sum / w : centre(n);
    });
    spread(layers[l], desired, nodes);
  };
  for (let it = 0; it < 10; it++) {
    for (let l = 1; l <= depth; l++) relax(l, ["up"]);
    for (let l = depth - 1; l >= 0; l--) relax(l, ["down"]);
  }
  for (let l = 0; l <= depth; l++) relax(l, ["up", "down"]);

  const minY = Math.min(...nodes.map((n) => n.y));
  const maxY = Math.max(...nodes.map((n) => n.y + n.h));
  const colWidth = Math.max(...comp.keys.map((k) => byKey.get(k)!.w));
  const step = colWidth + GAP_X;
  const placed = new Map<string, Placed>();
  for (const n of nodes) {
    if (n.dummy) continue;
    const it = byKey.get(n.id)!;
    placed.set(n.id, { key: n.id, x: n.layer * step + (colWidth - it.w) / 2, y: n.y - minY, w: it.w, h: it.h });
  }
  const paths = new Map<number, Point[]>();
  chains.forEach((chain, edge) => {
    // por cada punto de paso la línea cruza la columna entera en horizontal, por el hueco entre tablas
    const leftward = nodes[chain[0]].layer > nodes[chain[chain.length - 1]].layer;
    const pts: Point[] = [];
    for (const n of chain) {
      if (!nodes[n].dummy) continue;
      const left = { x: nodes[n].layer * step, y: centre(n) - minY };
      const right = { x: left.x + colWidth, y: left.y };
      pts.push(...(leftward ? [right, left] : [left, right]));
    }
    paths.set(edge, pts);
  });
  return { nodes: placed, paths, width: depth * step + colWidth, height: maxY - minY };
}

/** En vertical se calcula la disposición horizontal con las tablas giradas y se gira el resultado. */
function layoutComponent(comp: Component, byKey: Map<string, Item>, edges: Edge[], vertical: boolean): ComponentLayout {
  if (!vertical) return layoutComponentLR(comp, byKey, edges);
  const turned = new Map([...byKey].map(([k, i]) => [k, { key: k, w: i.h, h: i.w }]));
  const r = layoutComponentLR(comp, turned, edges);
  const nodes = new Map<string, Placed>();
  r.nodes.forEach((q, k) => nodes.set(k, { key: k, x: q.y, y: q.x, w: q.h, h: q.w }));
  const paths = new Map<number, Point[]>();
  r.paths.forEach((pts, e) => paths.set(e, pts.map((q) => ({ x: q.y, y: q.x }))));
  return { nodes, paths, width: r.height, height: r.width };
}

/** Recuadro de un dominio: las tablas que lo forman van dentro. */
export interface GroupBox {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  keys: string[];
}

export interface LayoutOptions {
  /** Capas de arriba abajo en lugar de de izquierda a derecha. */
  vertical?: boolean;
  /** Dominio de cada tabla (clave de tabla → id de grupo). Sin esto no hay recuadros. */
  groups?: Map<string, string>;
}

export const GROUP_PAD = 26;
export const GROUP_TITLE = 38;

export interface Layout {
  nodes: Map<string, Placed>;
  /** Recuadros de los dominios, vacío si no se agrupa. */
  boxes: GroupBox[];
  /** Puntos de paso de cada relación (mismo índice que la lista de entrada), de la tabla `from` a la `to`. */
  waypoints: Point[][];
  width: number;
  height: number;
}

function layoutPlain(items: Item[], relations: Edge[], vertical: boolean): Layout {
  const byKey = new Map(items.map((i) => [i.key, i]));
  const waypoints: Point[][] = relations.map(() => []);
  const edgeIdx = relations
    .map((_, i) => i)
    .filter((i) => relations[i].from !== relations[i].to && byKey.has(relations[i].from) && byKey.has(relations[i].to));

  // componentes conexos: cada grupo de tablas relacionadas se ordena por separado
  const parent = new Map(items.map((i) => [i.key, i.key]));
  const find = (k: string): string => {
    while (parent.get(k) !== k) {
      parent.set(k, parent.get(parent.get(k)!)!);
      k = parent.get(k)!;
    }
    return k;
  };
  edgeIdx.forEach((i) => parent.set(find(relations[i].from), find(relations[i].to)));
  const groups = new Map<string, Component>();
  const linked = new Set(edgeIdx.flatMap((i) => [relations[i].from, relations[i].to]));
  for (const it of items) {
    if (!linked.has(it.key)) continue;
    const root = find(it.key);
    if (!groups.has(root)) groups.set(root, { keys: [], edgeIdx: [] });
    groups.get(root)!.keys.push(it.key);
  }
  edgeIdx.forEach((i) => groups.get(find(relations[i].from))!.edgeIdx.push(i));
  const laid = [...groups.values()]
    .sort((a, b) => b.keys.length - a.keys.length || a.keys[0].localeCompare(b.keys[0]))
    .map((c) => layoutComponent(c, byKey, relations, vertical));

  const nodes = new Map<string, Placed>();
  let width = 0;
  let height = 0;
  if (laid.length) {
    // los grupos se acomodan en filas: el diagrama queda compacto y no una tira interminable
    const area = laid.reduce((s, g) => s + (g.width + COMP_GAP) * (g.height + COMP_GAP), 0);
    const target = Math.max(laid[0].width, Math.sqrt(area) * 1.6);
    let x = 0;
    let y = 0;
    let rowH = 0;
    for (const g of laid) {
      if (x > 0 && x + g.width > target) {
        x = 0;
        y += rowH + COMP_GAP;
        rowH = 0;
      }
      const dx = x;
      const dy = y;
      g.nodes.forEach((p, k) => nodes.set(k, { ...p, x: p.x + dx, y: p.y + dy }));
      g.paths.forEach((pts, edge) => (waypoints[edge] = pts.map((q) => ({ x: q.x + dx, y: q.y + dy }))));
      width = Math.max(width, x + g.width);
      height = Math.max(height, y + g.height);
      rowH = Math.max(rowH, g.height);
      x += g.width + COMP_GAP;
    }
  }

  const isolated = items.filter((i) => !linked.has(i.key));
  if (isolated.length) {
    const cell = Math.max(...isolated.map((i) => i.w)) + 40;
    const perRow = Math.max(1, Math.min(8, Math.floor(Math.max(width, cell * 3) / cell)));
    const top = laid.length ? height + 70 : 0;
    const rowHeights: number[] = [];
    isolated.forEach((it, i) => {
      const r = Math.floor(i / perRow);
      rowHeights[r] = Math.max(rowHeights[r] ?? 0, it.h);
    });
    const rowTop = rowHeights.map((_, r) => top + rowHeights.slice(0, r).reduce((a, h) => a + h + GAP_Y, 0));
    isolated.forEach((it, i) => {
      const r = Math.floor(i / perRow);
      nodes.set(it.key, { key: it.key, x: (i % perRow) * cell, y: rowTop[r], w: it.w, h: it.h });
    });
    width = Math.max(width, perRow * cell - 40);
    height = rowTop[rowTop.length - 1] + rowHeights[rowHeights.length - 1];
  }
  return { nodes, boxes: [], waypoints, width, height };
}

/** Disposición del diagrama; con `groups` cada dominio se ordena por dentro y los dominios se ordenan entre sí. */
export function layoutDiagram(items: Item[], relations: Edge[], options: LayoutOptions = {}): Layout {
  const vertical = options.vertical ?? false;
  const of = options.groups;
  const ids = of ? new Set(items.map((i) => of.get(i.key) ?? "~other")) : new Set<string>();
  if (!of || ids.size < 2) return layoutPlain(items, relations, vertical);

  const groupOf = (k: string) => of.get(k) ?? "~other";
  const inner = new Map<string, { items: Item[]; rels: number[] }>();
  for (const it of items) {
    const g = groupOf(it.key);
    if (!inner.has(g)) inner.set(g, { items: [], rels: [] });
    inner.get(g)!.items.push(it);
  }
  const known = new Set(items.map((i) => i.key));
  const crossing = new Map<string, Edge>();
  relations.forEach((r, i) => {
    if (r.from === r.to || !known.has(r.from) || !known.has(r.to)) return;
    const a = groupOf(r.from);
    const b = groupOf(r.to);
    if (a === b) inner.get(a)!.rels.push(i);
    else crossing.set(`${a}\u0000${b}`, { from: a, to: b });
  });

  const built = new Map<string, { lay: Layout; rels: number[] }>();
  for (const [g, v] of inner) built.set(g, { lay: layoutPlain(v.items, v.rels.map((i) => relations[i]), vertical), rels: v.rels });
  const metaItems = [...built].map(([g, b]) => ({
    key: g,
    w: b.lay.width + GROUP_PAD * 2,
    h: b.lay.height + GROUP_TITLE + GROUP_PAD,
  }));
  const meta = layoutPlain(metaItems, [...crossing.values()], vertical);

  const nodes = new Map<string, Placed>();
  const waypoints: Point[][] = relations.map(() => []);
  const boxes: GroupBox[] = [];
  for (const [g, b] of built) {
    const at = meta.nodes.get(g)!;
    const dx = at.x + GROUP_PAD;
    const dy = at.y + GROUP_TITLE;
    b.lay.nodes.forEach((p, k) => nodes.set(k, { ...p, x: p.x + dx, y: p.y + dy }));
    b.rels.forEach((orig, n) => (waypoints[orig] = b.lay.waypoints[n].map((q) => ({ x: q.x + dx, y: q.y + dy }))));
    boxes.push({ id: g, x: at.x, y: at.y, w: at.w, h: at.h, keys: inner.get(g)!.items.map((i) => i.key) });
  }
  return { nodes, boxes, waypoints, width: meta.width, height: meta.height };
}

export interface Anchor {
  x: number;
  y: number;
  /** Lado del que sale la línea: -1 izquierda (o arriba), 1 derecha (o abajo). */
  side: -1 | 1;
  /** Eje por el que sale: «x» (por los costados, lo normal) o «y» (por arriba o abajo). */
  axis?: "x" | "y";
}

/** Fila (índice entre las columnas dibujadas) donde se ancla una relación; si la columna no se ve, la cabecera. */
export function anchorRow(table: ErTable, mode: ColumnMode, columns: string[], expanded = false): number {
  const visible = visibleColumns(table, mode, expanded).columns;
  for (const c of columns) {
    const i = visible.findIndex((v) => v.name === c);
    if (i >= 0) return i;
  }
  return -1;
}

export function anchorY(node: Placed, row: number): number {
  return row < 0 ? node.y + HEADER_HEIGHT / 2 : node.y + HEADER_HEIGHT + row * ROW_HEIGHT + ROW_HEIGHT / 2;
}

/** Extremos de la línea de una relación: se conectan los lados enfrentados de las dos tablas. */
export function relationEnds(
  from: Placed,
  fromRow: number,
  to: Placed,
  toRow: number,
  vertical = false,
): { a: Anchor; b: Anchor } {
  if (vertical && Math.abs(from.y + from.h / 2 - (to.y + to.h / 2)) >= 1) {
    // las capas van de arriba abajo: la línea sale por el borde de arriba o de abajo, a mitad de la tabla
    const fromIsBelow = from.y > to.y;
    return {
      a: { x: from.x + from.w / 2, y: fromIsBelow ? from.y : from.y + from.h, side: fromIsBelow ? -1 : 1, axis: "y" },
      b: { x: to.x + to.w / 2, y: fromIsBelow ? to.y + to.h : to.y, side: fromIsBelow ? 1 : -1, axis: "y" },
    };
  }
  const fromCentre = from.x + from.w / 2;
  const toCentre = to.x + to.w / 2;
  if (Math.abs(fromCentre - toCentre) < 1) {
    // misma columna: las dos salen por la derecha y se curvan hacia fuera
    return {
      a: { x: from.x + from.w, y: anchorY(from, fromRow), side: 1 },
      b: { x: to.x + to.w, y: anchorY(to, toRow), side: 1 },
    };
  }
  const fromIsRight = fromCentre > toCentre;
  return {
    a: { x: fromIsRight ? from.x : from.x + from.w, y: anchorY(from, fromRow), side: fromIsRight ? -1 : 1 },
    b: { x: fromIsRight ? to.x + to.w : to.x, y: anchorY(to, toRow), side: fromIsRight ? 1 : -1 },
  };
}

export function relationPath(a: Anchor, b: Anchor, via: Point[] = []): string {
  const vertical = a.axis === "y";
  if (via.length === 0) {
    if (vertical) {
      const dy = Math.max(40, Math.abs(b.y - a.y) / 2);
      return `M ${a.x} ${a.y} C ${a.x} ${a.y + a.side * dy}, ${b.x} ${b.y + b.side * dy}, ${b.x} ${b.y}`;
    }
    const dx = Math.max(40, Math.abs(b.x - a.x) / 2);
    return `M ${a.x} ${a.y} C ${a.x + a.side * dx} ${a.y}, ${b.x + b.side * dx} ${b.y}, ${b.x} ${b.y}`;
  }
  // curva suave por cada punto de paso, con las tangentes en el sentido de las capas
  const pts: Point[] = [a, ...via, b];
  let d = `M ${a.x} ${a.y}`;
  for (let i = 1; i < pts.length; i++) {
    const p = pts[i - 1];
    const q = pts[i];
    if (vertical) {
      const my = (p.y + q.y) / 2;
      d += ` C ${p.x} ${my}, ${q.x} ${my}, ${q.x} ${q.y}`;
    } else {
      const mx = (p.x + q.x) / 2;
      d += ` C ${mx} ${p.y}, ${mx} ${q.y}, ${q.x} ${q.y}`;
    }
  }
  return d;
}

export function relationKeys(r: ErRelation): { from: string; to: string } {
  return { from: tableKey(r.fromSchema, r.fromTable), to: tableKey(r.toSchema, r.toTable) };
}

/** Diagrama como texto `erDiagram` de Mermaid, para pegarlo en documentación. */
export function toMermaid(tables: ErTable[], relations: ErRelation[]): string {
  const id = (t: { schema: string; name: string } | { schema: string; table: string }) =>
    ("name" in t ? `${t.schema}_${t.name}` : `${t.schema}_${t.table}`).replace(/[^A-Za-z0-9_]/g, "_");
  const lines = ["erDiagram"];
  for (const r of relations) {
    const left = r.optional ? "|o" : "||";
    const right = r.oneToOne ? "o|" : "o{";
    // «padre ||--o{ hijo»: el padre es la tabla referenciada; con clave opcional el hijo puede no tener padre
    lines.push(
      `    ${id({ schema: r.toSchema, table: r.toTable })} ${left}--${right} ${id({ schema: r.fromSchema, table: r.fromTable })} : "${r.name}"`,
    );
  }
  for (const t of tables) {
    lines.push(`    ${id(t)} {`);
    for (const c of t.columns) {
      const type = c.dataType.replace(/[^A-Za-z0-9_]/g, "_").replace(/_+$/g, "") || "type";
      lines.push(`        ${type} ${c.name.replace(/[^A-Za-z0-9_]/g, "_")}${c.primaryKey ? " PK" : c.foreignKey ? " FK" : ""}`);
    }
    lines.push("    }");
  }
  return lines.join("\n") + "\n";
}
