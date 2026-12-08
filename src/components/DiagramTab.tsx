import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api, errorText, type ErGraph, type ErRelation, type ErTable } from "../api";
import { copyText } from "../clipboard";
import { standaloneSvg, svgToPngBase64, textToBase64 } from "../diagramImage";
import { loadPositions, positionsKey, savePositions } from "../erPositions";
import { CORE_GROUP, groupTables, OTHER_GROUP, type Grouping } from "../erGroups";
import {
  anchorRow,
  GROUP_TITLE,
  HEADER_HEIGHT,
  layoutDiagram,
  nodeHeight,
  nodeWidth,
  relationEnds,
  relationKeys,
  relationPath,
  ROW_HEIGHT,
  tableKey,
  toMermaid,
  visibleColumns,
  type Anchor,
  type ColumnMode,
  type Placed,
} from "../erLayout";
import Icon from "./Icon";
import { t } from "../i18n";

interface Props {
  connId: string;
  schema: string;
  /** Con tabla: esa tabla y las que se relacionan con ella; sin tabla: todo el esquema. */
  table?: string;
  production: boolean;
  onOpenTable: (schema: string, table: string) => void;
  onOpenDdl?: (schema: string, table: string) => void;
  /** Tablas leídas de un script: se dibujan sin base de datos y `onOpenTable` lleva a su definición. */
  model?: ErGraph;
}

interface View {
  x: number;
  y: number;
  k: number;
}

const MIN_ZOOM = 0.15;
const MAX_ZOOM = 2.5;
const FIT_PADDING = 40;

/** Color de la cabecera: el esquema abierto en azul y los demás repartidos por el círculo cromático. */
function schemaHue(name: string, current: string): number {
  if (name === current) return 215;
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return h;
}

function clip(text: string, max: number): string {
  return text.length > max ? text.slice(0, max - 1) + "…" : text;
}

/** Símbolo de cardinalidad en el extremo de una línea (notación de pata de gallo). */
function Mark({ at, kind }: { at: Anchor; kind: "many" | "one" | "zero-one" | "exactly-one" }) {
  const { x, y, side } = at;
  const up = at.axis === "y";
  // «along» avanza por la línea desde la tabla; «across» es el ancho de la marca
  const pt = (along: number, across: number) => (up ? `${x + across} ${y + side * along}` : `${x + side * along} ${y + across}`);
  const cx = (along: number) => (up ? x : x + side * along);
  const cy = (along: number) => (up ? y + side * along : y);
  return (
    <g className="er-mark">
      {kind === "many" && <path d={`M ${pt(13, 0)} L ${pt(0, -6)} M ${pt(13, 0)} L ${pt(0, 0)} M ${pt(13, 0)} L ${pt(0, 6)}`} />}
      {(kind === "one" || kind === "exactly-one" || kind === "zero-one") && <path d={`M ${pt(8, -5)} L ${pt(8, 5)}`} />}
      {kind === "exactly-one" && <path d={`M ${pt(13, -5)} L ${pt(13, 5)}`} />}
      {kind === "zero-one" && <circle cx={cx(15)} cy={cy(15)} r={4} />}
    </g>
  );
}

/** Color de un dominio: se reparte por el círculo cromático según su posición. */
function groupHue(index: number): number {
  return (index * 137.5 + 20) % 360;
}

/** Diagrama entidad-relación de un esquema o de una tabla y sus vecinas. */
export default function DiagramTab({ connId, schema: schema0, table: table0, production, onOpenTable, onOpenDdl, model }: Props) {
  // El alcance puede cambiar dentro de la pestaña: de todo el esquema a una tabla y sus vecinas, y de una tabla a otra.
  const [scope, setScope] = useState<{ schema: string; table?: string }>({ schema: schema0, table: table0 });
  const { schema, table } = scope;
  const [loaded, setGraph] = useState<ErGraph | null>(null);
  const graph = model ?? loaded;
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [columnMode, setColumnMode] = useState<ColumnMode>(model ? "all" : "keys");
  /** Tablas abiertas a mano para ver todas sus columnas. */
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  /** Dónde estaba en pantalla la tabla que se abre o se recoge, para que no salte al recolocarse el resto. */
  const keepInPlace = useRef<{ key: string; x: number; y: number } | null>(null);
  const [direction, setDirection] = useState<"auto" | "h" | "v">("auto");
  const [grouping, setGrouping] = useState<Grouping>("none");
  const [depth, setDepth] = useState(1);
  const [reload, setReload] = useState(0);
  const [selected, setSelected] = useState<string | null>(null);
  const [moved, setMoved] = useState<Record<string, { x: number; y: number }>>({});
  const [view, setView] = useState<View>({ x: 0, y: 0, k: 1 });
  const [size, setSize] = useState({ w: 800, h: 500 });
  const [copied, setCopied] = useState(false);
  const [hovered, setHovered] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [relayout, setRelayout] = useState(0);
  const [exporting, setExporting] = useState<"svg" | "png" | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const host = useRef<HTMLDivElement>(null);
  const fitted = useRef(false);
  const drag = useRef<
    | { kind: "pan"; sx: number; sy: number; vx: number; vy: number }
    | { kind: "node"; key: string; sx: number; sy: number; nx: number; ny: number; moved: boolean }
    | null
  >(null);

  const fromModel = model !== undefined;
  useEffect(() => {
    if (fromModel) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    api
      .erGraph(connId, schema, table ?? null, depth)
      .then((g) => {
        if (cancelled) return;
        setGraph(g);
        setSelected(null);
        fitted.current = false;
      })
      .catch((e) => !cancelled && setError(errorText(e)))
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [connId, schema, table, depth, reload, fromModel]);

  // En un modelo se vuelve a encajar cuando aparecen o desaparecen tablas, no con cada cambio de una columna.
  const modelTables = useRef("");
  useEffect(() => {
    if (!model) return;
    const names = model.tables.map((tb) => tableKey(tb.schema, tb.name)).join("\n");
    if (names === modelTables.current) return;
    modelTables.current = names;
    fitted.current = false;
  }, [model]);

  // El lienzo ocupa todo el espacio libre: se mide para poder encajar el diagrama.
  useLayoutEffect(() => {
    const el = host.current;
    if (!el) return;
    const measure = () => setSize({ w: Math.max(200, el.clientWidth), h: Math.max(200, el.clientHeight) });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const tables = graph?.tables ?? [];
  const byKey = useMemo(() => new Map(tables.map((tb) => [tableKey(tb.schema, tb.name), tb])), [tables]);

  const domains = useMemo(() => groupTables(grouping, tables, graph?.relations ?? []), [grouping, tables, graph]);

  const build = useCallback(
    (v: boolean, open?: ReadonlySet<string>) =>
      layoutDiagram(
        tables.map((tb) => {
          const key = tableKey(tb.schema, tb.name);
          return { key, w: nodeWidth(columnMode), h: nodeHeight(tb, columnMode, open?.has(key)) };
        }),
        (graph?.relations ?? []).map(relationKeys),
        { vertical: v, groups: domains?.of },
      ),
    [tables, graph, columnMode, domains],
  );
  const layoutH = useMemo(() => (direction === "v" ? null : build(false)), [build, direction]);
  const layoutV = useMemo(() => (direction === "h" ? null : build(true)), [build, direction]);
  // En automático gana la disposición que se ve más grande en la ventana; la horizontal si hay poca diferencia.
  const zoomFor = (l: { width: number; height: number }) =>
    Math.min(1, (size.w - FIT_PADDING * 2) / Math.max(1, l.width), (size.h - FIT_PADDING * 2) / Math.max(1, l.height));
  const vertical = direction === "v" || (direction === "auto" && !!layoutH && !!layoutV && zoomFor(layoutV) > zoomFor(layoutH) * 1.15);
  // El sentido se decide con las tablas recogidas: abrir una no debe girar el diagrama entero.
  const layout = useMemo(
    () => (expanded.size > 0 ? build(vertical, expanded) : (vertical ? layoutV : layoutH)!),
    [build, expanded, vertical, layoutH, layoutV],
  );
  const groupIndex = useMemo(() => new Map(layout.boxes.map((g, i) => [g.id, i])), [layout]);
  const groupName = (id: string) =>
    id === CORE_GROUP ? t("Núcleo") : id === OTHER_GROUP ? t("Otras tablas") : (domains?.labels.get(id) ?? id);

  const place = useCallback(
    (key: string): Placed | undefined => {
      const base = layout.nodes.get(key);
      if (!base) return undefined;
      const m = moved[key];
      return m ? { ...base, x: m.x, y: m.y } : base;
    },
    [layout, moved],
  );

  useLayoutEffect(() => {
    const kept = keepInPlace.current;
    keepInPlace.current = null;
    const p = kept && place(kept.key);
    if (kept && p) setView((v) => ({ ...v, x: kept.x - p.x * v.k, y: kept.y - p.y * v.k }));
  }, [place]);

  const toggleExpanded = (key: string) => {
    const p = place(key);
    if (p) keepInPlace.current = { key, x: view.x + p.x * view.k, y: view.y + p.y * view.k };
    setExpanded((current) => {
      const next = new Set(current);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  };

  const fit = useCallback(() => {
    const boxes = [...layout.nodes.keys()].map((k) => place(k)!).filter(Boolean);
    if (boxes.length === 0) return;
    const all = [...boxes, ...layout.boxes];
    const x0 = Math.min(...all.map((b) => b.x));
    const y0 = Math.min(...all.map((b) => b.y));
    const x1 = Math.max(...all.map((b) => b.x + b.w));
    const y1 = Math.max(...all.map((b) => b.y + b.h));
    const k = Math.min(1, Math.max(MIN_ZOOM, Math.min((size.w - FIT_PADDING * 2) / (x1 - x0), (size.h - FIT_PADDING * 2) / (y1 - y0))));
    setView({ k, x: (size.w - (x1 - x0) * k) / 2 - x0 * k, y: (size.h - (y1 - y0) * k) / 2 - y0 * k });
  }, [layout, place, size]);

  // «Reordenar»: se descartan las posiciones movidas a mano y se vuelve a encajar.
  useEffect(() => {
    if (relayout > 0) fit();
    // solo cuando se pide reordenar
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [relayout]);

  // Al cargar un diagrama nuevo (o cambiar entre claves y todas las columnas) se encaja en pantalla.
  useEffect(() => {
    if (!graph || fitted.current) return;
    // Un modelo restaurado en una pestaña oculta todavía no tiene tamaño: se encaja al mostrarse.
    if (fromModel && !host.current?.clientWidth) return;
    fitted.current = true;
    fit();
  }, [graph, fit]);
  // Posiciones movidas a mano: se recuperan las guardadas si el diagrama tiene la misma forma; si no, se parte del orden
  // automático. Al cambiar la forma (columnas visibles, sentido o dominios) también se vuelve a encajar.
  const storeKey = positionsKey(connId, schema, table);
  const shape = { columns: columnMode, vertical, grouping };
  const shapeSeen = useRef<string | null>(null);
  useEffect(() => {
    if (!graph) return;
    const id = `${columnMode}|${vertical}|${grouping}`;
    const changed = shapeSeen.current !== null && shapeSeen.current !== id;
    shapeSeen.current = id;
    setMoved(loadPositions(storeKey, shape, new Set(graph.tables.map((tb) => tableKey(tb.schema, tb.name)))));
    if (changed) fit();
    // solo al cambiar el diagrama o su forma
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [graph, columnMode, vertical, grouping]);

  const zoomAt = useCallback((factor: number, cx: number, cy: number) => {
    setView((v) => {
      const k = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, v.k * factor));
      const f = k / v.k;
      return { k, x: cx - (cx - v.x) * f, y: cy - (cy - v.y) * f };
    });
  }, []);

  // La rueda del ratón debe poder cancelar el desplazamiento de la página: oyente no pasivo.
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = el.getBoundingClientRect();
      zoomAt(e.deltaY < 0 ? 1.12 : 1 / 1.12, e.clientX - r.left, e.clientY - r.top);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [zoomAt]);

  const centerOn = (key: string) => {
    const p = place(key);
    if (!p) return;
    const k = Math.min(MAX_ZOOM, Math.max(view.k, 0.8));
    setView({ k, x: size.w / 2 - (p.x + p.w / 2) * k, y: size.h / 2 - (p.y + p.h / 2) * k });
    setSelected(key);
  };
  const needle = query.trim().toLowerCase();
  const matches = useMemo(
    () => (needle ? new Set(tables.filter((tb) => tb.name.toLowerCase().includes(needle)).map((tb) => tableKey(tb.schema, tb.name))) : null),
    [needle, tables],
  );
  const onSearchKey = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") setQuery("");
    if (e.key === "Enter" && matches && matches.size > 0) centerOn([...matches].sort()[0]);
  };

  const startPan = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
    drag.current = { kind: "pan", sx: e.clientX, sy: e.clientY, vx: view.x, vy: view.y };
    setSelected(null);
  };
  const startNode = (e: React.PointerEvent, key: string) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
    const p = place(key)!;
    drag.current = { kind: "node", key, sx: e.clientX, sy: e.clientY, nx: p.x, ny: p.y, moved: false };
    setSelected(key);
  };
  const onMove = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    if (d.kind === "pan") {
      setView((v) => ({ ...v, x: d.vx + (e.clientX - d.sx), y: d.vy + (e.clientY - d.sy) }));
    } else {
      const dx = (e.clientX - d.sx) / view.k;
      const dy = (e.clientY - d.sy) / view.k;
      if (Math.abs(dx) + Math.abs(dy) > 2) d.moved = true;
      setMoved((m) => ({ ...m, [d.key]: { x: d.nx + dx, y: d.ny + dy } }));
    }
  };
  const endDrag = () => {
    const d = drag.current;
    drag.current = null;
    if (d?.kind === "node" && d.moved) setMoved((m) => (savePositions(storeKey, shape, m), m));
  };

  const relations = graph?.relations ?? [];
  const selectedTable: ErTable | undefined = selected ? byKey.get(selected) : undefined;
  const touches = (r: ErRelation, key: string) => {
    const k = relationKeys(r);
    return k.from === key || k.to === key;
  };

  const copyMermaid = async () => {
    if (!graph) return;
    setCopied(await copyText(toMermaid(graph.tables, graph.relations)));
    setTimeout(() => setCopied(false), 1500);
  };

  const exportImage = async (format: "svg" | "png") => {
    const svg = host.current?.querySelector<SVGSVGElement>("svg.er-svg");
    const world = svg?.querySelector<SVGGElement>(":scope > g.er-world");
    if (!svg || !world || !graph) return;
    setError(null);
    setSaved(null);
    // se dibuja con todo el detalle aunque el zoom actual lo simplifique
    setExporting(format);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    try {
      const bb = world.getBBox();
      const bg = getComputedStyle(host.current!).backgroundColor;
      const image = standaloneSvg(world, { x: bb.x, y: bb.y, w: bb.width, h: bb.height }, bg && bg !== "rgba(0, 0, 0, 0)" ? bg : "#ffffff");
      const data = format === "svg" ? textToBase64(image.svg) : await svgToPngBase64(image);
      const name = `er-${(table ?? schema).replace(/[^\w.-]+/g, "_")}`;
      const file = await api.saveImageFile(data, name, format);
      if (file) setSaved(file.name);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setExporting(null);
    }
  };

  const nodeHue = (tbSchema: string, key: string) => {
    const g = domains?.of.get(key);
    const i = g !== undefined ? groupIndex.get(g) : undefined;
    return i !== undefined && g !== OTHER_GROUP ? groupHue(i) : schemaHue(tbSchema, schema);
  };
  const focus = selected ?? hovered;
  const lod = view.k < 0.5 && !exporting;

  // minimapa: el mundo entero y el trozo que se ve
  const boxes = [...layout.nodes.keys()].map((k) => place(k)!).filter(Boolean);
  const mini = (() => {
    if (boxes.length === 0) return null;
    const x0 = Math.min(...boxes.map((b) => b.x)) - 30;
    const y0 = Math.min(...boxes.map((b) => b.y)) - 30;
    const x1 = Math.max(...boxes.map((b) => b.x + b.w)) + 30;
    const y1 = Math.max(...boxes.map((b) => b.y + b.h)) + 30;
    return { x0, y0, w: x1 - x0, h: y1 - y0 };
  })();
  const onMiniClick = (e: React.MouseEvent<SVGSVGElement>) => {
    if (!mini) return;
    const r = e.currentTarget.getBoundingClientRect();
    const wx = mini.x0 + ((e.clientX - r.left) / r.width) * mini.w;
    const wy = mini.y0 + ((e.clientY - r.top) / r.height) * mini.h;
    setView((v) => ({ ...v, x: size.w / 2 - wx * v.k, y: size.h / 2 - wy * v.k }));
  };

  const incoming = selected ? relations.filter((r) => relationKeys(r).to === selected && relationKeys(r).from !== selected) : [];
  const outgoing = selected ? relations.filter((r) => relationKeys(r).from === selected) : [];

  return (
    <div className={"tab-body" + (production ? " is-prod" : "")}>
      <div className="toolbar wrap">
        {!model && (
          <span className="chip chip-plain">
            <Icon name="foreign" size={13} /> {table ? `${schema}.${table}` : schema}
          </span>
        )}
        {table && (
          <button className="small" onClick={() => setScope({ schema })} title={t("Dibuja todas las tablas del esquema")}>
            <Icon name="database" size={12} /> {t("Todo el esquema")}
          </button>
        )}
        {graph && (
          <span className="muted">
            {t("{tables} tablas · {relations} relaciones", { tables: graph.tables.length, relations: graph.relations.length })}
          </span>
        )}
        <span className="spacer" />
        {table && (
          <label className="ops-auto" title={t("Cuántos saltos de clave foránea se siguen desde la tabla")}>
            {t("Saltos")}
            <select value={depth} onChange={(e) => setDepth(Number(e.target.value))} aria-label={t("Saltos")}>
              {[1, 2, 3].map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </label>
        )}
        <input
          className="er-search"
          type="search"
          value={query}
          placeholder={t("Buscar tabla…")}
          aria-label={t("Buscar tabla")}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onSearchKey}
        />
        <label className="ops-auto" title={t("Cuántas columnas se dibujan en cada tabla")}>
          {t("Columnas")}
          <select value={columnMode} onChange={(e) => setColumnMode(e.target.value as ColumnMode)} aria-label={t("Columnas")}>
            <option value="keys">{t("Claves")}</option>
            <option value="all">{t("Todas")}</option>
            <option value="names">{t("Solo nombres")}</option>
          </select>
        </label>
        <label className="ops-auto" title={t("Sentido en el que se leen las relaciones")}>
          {t("Dirección")}
          <select value={direction} onChange={(e) => setDirection(e.target.value as "auto" | "h" | "v")} aria-label={t("Dirección")}>
            <option value="auto">{t("Automática")}</option>
            <option value="h">{t("Horizontal")}</option>
            <option value="v">{t("Vertical")}</option>
          </select>
        </label>
        <label className="ops-auto" title={t("Agrupa las tablas en recuadros por dominio")}>
          {t("Agrupar")}
          <select value={grouping} onChange={(e) => setGrouping(e.target.value as Grouping)} aria-label={t("Agrupar")}>
            <option value="none">{t("Sin agrupar")}</option>
            <option value="prefix">{t("Por prefijo")}</option>
            <option value="relations">{t("Por relaciones")}</option>
          </select>
        </label>
        <button
          onClick={() => {
            setMoved({});
            savePositions(storeKey, shape, {});
            setRelayout((n) => n + 1);
          }}
          title={t("Vuelve a la disposición automática y encaja el diagrama")}
        >
          <Icon name="refresh" size={13} /> {t("Reordenar")}
        </button>
        <button onClick={fit} title={t("Encajar el diagrama en la ventana")}>
          <Icon name="search" size={13} /> {t("Encajar")}
        </button>
        <button className="icon-btn" aria-label={t("Acercar")} onClick={() => zoomAt(1.25, size.w / 2, size.h / 2)}>
          <Icon name="plus" size={13} />
        </button>
        <button className="icon-btn" aria-label={t("Alejar")} onClick={() => zoomAt(1 / 1.25, size.w / 2, size.h / 2)}>
          <span aria-hidden>−</span>
        </button>
        <button onClick={() => void copyMermaid()} disabled={!graph} title={t("Copia el diagrama como texto erDiagram de Mermaid")}>
          <Icon name="copy" size={13} /> {copied ? t("Copiado") : t("Copiar Mermaid")}
        </button>
        <button onClick={() => void exportImage("svg")} disabled={!graph || exporting !== null} title={t("Guarda el diagrama como imagen vectorial")}>
          <Icon name="download" size={13} /> SVG
        </button>
        <button onClick={() => void exportImage("png")} disabled={!graph || exporting !== null} title={t("Guarda el diagrama como imagen PNG")}>
          <Icon name="download" size={13} /> PNG
        </button>
        {saved && <span className="chip chip-plain">{t("Guardado")}: {saved}</span>}
        {!model && (
          <button onClick={() => setReload((r) => r + 1)} disabled={loading}>
            <Icon name="refresh" size={13} /> {t("Refrescar")}
          </button>
        )}
      </div>

      {error && (
        <div className="alert alert-error">
          <Icon name="alert" size={15} />
          <span>{error}</span>
        </div>
      )}
      {graph?.truncated && (
        <div className="alert alert-warn">
          <Icon name="alert" size={15} />
          <span>{t("Hay más de 150 tablas: se muestran las primeras. Abre el diagrama de una tabla para ver sus vecinas.")}</span>
        </div>
      )}

      <div className="er-host" ref={host}>
        {graph && graph.tables.length === 0 && !loading && (
          <div className="empty-hint">
            <p>{model ? t("Pega o escribe sentencias CREATE TABLE para ver el diagrama.") : t("Este esquema no tiene tablas.")}</p>
          </div>
        )}
        <svg
          className="er-svg"
          width={size.w}
          height={size.h}
          onPointerDown={startPan}
          onPointerMove={onMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          role="img"
          aria-label={t("Diagrama entidad-relación")}
        >
          <g className="er-world" transform={`translate(${view.x} ${view.y}) scale(${view.k})`}>
            {layout.boxes.map((g, i) => (
              <g
                key={g.id}
                className={"er-group" + (g.id === OTHER_GROUP ? " other" : "")}
                style={{ "--hue": groupHue(i) } as React.CSSProperties}
              >
                <rect x={g.x} y={g.y} width={g.w} height={g.h} rx={18} />
                <text x={g.x + 20} y={g.y + GROUP_TITLE / 2 + (lod ? 8 : 5)} className={lod ? "big" : ""}>
                  {groupName(g.id)}
                </text>
              </g>
            ))}
            {relations.map((r, idx) => {
              const keys = relationKeys(r);
              const from = place(keys.from);
              const to = place(keys.to);
              const fromTable = byKey.get(keys.from);
              const toTable = byKey.get(keys.to);
              if (!from || !to || !fromTable || !toTable) return null;
              const fromRow = anchorRow(fromTable, columnMode, r.fromColumns, expanded.has(keys.from));
              const toRow = anchorRow(toTable, columnMode, r.toColumns, expanded.has(keys.to));
              let a: Anchor;
              let b: Anchor;
              let path: string;
              if (keys.from === keys.to) {
                // autorreferencia: un bucle por el costado derecho
                const y1 = from.y + HEADER_HEIGHT + Math.max(fromRow, 0) * ROW_HEIGHT + ROW_HEIGHT / 2;
                const y2 = from.y + HEADER_HEIGHT + Math.max(toRow, 0) * ROW_HEIGHT + ROW_HEIGHT / 2;
                const x = from.x + from.w;
                a = { x, y: y1, side: 1 };
                b = { x, y: y2 === y1 ? y1 + ROW_HEIGHT : y2, side: 1 };
                path = `M ${a.x} ${a.y} C ${x + 60} ${a.y}, ${x + 60} ${b.y}, ${b.x} ${b.y}`;
              } else {
                ({ a, b } = relationEnds(from, fromRow, to, toRow, vertical));
                // los puntos de paso solo valen mientras ninguna de las dos tablas se haya movido a mano
                const via = moved[keys.from] || moved[keys.to] ? [] : (layout.waypoints[idx] ?? []);
                path = relationPath(a, b, via);
              }
              const active = !focus || keys.from === focus || keys.to === focus;
              return (
                <g
                  key={`${r.name}:${keys.from}`}
                  className={"er-edge" + (active ? "" : " dim") + (focus && active ? " hot" : "") + (domains && domains.of.get(keys.from) !== domains.of.get(keys.to) ? " far" : "")}
                >
                  <path d={path} className="er-line" />
                  <path d={path} className="er-hit" />
                  <Mark at={a} kind={r.oneToOne ? "zero-one" : "many"} />
                  <Mark at={b} kind={r.optional ? "zero-one" : "exactly-one"} />
                  <title>{`${r.fromTable}.${r.fromColumns.join(", ")} → ${r.toTable}.${r.toColumns.join(", ")}\nON DELETE ${r.onDelete} · ON UPDATE ${r.onUpdate}`}</title>
                </g>
              );
            })}
            {tables.map((tb) => {
              const key = tableKey(tb.schema, tb.name);
              const p = place(key);
              if (!p) return null;
              const open = expanded.has(key);
              const v = visibleColumns(tb, columnMode, open);
              const dim =
                (focus && focus !== key && !relations.some((r) => touches(r, key) && touches(r, focus))) ||
                (matches !== null && !matches.has(key));
              return (
                <g
                  key={key}
                  className={"er-node" + (selected === key ? " selected" : "") + (dim ? " dim" : "") + (matches?.has(key) ? " match" : "")}
                  style={{ "--hue": nodeHue(tb.schema, key) } as React.CSSProperties}
                  transform={`translate(${p.x} ${p.y})`}
                  onPointerDown={(e) => startNode(e, key)}
                  onPointerEnter={() => setHovered(key)}
                  onPointerLeave={() => setHovered((h) => (h === key ? null : h))}
                  onDoubleClick={() => onOpenTable(tb.schema, tb.name)}
                >
                  <rect className="er-box" width={p.w} height={p.h} rx={10} />
                  <path className="er-head" d={`M 0 ${HEADER_HEIGHT} V 10 Q 0 0 10 0 H ${p.w - 10} Q ${p.w} 0 ${p.w} 10 V ${HEADER_HEIGHT} Z`} />
                  <path className="er-stripe" d={`M 0 4 Q 0 0 4 0 H ${p.w - 4} Q ${p.w} 0 ${p.w} 4 V 4 H 0 Z`} />
                  <text className={"er-title" + (lod ? " big" : "")} x={14} y={HEADER_HEIGHT / 2 + (lod ? 7 : 5)}>
                    {clip(tb.schema === schema ? tb.name : `${tb.schema}.${tb.name}`, columnMode === "names" ? (lod ? 13 : 17) : lod ? 20 : 26)}
                  </text>
                  {!lod && columnMode !== "names" && (
                    <text className="er-rows" x={p.w - 12} y={HEADER_HEIGHT / 2 + 4} textAnchor="end">
                      {tb.estimatedRows !== null && tb.estimatedRows > 0 ? `≈${tb.estimatedRows.toLocaleString()}` : ""}
                    </text>
                  )}
                  {!lod && columnMode !== "names" && <line className="er-sep" x1={0} x2={p.w} y1={HEADER_HEIGHT} y2={HEADER_HEIGHT} />}
                  {(lod ? [] : v.columns).map((c, i) => {
                    const y = HEADER_HEIGHT + i * ROW_HEIGHT + ROW_HEIGHT / 2 + 4 + 3;
                    return (
                      <g key={c.name} className={"er-col" + (c.primaryKey ? " pk" : c.foreignKey ? " fk" : "")}>
                        {(c.primaryKey || c.foreignKey) && (
                          <>
                            <rect className="er-pill" x={8} y={y - 11} width={22} height={13} rx={4} />
                            <text className="er-badge" x={19} y={y - 1} textAnchor="middle">
                              {c.primaryKey ? "PK" : "FK"}
                            </text>
                          </>
                        )}
                        <text className="er-name" x={38} y={y}>
                          {clip(c.name, 19)}
                          {c.nullable || c.primaryKey ? "" : "*"}
                        </text>
                        <text className="er-type" x={p.w - 12} y={y} textAnchor="end">
                          {clip(c.dataType, 16)}
                        </text>
                      </g>
                    );
                  })}
                  {!lod && columnMode !== "names" && (v.hidden > 0 || (open && !exporting && visibleColumns(tb, columnMode).hidden > 0)) && (
                    <g
                      className="er-toggle"
                      role="button"
                      aria-expanded={open}
                      onPointerDown={(e) => e.stopPropagation()}
                      onDoubleClick={(e) => e.stopPropagation()}
                      onClick={() => toggleExpanded(key)}
                    >
                      <rect x={1} y={p.h - 21} width={p.w - 2} height={20} rx={8} />
                      <text className="er-more" x={14} y={p.h - 7}>
                        {open ? t("Mostrar menos") : t("+{n} columnas más", { n: v.hidden })}
                      </text>
                    </g>
                  )}
                </g>
              );
            })}
          </g>
        </svg>
        {mini && boxes.length > 1 && (
          <svg className="er-mini" viewBox={`0 0 ${mini.w} ${mini.h}`} onClick={onMiniClick} aria-hidden>
            {boxes.map((b) => (
              <rect key={b.key} x={b.x - mini.x0} y={b.y - mini.y0} width={b.w} height={b.h} rx={8} className={b.key === selected ? "sel" : ""} />
            ))}
            <rect
              className="view"
              x={-view.x / view.k - mini.x0}
              y={-view.y / view.k - mini.y0}
              width={size.w / view.k}
              height={size.h / view.k}
            />
          </svg>
        )}
        {loading && <div className="loading">{t("Cargando…")}</div>}
      </div>

      <div className="statusbar er-status">
        {selectedTable ? (
          <>
            <strong>
              {selectedTable.schema}.{selectedTable.name}
            </strong>
            <span className="muted">
              {t("{n} columnas", { n: selectedTable.columns.length })}
              {outgoing.length > 0 && " · " + t("referencia a {list}", { list: outgoing.map((r) => r.toTable).join(", ") })}
              {incoming.length > 0 && " · " + t("referenciada por {list}", { list: incoming.map((r) => r.fromTable).join(", ") })}
            </span>
            <span className="spacer" />
            <button className="small" onClick={() => onOpenTable(selectedTable.schema, selectedTable.name)}>
              <Icon name={model ? "code" : "open"} size={12} /> {model ? t("Ver en el SQL") : t("Abrir datos")}
            </button>
            {onOpenDdl && (
              <button className="small" onClick={() => onOpenDdl(selectedTable.schema, selectedTable.name)}>
                <Icon name="code" size={12} /> {t("Ver DDL")}
              </button>
            )}
            {!model && (table === undefined || tableKey(selectedTable.schema, selectedTable.name) !== tableKey(schema, table)) && (
              <button className="small" onClick={() => setScope({ schema: selectedTable.schema, table: selectedTable.name })}>
                <Icon name="foreign" size={12} /> {t("Diagrama de esta tabla")}
              </button>
            )}
          </>
        ) : (
          <span className="muted">
            {model
              ? t("Arrastra el fondo para mover, la rueda hace zoom, arrastra una tabla para recolocarla, doble clic va a su SQL. * = no admite NULL.")
              : t("Arrastra el fondo para mover, la rueda hace zoom, arrastra una tabla para recolocarla, doble clic abre sus datos. * = no admite NULL.")}
          </span>
        )}
      </div>
    </div>
  );
}
