import { useEffect, useRef, useState } from "react";
import {
  api,
  errorText,
  profileOfSession,
  sessionKey,
  type ColumnInfo,
  type ConnectionProfile,
  type ObjectKind,
  type ObjectRef,
  type RelationInfo,
  type RelationKind,
  type SchemaInfo,
  type SessionInfo,
} from "../api";
import Icon, { type IconName } from "./Icon";
import ContextMenu, { type MenuItem } from "./ContextMenu";
import { ActionButton, Row } from "./TreeRow";
import MongoNode from "./MongoNode";
import RedisNode from "./RedisNode";
import DropDialog, { type DropRequest } from "./DropDialog";
import CreateDatabaseDialog, { type CreateDatabaseRequest } from "./CreateDatabaseDialog";
import { isFavorite, sameItem, type QuickAccess, type QuickItem } from "../quickAccess";
import { copyText } from "../clipboard";
import { t } from "../i18n";
import { databaseOfSession, type Engine } from "../api";
import { CATEGORIES, categoryOf, type Capability, engineCan, ENGINES, engineSpec, type EngineCategory } from "../engines";

/**
 * Las conexiones se agrupan por categoría y, dentro de ella, por motor. Solo se recuerdan el orden de las
 * categorías, el de los motores y cuáles carpetas están plegadas (por el id de la categoría o del motor).
 */
interface FolderPrefs {
  categories: EngineCategory[];
  order: Engine[];
  collapsed: string[];
}
const FOLDERS_KEY = "hyrax-sidebar-folders";
const CATEGORY_IDS = CATEGORIES.map((c) => c.id);
const ENGINE_IDS = ENGINES.map((e) => e.id);
const FOLDER_IDS: string[] = [...CATEGORY_IDS, ...ENGINE_IDS];

const categoryLabel = (id: EngineCategory) => CATEGORIES.find((c) => c.id === id)?.label ?? id;

/** Deja en `list` solo los valores válidos y sin repetir, y añade al final los que falten. */
function completed<T extends string>(list: unknown, all: T[]): T[] {
  const valid = Array.isArray(list) ? [...new Set((list as unknown[]).filter((v): v is T => all.includes(v as T)))] : [];
  for (const v of all) if (!valid.includes(v)) valid.push(v);
  return valid;
}

function loadFolderPrefs(): FolderPrefs {
  const fallback: FolderPrefs = { categories: [...CATEGORY_IDS], order: [...ENGINE_IDS], collapsed: [] };
  try {
    const raw = JSON.parse(localStorage.getItem(FOLDERS_KEY) ?? "null");
    if (raw && Array.isArray(raw.order)) {
      return {
        categories: completed(raw.categories, CATEGORY_IDS),
        order: completed(raw.order, ENGINE_IDS),
        collapsed: Array.isArray(raw.collapsed) ? (raw.collapsed as unknown[]).filter((v): v is string => FOLDER_IDS.includes(v as string)) : [],
      };
    }
  } catch {
    // Sin almacenamiento o con datos dañados: se usa el orden por omisión.
  }
  return fallback;
}

/** Mueve `id` una posición entre las carpetas visibles; devuelve el mismo orden si no puede moverse. */
export function moveWithin<T extends string>(order: T[], visible: T[], id: T, delta: -1 | 1): T[] {
  const from = order.indexOf(id);
  const neighbour = visible[visible.indexOf(id) + delta];
  if (from < 0 || neighbour === undefined) return order;
  const next = [...order];
  next.splice(from, 1);
  next.splice(next.indexOf(neighbour) + (delta > 0 ? 1 : 0), 0, id);
  return next;
}

const quoteIdent = (name: string) => `"${name.replace(/"/g, '""')}"`;

const NOUN: Record<RelationKind, string> = {
  table: "la tabla",
  view: "la vista",
  matview: "la vista materializada",
  foreign: "la tabla foránea",
};

const DROP_LABEL: Record<RelationKind, string> = {
  table: "Eliminar tabla…",
  view: "Eliminar vista…",
  matview: "Eliminar vista materializada…",
  foreign: "Eliminar tabla foránea…",
};

const KEYWORD: Record<RelationKind, string> = {
  table: "TABLE",
  view: "VIEW",
  matview: "MATERIALIZED VIEW",
  foreign: "FOREIGN TABLE",
};

type DropTarget =
  | { type: "object"; connId: string; schema: string; name: string; kind: RelationKind }
  | { type: "database"; profile: ConnectionProfile; database: string };

export interface RevealRequest {
  session: string;
  schema: string;
  table: string;
  kind: RelationKind;
  n: number;
}

export interface Shortcut {
  keys: string[];
  label: string;
  disabled?: boolean;
  run: () => void;
}

interface Props {
  profiles: ConnectionProfile[];
  connected: Record<string, SessionInfo>;
  selectedConn: string | null;
  theme: "auto" | "light" | "dark" | "warm";
  onCycleTheme: () => void;
  onSettings: () => void;
  onSelectConn: (id: string) => void;
  onConnect: (profileId: string, database: string, key: string) => Promise<boolean>;
  onDisconnect: (profileId: string) => void;
  /** Vuelve a abrir las sesiones con las credenciales guardadas; devuelve false si falló. */
  onReconnect: (profileId: string) => Promise<boolean>;
  /** Abre el formulario de conexión nueva, con el motor ya elegido si se pide desde su carpeta. */
  onNew: (engine?: Engine) => void;
  /** Esconder la barra para dar todo el ancho al contenido. */
  onHide?: () => void;
  /** Abre un modelo nuevo, que no pertenece a ninguna conexión. */
  onNewModel?: () => void;
  onEdit: (profile: ConnectionProfile) => void;
  /** Abre el diálogo de acceso para IA de una conexión. */
  onAiAccess?: (profile: ConnectionProfile) => void;
  /** Abre la visión general del acceso para IA. */
  onAiPanel?: () => void;
  onDelete: (profile: ConnectionProfile) => void;
  onOpenSql: (connId: string, sql?: string) => void;
  /** Abre el monitor de operaciones de una sesión de PostgreSQL. */
  onOpenOps: (connId: string) => void;
  /** Abre el diagrama ER de un esquema o de una tabla y sus vecinas. */
  onOpenDiagram: (connId: string, schema: string, table?: string) => void;
  /** Abre la revisión de diseño de un esquema o, con `null`, de toda la base. */
  onOpenReview: (connId: string, schema: string | null) => void;
  /** Abre el diálogo para comparar este esquema con otro. */
  onCompareSchema: (connId: string, schema: string) => void;
  onCompareTable: (connId: string, schema: string, table: string) => void;
  /** Diseñar una tabla nueva (sin `table`) o los cambios de una que existe. */
  onDesignTable: (connId: string, schema: string, table?: string) => void;
  onOpenTable: (connId: string, schema: string, table: string, kind: RelationKind) => void;
  onOpenDdl: (connId: string, schema: string, name: string, kind: ObjectKind) => void;
  onSetReadOnly: (key: string, enabled: boolean, confirm?: string) => Promise<void>;
  onObjectDropped: (connId: string, schema: string, name: string) => void;
  onDatabaseDropped: (profileId: string, database: string) => void;
  /** La pantalla de inicio pide abrir una conexión (n cambia en cada petición). */
  openRequest?: { id: string; n: number } | null;
  /** Despliega el árbol hasta una tabla o vista abierta desde un buscador (n cambia en cada petición). */
  reveal?: RevealRequest | null;
  /** Atajos de teclado que se enseñan al pie; al pulsarlos hacen lo mismo que el teclado. */
  shortcuts?: Shortcut[];
  /** Tablas y vistas favoritas y recientes, arriba del árbol. */
  quick?: QuickAccess;
  onOpenQuick?: (item: QuickItem) => void;
  onToggleFavorite?: (item: QuickItem) => void;
  onClearRecents?: () => void;
  /** Conexiones de MongoDB con la sesión abierta (por id de conexión). */
  mongoConnected?: Record<string, boolean>;
  onMongoConnect: (profileId: string) => Promise<boolean>;
  /** Conexiones de Redis con la sesión abierta (por id de conexión). */
  kvConnected?: Record<string, boolean>;
  /** Conexiones de Redis con la escritura habilitada (el resto está en solo lectura). */
  kvWritable?: Record<string, boolean>;
  mongoWritable?: Record<string, boolean>;
  onMongoSetReadOnly?: (profileId: string, database: string, readOnly: boolean, confirm?: string) => Promise<void>;
  onKvConnect: (profileId: string) => Promise<boolean>;
  onOpenKey: (profileId: string, db: number, key: string, hex?: string | null) => void;
  onOpenKvConsole: (profileId: string, db?: number) => void;
  onOpenKvKeys: (profileId: string, db: number, pattern: string) => void;
  onOpenKvServer?: (profileId: string) => void;
  onOpenKvPubSub?: (profileId: string) => void;
  /** Cambia cuando el conjunto de claves de Redis cambió desde una pestaña. */
  kvRefresh?: number;
  onKvSetReadOnly?: (profileId: string, readOnly: boolean, confirm?: string) => Promise<void>;
  onOpenCollection: (profileId: string, database: string, collection: string, kind: "collection" | "view" | "timeseries") => void;
  /** Abre un shell de MongoDB (en la base indicada, o en la de la conexión). */
  onOpenShell: (profileId: string, database?: string) => void;
}

/** Las tablas y vistas de una base, leídas para el filtro. */
type SearchEntry = { objects: ObjectRef[] } | { error: string };

interface ConnCache {
  schemas?: SchemaInfo[];
  relations: Record<string, RelationInfo[]>;
  columns: Record<string, ColumnInfo[]>;
  error?: string;
}

const GROUPS: { kind: RelationKind; label: string; icon: IconName }[] = [
  { kind: "table", label: "Tablas", icon: "table" },
  { kind: "view", label: "Vistas", icon: "view" },
  { kind: "matview", label: "Vistas materializadas", icon: "matview" },
  { kind: "foreign", label: "Tablas foráneas", icon: "foreign" },
];

const key = (...parts: string[]) => JSON.stringify(parts);

export default function Sidebar(props: Props) {
  const { profiles, connected, selectedConn } = props;
  /** ¿El motor de esta sesión (o de este perfil) sabe hacerlo? Las funciones que no existan se ocultan, no fallan. */
  const can = (sessionOrProfile: string, capability: Capability) =>
    engineCan(profiles.find((p) => p.id === profileOfSession(sessionOrProfile))?.engine, capability);
  const [cache, setCache] = useState<Record<string, ConnCache>>({});
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState("");
  const [searchIndex, setSearchIndex] = useState<Record<string, SearchEntry>>({});
  const indexing = useRef(new Set<string>());
  const searchGeneration = useRef(0);
  const [databases, setDatabases] = useState<Record<string, string[]>>({});
  const [dbErrors, setDbErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<Set<string>>(new Set());
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);
  const [drop, setDrop] = useState<DropTarget | null>(null);
  const [creating, setCreating] = useState<ConnectionProfile | null>(null);
  const [folderPrefs, setFolderPrefs] = useState<FolderPrefs>(loadFolderPrefs);

  const updateFolders = (next: FolderPrefs) => {
    setFolderPrefs(next);
    try {
      localStorage.setItem(FOLDERS_KEY, JSON.stringify(next));
    } catch {
      // El orden de las carpetas es una comodidad: si no se puede guardar, solo dura esta sesión.
    }
  };
  const engineGroups = folderPrefs.order
    .map((engine) => ({ engine, profiles: profiles.filter((p) => (p.engine ?? "postgres") === engine) }))
    .filter((g) => g.profiles.length > 0);
  const categoryGroups = folderPrefs.categories
    .map((category) => ({ category, engines: engineGroups.filter((g) => categoryOf(g.engine) === category) }))
    .filter((g) => g.engines.length > 0);
  const moveCategory = (category: EngineCategory, delta: -1 | 1) =>
    updateFolders({
      ...folderPrefs,
      categories: moveWithin(folderPrefs.categories, categoryGroups.map((g) => g.category), category, delta),
    });
  const moveEngine = (engine: Engine, delta: -1 | 1) => {
    const siblings = engineGroups.filter((g) => categoryOf(g.engine) === categoryOf(engine)).map((g) => g.engine);
    updateFolders({ ...folderPrefs, order: moveWithin(folderPrefs.order, siblings, engine, delta) });
  };
  const toggleFolder = (id: string, open?: boolean) => {
    const isCollapsed = folderPrefs.collapsed.includes(id);
    const wantOpen = open ?? isCollapsed;
    if (wantOpen === !isCollapsed) return;
    updateFolders({
      ...folderPrefs,
      collapsed: wantOpen ? folderPrefs.collapsed.filter((e) => e !== id) : [...folderPrefs.collapsed, id],
    });
  };
  /** Abre la carpeta del motor y la de su categoría (la conexión que se quiere ver puede estar en cualquiera plegada). */
  const revealEngine = (engine: Engine) => {
    const ids = [categoryOf(engine), engine] as string[];
    if (folderPrefs.collapsed.some((id) => ids.includes(id))) {
      updateFolders({ ...folderPrefs, collapsed: folderPrefs.collapsed.filter((id) => !ids.includes(id)) });
    }
  };
  const folderMenu = (engines: Engine[], position: number, total: number, move: (delta: -1 | 1) => void): MenuItem[] => [
    ...engines.map((engine) => ({
      key: "new-" + engine,
      label: t("Nueva conexión {engine}", { engine: engineSpec(engine).label }),
      icon: <Icon name="plus" size={13} />,
      onClick: () => props.onNew(engine),
    })),
    ...(total > 1 ? [{ key: "sep", label: "", separator: true }] : []),
    ...(position > 0 ? [{ key: "up", label: t("Subir carpeta"), icon: <Icon name="up" size={13} />, onClick: () => move(-1) }] : []),
    ...(position < total - 1 ? [{ key: "down", label: t("Bajar carpeta"), icon: <Icon name="down" size={13} />, onClick: () => move(1) }] : []),
  ];
  const folderActions = (position: number, total: number, move: (delta: -1 | 1) => void) => (
    <>
      {position > 0 && <ActionButton title={t("Subir carpeta")} icon="up" onClick={() => move(-1)} />}
      {position < total - 1 && <ActionButton title={t("Bajar carpeta")} icon="down" onClick={() => move(1)} />}
    </>
  );

  const openMenu = (e: React.MouseEvent, items: MenuItem[]) => {
    e.preventDefault();
    e.stopPropagation();
    setMenu({ x: e.clientX, y: e.clientY, items });
  };

  const dropRequest = (target: DropTarget): { request: DropRequest; unlockKey: string | null } => {
    if (target.type === "object") {
      const production = profiles.find((p) => p.id === profileOfSession(target.connId))?.production ?? false;
      return {
        unlockKey: target.connId,
        request: {
          noun: t(NOUN[target.kind]),
          name: target.name,
          display: `${target.schema}.${target.name}`,
          sql: (cascade) =>
            `DROP ${KEYWORD[target.kind]} ${quoteIdent(target.schema)}.${quoteIdent(target.name)}${cascade ? " CASCADE" : ""}`,
          option: {
            label: t("CASCADE: eliminar también lo que dependa de ella"),
            help: t("Vistas, claves foráneas de otras tablas, etc. Sin esto, si algo depende de ella, la operación falla y no se borra nada."),
          },
          readOnly: connected[target.connId]?.readOnly ?? true,
          unlock: { database: databaseOfSession(target.connId), production },
        },
      };
    }
    const sessions = Object.entries(connected).filter(([k]) => profileOfSession(k) === target.profile.id);
    const first = sessions[0];
    return {
      unlockKey: first ? first[0] : null,
      request: {
        noun: t("la base de datos"),
        name: target.database,
        display: target.database,
        sql: (force) => `DROP DATABASE ${quoteIdent(target.database)}${force ? " WITH (FORCE)" : ""}`,
        option: {
          label: t("Forzar: desconectar a quien esté usando la base"),
          help: t("Cierra a la fuerza las demás conexiones a esa base (PostgreSQL 13 o superior). Sin esto, si alguien la usa, la operación falla."),
        },
        readOnly: !sessions.some(([, info]) => !info.readOnly),
        unlock: first ? { database: databaseOfSession(first[0]), production: target.profile.production } : undefined,
        lockedHint: t("Conéctate a alguna base de este servidor para poder habilitar la escritura."),
      },
    };
  };

  const createRequest = (profile: ConnectionProfile): { request: CreateDatabaseRequest; unlockKey: string | null } => {
    const sessions = Object.entries(connected).filter(([k]) => profileOfSession(k) === profile.id);
    const first = sessions[0];
    return {
      unlockKey: first ? first[0] : null,
      request: {
        server: profile.name,
        existing: databases[profile.id] ?? [],
        readOnly: !sessions.some(([, info]) => !info.readOnly),
        unlock: first ? { database: databaseOfSession(first[0]), production: profile.production } : undefined,
        lockedHint: t("Conéctate a alguna base de este servidor para poder habilitar la escritura."),
      },
    };
  };

  const confirmCreate = async (profile: ConnectionProfile, name: string) => {
    await api.createDatabase(profile.id, name);
    setCreating(null);
    const live = Object.keys(connected).find((s) => profileOfSession(s) === profile.id);
    if (live) await loadDatabases(profile, live);
  };

  const confirmDrop = async (target: DropTarget, option: boolean, typed: string) => {
    if (target.type === "object") {
      await api.dropObject(target.connId, target.schema, target.name, target.kind, option, typed);
      setDrop(null);
      setCache((prev) => {
        const current = prev[target.connId];
        if (!current) return prev;
        const columns = { ...current.columns };
        delete columns[JSON.stringify([target.schema, target.name])];
        return { ...prev, [target.connId]: { ...current, columns } };
      });
      forgetIndex(target.connId);
      await loadRelations(target.connId, target.schema);
      props.onObjectDropped(target.connId, target.schema, target.name);
      return;
    }
    await api.dropDatabase(target.profile.id, target.database, option, typed);
    setDrop(null);
    const session = sessionKey(target.profile.id, target.database);
    setCache((prev) => {
      const next = { ...prev };
      delete next[session];
      return next;
    });
    setDatabases((prev) => ({
      ...prev,
      [target.profile.id]: (prev[target.profile.id] ?? []).filter((d) => d !== target.database),
    }));
    props.onDatabaseDropped(target.profile.id, target.database);
  };

  const withBusy = async (id: string, work: () => Promise<void>) => {
    if (busy.has(id)) return;
    setBusy((prev) => new Set(prev).add(id));
    try {
      await work();
    } finally {
      setBusy((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
  };

  const hasSession = (profileId: string) =>
    Object.keys(connected).some((k) => profileOfSession(k) === profileId);

  const patch = (id: string, fn: (c: ConnCache) => ConnCache) =>
    setCache((prev) => ({ ...prev, [id]: fn(prev[id] ?? { relations: {}, columns: {} }) }));

  const toggle = (k: string, on?: boolean) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      const want = on ?? !next.has(k);
      if (want) next.add(k);
      else next.delete(k);
      return next;
    });

  useEffect(() => {
    setDatabases((prev) => {
      const next = Object.fromEntries(Object.entries(prev).filter(([pid]) => hasSession(pid)));
      return Object.keys(next).length === Object.keys(prev).length ? prev : next;
    });
    setCache((prev) => {
      const next = { ...prev };
      let changed = false;
      for (const id of Object.keys(next)) {
        if (!(id in connected)) {
          delete next[id];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    setExpanded((prev) => {
      const next = new Set(
        [...prev].filter((k) => {
          const id = (JSON.parse(k) as string[])[1];
          return id in connected || hasSession(id);
        }),
      );
      return next.size === prev.size ? prev : next;
    });
  }, [connected]);

  const loadRelations = async (id: string, schema: string) => {
    try {
      const rels = await api.listRelations(id, schema);
      patch(id, (c) => ({ ...c, error: undefined, relations: { ...c.relations, [schema]: rels } }));
    } catch (e) {
      patch(id, (c) => ({ ...c, error: errorText(e) }));
    }
  };

  const loadSchemas = async (id: string) => {
    forgetIndex(id);
    try {
      const schemas = await api.listSchemas(id);
      patch(id, (c) => ({ ...c, error: undefined, schemas, relations: {}, columns: {} }));
      if (schemas.some((s) => s.name === "public")) {
        toggle(key("schema", id, "public"), true);
        await loadRelations(id, "public");
      }
    } catch (e) {
      patch(id, (c) => ({ ...c, error: errorText(e) }));
    }
  };

  const loadDatabases = async (profile: ConnectionProfile, session: string) => {
    try {
      const names = await api.listDatabases(session);
      setDatabases((prev) => ({ ...prev, [profile.id]: names }));
      setDbErrors((prev) => {
        const next = { ...prev };
        delete next[profile.id];
        return next;
      });
    } catch (e) {
      setDbErrors((prev) => ({ ...prev, [profile.id]: errorText(e) }));
    }
  };

  const clickConnection = (profile: ConnectionProfile) =>
    withBusy(profile.id, async () => {
      const initial = sessionKey(profile.id, profile.database);
      props.onSelectConn(initial);
      const k = key("conn", profile.id);
      const live = Object.keys(connected).find((s) => profileOfSession(s) === profile.id);
      if (live) {
        if (databases[profile.id]) {
          toggle(k);
          return;
        }
        toggle(k, true);
        await loadDatabases(profile, live);
        if (live in connected && !cache[live]?.schemas) await loadSchemas(live);
        return;
      }
      if (await props.onConnect(profile.id, profile.database, initial)) {
        toggle(k, true);
        toggle(key("db", profile.id, profile.database), true);
        await loadDatabases(profile, initial);
        await loadSchemas(initial);
      }
    });

  const openRequestN = props.openRequest?.n;
  useEffect(() => {
    const request = props.openRequest;
    if (!request) return;
    const profile = props.profiles.find((p) => p.id === request.id);
    // Las conexiones de MongoDB atienden la petición en su propio nodo.
    if (profile) revealEngine(profile.engine ?? "postgres");
    if (profile && categoryOf(profile.engine) === "relational") void clickConnection(profile);
    // Solo debe reaccionar a una petición nueva, no a cada cambio de perfiles o sesiones.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openRequestN]);

  const clickDatabase = (profile: ConnectionProfile, database: string) => {
    const session = sessionKey(profile.id, database);
    return withBusy(session, async () => {
      props.onSelectConn(session);
      const k = key("db", profile.id, database);
      if (session in connected) {
        toggle(k);
        return;
      }
      if (await props.onConnect(profile.id, database, session)) {
        toggle(k, true);
        await loadSchemas(session);
      }
    });
  };

  const clickSchema = async (id: string, schema: string) => {
    const k = key("schema", id, schema);
    const opening = !expanded.has(k);
    toggle(k, opening);
    if (opening && !cache[id]?.relations[schema]) await loadRelations(id, schema);
  };

  const [revealed, setRevealed] = useState<string | null>(null);
  const pendingScroll = useRef(false);
  const treeRef = useRef<HTMLDivElement>(null);

  const revealN = props.reveal?.n;
  useEffect(() => {
    const target = props.reveal;
    if (!target) return;
    const { session, schema, table, kind } = target;
    const profile = profiles.find((p) => p.id === profileOfSession(session));
    if (!profile) return;
    const database = databaseOfSession(session);
    const tk = key("table", session, schema, table);
    revealEngine(profile.engine ?? "postgres");
    toggle(key("conn", profile.id), true);
    toggle(key("db", profile.id, database), true);
    toggle(key("schema", session, schema), true);
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      next.delete(key("group", session, schema, kind));
      return next;
    });
    // Un filtro que escondería la tabla se borra; si la deja a la vista, se respeta.
    setFilter((prev) => (table.toLowerCase().includes(prev.trim().toLowerCase()) ? prev : ""));
    setRevealed(tk);
    pendingScroll.current = true;
    void (async () => {
      if (!databases[profile.id]) await loadDatabases(profile, session);
      if (!cache[session]?.schemas?.some((s) => s.name === schema)) await loadSchemas(session);
      // Se vuelve a leer si la tabla no está en lo ya cargado (pudo crearse después).
      if (!cache[session]?.relations[schema]?.some((r) => r.name === table)) await loadRelations(session, schema);
    })();
    // Solo debe reaccionar a una petición nueva.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revealN]);

  // La fila aparece cuando termina de cargarse el árbol: se desplaza hasta ella una sola vez.
  useEffect(() => {
    if (!pendingScroll.current) return;
    const row = treeRef.current?.querySelector("[data-revealed]");
    if (!row) return;
    pendingScroll.current = false;
    row.scrollIntoView?.({ block: "center" });
  });

  const clickTable = async (id: string, schema: string, table: string) => {
    setRevealed(null);
    const k = key("table", id, schema, table);
    const opening = !expanded.has(k);
    toggle(k, opening);
    const ck = key(schema, table);
    if (opening && !cache[id]?.columns[ck]) {
      try {
        const cols = await api.listColumns(id, schema, table);
        patch(id, (c) => ({ ...c, columns: { ...c.columns, [ck]: cols } }));
      } catch (e) {
        patch(id, (c) => ({ ...c, error: errorText(e) }));
      }
    }
  };

  const toggleGroup = (k: string) =>
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (!next.delete(k)) next.add(k);
      return next;
    });

  const needle = filter.trim().toLowerCase();

  // Al filtrar se busca en toda la base, no solo en los schemas desplegados: se leen sus tablas y vistas una vez.
  // Solo en las bases que ya están abiertas en el árbol: escribir en el filtro nunca abre una conexión.
  const searchedSessions = needle
    ? Object.keys(connected).filter((s) => expanded.has(key("db", profileOfSession(s), databaseOfSession(s))))
    : [];
  const unindexed = searchedSessions.filter((s) => !searchIndex[s]);
  useEffect(() => {
    if (!needle) {
      // Al borrar el filtro se olvida lo leído, para que la próxima búsqueda vea las tablas nuevas.
      searchGeneration.current += 1;
      indexing.current.clear();
      setSearchIndex((prev) => (Object.keys(prev).length ? {} : prev));
      return;
    }
    const generation = searchGeneration.current;
    for (const session of unindexed) {
      if (indexing.current.has(session)) continue;
      indexing.current.add(session);
      const store = (entry: SearchEntry) => {
        if (generation !== searchGeneration.current) return;
        indexing.current.delete(session);
        setSearchIndex((prev) => ({ ...prev, [session]: entry }));
      };
      api.searchObjects(session).then(
        (objects) => store({ objects: objects.filter((o) => GROUPS.some((g) => g.kind === o.kind)) }),
        (e) => store({ error: errorText(e) }),
      );
    }
    // La lista de pendientes se compara como texto: el array es nuevo en cada dibujado.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [needle === "", unindexed.join("|")]);

  const forgetIndex = (session: string) =>
    setSearchIndex((prev) => {
      if (!prev[session]) return prev;
      const next = { ...prev };
      delete next[session];
      return next;
    });

  /** Los schemas de una base que tienen alguna tabla o vista cuyo nombre contiene el filtro. */
  const renderMatches = (session: string) => {
    const entry = searchIndex[session];
    if (!entry) return <Row depth={2} label={t("Buscando…")} muted />;
    if ("error" in entry) return <div className="tree-error">{entry.error}</div>;
    const bySchema = new Map<string, RelationInfo[]>();
    for (const o of entry.objects) {
      if (!o.name.toLowerCase().includes(needle)) continue;
      const list = bySchema.get(o.schema) ?? [];
      list.push({ name: o.name, kind: o.kind as RelationKind });
      bySchema.set(o.schema, list);
    }
    if (bySchema.size === 0) return <Row depth={2} label={t("Sin coincidencias")} muted />;
    return [...bySchema]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, relations]) => renderSchema(session, { name, isSystem: false }, relations));
  };

  const renderSchema = (id: string, schema: SchemaInfo, matches?: RelationInfo[]) => {
    const sk = key("schema", id, schema.name);
    const open = !!matches || expanded.has(sk);
    const loaded = matches ?? cache[id]?.relations[schema.name];
    const relations = loaded ?? [];
    return (
      <div key={sk}>
        <Row
          depth={2}
          label={schema.name}
          icon="folder"
          iconClass="ic-schema"
          expandable
          expanded={open}
          muted={schema.isSystem}
          onClick={() => !matches && clickSchema(id, schema.name)}
          onContextMenu={(e) =>
            openMenu(e, [
              ...(can(id, "schema_tools")
                ? [
                    { key: "newtable", label: t("Nueva tabla…"), icon: <Icon name="plus" size={13} />, onClick: () => props.onDesignTable(id, schema.name) },
                    { key: "er", label: t("Diagrama ER del schema"), icon: <Icon name="foreign" size={13} />, onClick: () => props.onOpenDiagram(id, schema.name) },
                    { key: "compare", label: t("Comparar con otro schema…"), icon: <Icon name="compare" size={13} />, onClick: () => props.onCompareSchema(id, schema.name) },
                    { key: "review", label: t("Revisar diseño del schema"), icon: <Icon name="alert" size={13} />, onClick: () => props.onOpenReview(id, schema.name) },
                  ]
                : []),
              { key: "reload", label: t("Refrescar schema"), icon: <Icon name="refresh" size={13} />, onClick: () => loadRelations(id, schema.name) },
            ])
          }
          actions={
            <>
              {can(id, "schema_tools") && (
                <ActionButton title={t("Diagrama ER del schema")} icon="foreign" onClick={() => props.onOpenDiagram(id, schema.name)} />
              )}
              <ActionButton title={t("Refrescar schema")} icon="refresh" onClick={() => loadRelations(id, schema.name)} />
            </>
          }
        />
        {open && loaded === undefined && <Row depth={3} label={t("Cargando…")} muted />}
        {open &&
          GROUPS.map((g) => {
            const items = relations.filter((r) => r.kind === g.kind);
            if (items.length === 0) return null;
            const gk = key("group", id, schema.name, g.kind);
            const groupOpen = !collapsedGroups.has(gk) || needle.length > 0;
            return (
              <div key={gk}>
                <Row
                  depth={3}
                  label={`${t(g.label)} (${items.length})`}
                  expandable
                  expanded={groupOpen}
                  onClick={() => toggleGroup(gk)}
                />
                {groupOpen && items.map((r) => renderRelation(id, schema.name, r, g.icon))}
              </div>
            );
          })}
        {open && relations.length === 0 && loaded !== undefined && (
          <Row depth={3} label={t("Vacío")} muted />
        )}
      </div>
    );
  };

  const [closedQuick, setClosedQuick] = useState<Set<string>>(new Set());

  const favoriteAction = (item: QuickItem) => {
    const on = !!props.quick && isFavorite(props.quick, item);
    return {
      label: on ? t("Quitar de favoritos") : t("Añadir a favoritos"),
      run: () => props.onToggleFavorite?.(item),
    };
  };

  /** Una de las dos listas de arriba del árbol. Pulsar una entrada la abre, conectando si hace falta. */
  const renderQuick = (id: "favorites" | "recents", label: string, items: QuickItem[]) => {
    const shown = items.filter(
      (i) => profiles.some((p) => p.id === profileOfSession(i.session)) && (!needle || i.table.toLowerCase().includes(needle)),
    );
    if (shown.length === 0) return null;
    const open = !closedQuick.has(id) || needle.length > 0;
    return (
      <div className="tree-folder">
        <Row
          depth={0}
          label={label}
          icon="pin"
          iconClass="ic-schema"
          expandable
          expanded={open}
          onClick={() =>
            setClosedQuick((prev) => {
              const next = new Set(prev);
              if (!next.delete(id)) next.add(id);
              return next;
            })
          }
          actions={id === "recents" ? <ActionButton title={t("Vaciar recientes")} icon="trash" onClick={() => props.onClearRecents?.()} /> : undefined}
        />
        {open &&
          shown.map((item) => {
            const profile = profiles.find((p) => p.id === profileOfSession(item.session))!;
            const favorite = favoriteAction(item);
            return (
              <Row
                key={JSON.stringify([item.session, item.schema, item.table])}
                depth={1}
                label={`${item.table} · ${item.schema}`}
                icon={GROUPS.find((g) => g.kind === item.kind)?.icon ?? "table"}
                iconClass={"ic-" + item.kind}
                tag={profile.production ? { text: "PROD", tone: "danger" } : undefined}
                title={`${profile.name} / ${databaseOfSession(item.session)} · ${item.schema}.${item.table}`}
                onClick={() => props.onOpenQuick?.(item)}
                onContextMenu={(e) => openMenu(e, [{ key: "fav", label: favorite.label, icon: <Icon name="pin" size={13} />, onClick: favorite.run }])}
                actions={<ActionButton title={favorite.label} icon={id === "favorites" ? "close" : "pin"} onClick={favorite.run} />}
              />
            );
          })}
      </div>
    );
  };

  const renderRelation = (id: string, schema: string, rel: RelationInfo, icon: IconName) => {
    const tk = key("table", id, schema, rel.name);
    const open = expanded.has(tk);
    const columns = cache[id]?.columns[key(schema, rel.name)];
    return (
      <div key={tk}>
        <Row
          depth={4}
          label={rel.name}
          icon={icon}
          iconClass={"ic-" + rel.kind}
          expandable
          expanded={open}
          active={revealed === tk}
          revealed={revealed === tk}
          title={t("Doble clic para abrir los datos · clic derecho para más acciones")}
          onClick={() => clickTable(id, schema, rel.name)}
          onDoubleClick={() => props.onOpenTable(id, schema, rel.name, rel.kind)}
          onContextMenu={(e) =>
            openMenu(e, [
              { key: "open", label: t("Abrir datos"), icon: <Icon name="open" size={13} />, onClick: () => props.onOpenTable(id, schema, rel.name, rel.kind) },
              { key: "ddl", label: t("Ver DDL"), icon: <Icon name="code" size={13} />, onClick: () => props.onOpenDdl(id, schema, rel.name, rel.kind) },
              ...(rel.kind === "table" && can(id, "schema_tools")
                ? [
                    { key: "design", label: t("Modificar tabla…"), icon: <Icon name="settings" size={13} />, onClick: () => props.onDesignTable(id, schema, rel.name) },
                    { key: "er", label: t("Diagrama ER de esta tabla"), icon: <Icon name="foreign" size={13} />, onClick: () => props.onOpenDiagram(id, schema, rel.name) },
                  ]
                : []),
              ...((rel.kind === "table" || rel.kind === "view" || rel.kind === "matview") && can(id, "schema_tools")
                ? [{ key: "cmp", label: t("Comparar con otra tabla…"), icon: <Icon name="compare" size={13} />, onClick: () => props.onCompareTable(id, schema, rel.name) }]
                : []),
              {
                key: "select",
                label: t("Nueva consulta SELECT"),
                icon: <Icon name="terminal" size={13} />,
                onClick: () =>
                  props.onOpenSql(id, `SELECT *\nFROM ${quoteIdent(schema)}.${quoteIdent(rel.name)}\nLIMIT 100;`),
              },
              { key: "copy", label: t("Copiar nombre"), icon: <Icon name="copy" size={13} />, onClick: () => void copyText(`${schema}.${rel.name}`) },
              ...(props.onToggleFavorite
                ? [
                    (() => {
                      const favorite = favoriteAction({ session: id, schema, table: rel.name, kind: rel.kind });
                      return { key: "fav", label: favorite.label, icon: <Icon name="pin" size={13} />, onClick: favorite.run };
                    })(),
                  ]
                : []),
              ...(profiles.find((p) => p.id === profileOfSession(id))?.production
                ? []
                : [
                    { key: "sep", label: "", separator: true },
                    {
                      key: "drop",
                      label: t(DROP_LABEL[rel.kind]),
                      icon: <Icon name="trash" size={13} />,
                      danger: true,
                      onClick: () => setDrop({ type: "object", connId: id, schema, name: rel.name, kind: rel.kind }),
                    },
                  ]),
            ])
          }
          actions={
            <>
              <ActionButton title={t("Ver DDL")} icon="code" onClick={() => props.onOpenDdl(id, schema, rel.name, rel.kind)} />
              <ActionButton title={t("Abrir datos")} icon="open" onClick={() => props.onOpenTable(id, schema, rel.name, rel.kind)} />
            </>
          }
        />
        {open && !columns && <Row depth={5} label={t("Cargando…")} muted />}
        {open &&
          columns?.map((c) => (
            <Row
              key={c.name}
              depth={5}
              label={`${c.name}  ${c.dataType}`}
              icon={c.isPrimaryKey ? "key" : "column"}
              iconClass={c.isPrimaryKey ? "ic-pk" : "ic-col"}
              muted={c.nullable && !c.isPrimaryKey}
              title={c.nullable ? "Admite NULL" : "NOT NULL"}
            />
          ))}
      </div>
    );
  };

  return (
    <aside className="sidebar">
      <div className="sidebar-head">
        {/* A la izquierda, en el mismo sitio donde queda el botón para volver a mostrarla. */}
        {props.onHide && (
          <button className="ghost icon-btn" title={t("Ocultar la barra lateral (Ctrl+B)")} aria-label={t("Ocultar la barra lateral (Ctrl+B)")} onClick={props.onHide}>
            <Icon name="sidebar" size={15} />
          </button>
        )}
        <span className="spacer" />
        <button
          className="ghost icon-btn"
          title={t("Tema: {name}", { name: props.theme === "auto" ? t("automático") : props.theme === "dark" ? t("oscuro") : props.theme === "warm" ? t("cálido") : t("claro") })}
          onClick={props.onCycleTheme}
        >
          {props.theme === "auto" ? <span className="theme-auto">A</span> : <Icon name={props.theme === "dark" ? "moon" : "sun"} size={14} />}
        </button>
        <button className="ghost icon-btn" title={t("Nueva conexión")} onClick={() => props.onNew()}>
          <Icon name="plus" size={15} />
        </button>
        {props.onNewModel && (
          <button className="ghost icon-btn" title={t("Nuevo modelo (diagrama desde SQL)")} aria-label={t("Nuevo modelo (diagrama desde SQL)")} onClick={props.onNewModel}>
            <Icon name="foreign" size={15} />
          </button>
        )}
        {props.onAiPanel && (
          <button className="ghost icon-btn" title={t("Acceso para IA")} aria-label={t("Acceso para IA")} onClick={props.onAiPanel}>
            <Icon name="lock" size={15} />
          </button>
        )}
        <button className="ghost icon-btn" title={t("Ajustes")} aria-label={t("Ajustes")} onClick={props.onSettings}>
          <Icon name="settings" size={15} />
        </button>
      </div>
      <div className="search">
        <Icon name="search" size={13} />
        <input placeholder={t("Filtrar tablas…")} value={filter} onChange={(e) => setFilter(e.target.value)} />
      </div>
      <div className="tree" ref={treeRef}>
        {profiles.length === 0 && (
          <div className="empty-hint">
            <Icon name="server" size={28} />
            <p>{t("Aún no hay conexiones")}</p>
            <button className="primary" onClick={() => props.onNew()}>
              {t("Crear una")}
            </button>
          </div>
        )}
        {props.quick && renderQuick("favorites", t("Favoritos"), props.quick.favorites)}
        {props.quick &&
          renderQuick(
            "recents",
            t("Recientes"),
            props.quick.recents.filter((r) => !props.quick!.favorites.some((f) => sameItem(f, r))),
          )}
        {categoryGroups.map((cat) => {
          const categoryOpen = !folderPrefs.collapsed.includes(cat.category);
          const categoryPosition = categoryGroups.findIndex((g) => g.category === cat.category);
          const categoryCount = cat.engines.reduce((n, g) => n + g.profiles.length, 0);
          return (
            <div key={cat.category} className="tree-folder">
              <Row
                depth={0}
                label={t(categoryLabel(cat.category))}
                icon="folder"
                iconClass="ic-schema"
                tag={{ text: String(categoryCount), tone: "info" }}
                expandable
                expanded={categoryOpen}
                title={t("Carpeta de conexiones {name}", { name: t(categoryLabel(cat.category)) })}
                onClick={() => toggleFolder(cat.category)}
                onContextMenu={(e) => openMenu(e, folderMenu(cat.engines.map((g) => g.engine), categoryPosition, categoryGroups.length, (d) => moveCategory(cat.category, d)))}
                actions={folderActions(categoryPosition, categoryGroups.length, (d) => moveCategory(cat.category, d))}
              />
              <div className="tree-folder-body" hidden={!categoryOpen}>
        {cat.engines.map((group) => {
          const folderOpen = !folderPrefs.collapsed.includes(group.engine);
          const position = cat.engines.findIndex((g) => g.engine === group.engine);
          const label = engineSpec(group.engine).label;
          return (
            <div key={group.engine} className="tree-folder">
              <Row
                depth={0}
                label={label}
                icon="folder"
                iconClass="ic-schema"
                tag={{ text: String(group.profiles.length), tone: "info" }}
                expandable
                expanded={folderOpen}
                title={t("Carpeta de conexiones {name}", { name: label })}
                onClick={() => toggleFolder(group.engine)}
                onContextMenu={(e) => openMenu(e, folderMenu([group.engine], position, cat.engines.length, (d) => moveEngine(group.engine, d)))}
                actions={folderActions(position, cat.engines.length, (d) => moveEngine(group.engine, d))}
              />
              <div className="tree-folder-body" hidden={!folderOpen}>
        {group.profiles.map((profile) => {
          if (categoryOf(profile.engine) === "document") {
            return (
              <MongoNode
                key={profile.id}
                profile={profile}
                filter={needle}
                connected={!!props.mongoConnected?.[profile.id]}
                writable={!!props.mongoWritable?.[profile.id]}
                onSetReadOnly={props.onMongoSetReadOnly}
                onConnect={props.onMongoConnect}
                onDisconnect={props.onDisconnect}
                onReconnect={props.onReconnect}
                onEdit={props.onEdit}
                onAiAccess={props.onAiAccess}
                onDelete={props.onDelete}
                onOpenCollection={props.onOpenCollection}
                onOpenShell={props.onOpenShell}
                openRequestN={props.openRequest?.id === profile.id ? props.openRequest.n : undefined}
              />
            );
          }
          if (categoryOf(profile.engine) === "keyvalue") {
            return (
              <RedisNode
                key={profile.id}
                profile={profile}
                connected={!!props.kvConnected?.[profile.id]}
                onConnect={props.onKvConnect}
                onDisconnect={props.onDisconnect}
                onReconnect={props.onReconnect}
                onEdit={props.onEdit}
                onDelete={props.onDelete}
                onOpenKey={props.onOpenKey}
                onOpenConsole={props.onOpenKvConsole}
                onOpenKeys={props.onOpenKvKeys}
                onOpenServer={props.onOpenKvServer}
                onOpenPubSub={props.onOpenKvPubSub}
                onAiAccess={props.onAiAccess}
                refreshN={props.kvRefresh}
                readOnly={!props.kvWritable?.[profile.id]}
                onSetReadOnly={props.onKvSetReadOnly}
                openRequestN={props.openRequest?.id === profile.id ? props.openRequest.n : undefined}
              />
            );
          }
          const id = profile.id;
          const isConnected = hasSession(id);
          const initial = sessionKey(id, profile.database);
          const open = isConnected && expanded.has(key("conn", id));
          const names = databases[id];
          const rootError = dbErrors[id] ?? cache[initial]?.error;
          const firstSession = Object.keys(connected).find((k) => profileOfSession(k) === id);
          const sqlSession =
            selectedConn && profileOfSession(selectedConn) === id && selectedConn in connected
              ? selectedConn
              : (firstSession ?? initial);
          return (
            <div key={id}>
              <Row
                depth={0}
                label={busy.has(id) ? t("{name} — conectando…", { name: profile.name }) : profile.name}
                icon="server"
                iconClass={isConnected ? "ic-on" : "ic-off"}
                tag={profile.production ? { text: "PROD", tone: "danger" } : undefined}
                expandable={isConnected}
                expanded={open}
                title={engineSpec(profile.engine).fileBased ? profile.sqlite?.path : `${profile.host}:${profile.port}`}
                onClick={() => clickConnection(profile)}
                onContextMenu={
                  isConnected
                    ? (e) =>
                        openMenu(e, [
                          { key: "sql", label: t("Nuevo editor SQL"), icon: <Icon name="terminal" size={13} />, onClick: () => props.onOpenSql(sqlSession) },
                          ...(can(id, "operations")
                            ? [{ key: "ops", label: t("Operaciones…"), icon: <Icon name="settings" size={13} />, onClick: () => props.onOpenOps(sqlSession) }]
                            : []),
                          ...(can(id, "database_admin")
                            ? [{ key: "create", label: t("Crear base de datos…"), icon: <Icon name="plus" size={13} />, onClick: () => setCreating(profile) }]
                            : []),
                          { key: "sep", label: "", separator: true },
                          {
                            key: "reload",
                            label: t("Recargar bases de datos"),
                            icon: <Icon name="refresh" size={13} />,
                            onClick: () => firstSession && void loadDatabases(profile, firstSession),
                          },
                          {
                            key: "reconnect",
                            label: t("Reconectar (usa las credenciales guardadas)"),
                            icon: <Icon name="plug" size={13} />,
                            onClick: () =>
                              void withBusy(id, async () => {
                                if ((await props.onReconnect(id)) && firstSession) await loadDatabases(profile, firstSession);
                              }),
                          },
                        ])
                    : undefined
                }
                actions={
                  <>
                    {isConnected && (
                      <>
                        <ActionButton title={t("Nuevo editor SQL")} icon="terminal" onClick={() => props.onOpenSql(sqlSession)} />
                        <ActionButton
                          title={t("Recargar bases de datos")}
                          icon="refresh"
                          onClick={() => firstSession && loadDatabases(profile, firstSession)}
                        />
                        <ActionButton
                          title={t("Reconectar (usa las credenciales guardadas)")}
                          icon="plug"
                          onClick={() =>
                            withBusy(id, async () => {
                              if ((await props.onReconnect(id)) && firstSession) await loadDatabases(profile, firstSession);
                            })
                          }
                        />
                        <ActionButton title={t("Desconectar")} icon="power" onClick={() => props.onDisconnect(id)} />
                      </>
                    )}
                    {props.onAiAccess && profile.engine === "postgres" && <ActionButton title={t("Acceso para IA")} icon="lock" onClick={() => props.onAiAccess?.(profile)} />}
                    <ActionButton title={t("Editar")} icon="edit" onClick={() => props.onEdit(profile)} />
                    <ActionButton title={t("Eliminar")} icon="trash" danger onClick={() => props.onDelete(profile)} />
                  </>
                }
              />
              {open && rootError && <div className="tree-error">{rootError}</div>}
              {open && !names && !rootError && <Row depth={1} label={t("Cargando…")} muted />}
              {open &&
                names?.map((database) => {
                  const session = sessionKey(id, database);
                  const info = connected[session];
                  const dbOpen = !!info && expanded.has(key("db", id, database));
                  const c = cache[session];
                  return (
                    <div key={session}>
                      <Row
                        depth={1}
                        label={busy.has(session) ? t("{name} — conectando…", { name: database }) : database}
                        icon="database"
                        iconClass={info ? "ic-db" : "ic-off"}
                        tag={info ? (info.readOnly ? { text: t("solo lectura"), tone: "ok" } : { text: t("escritura"), tone: "warn" }) : undefined}
                        expandable
                        expanded={dbOpen}
                        active={selectedConn === session}
                        muted={!info}
                        title={info ? info.version : t("Clic para conectar")}
                        onClick={() => clickDatabase(profile, database)}
                        onContextMenu={(e) =>
                          openMenu(e, [
                            ...(info
                              ? [
                                  { key: "sql", label: t("Nuevo editor SQL"), icon: <Icon name="terminal" size={13} />, onClick: () => props.onOpenSql(session) },
                                  ...(can(id, "operations")
                                    ? [{ key: "ops", label: t("Operaciones…"), icon: <Icon name="settings" size={13} />, onClick: () => props.onOpenOps(session) }]
                                    : []),
                                  ...(can(id, "schema_tools")
                                    ? [{ key: "review", label: t("Revisar diseño de la base"), icon: <Icon name="alert" size={13} />, onClick: () => props.onOpenReview(session, null) }]
                                    : []),
                                  { key: "reload", label: t("Recargar schemas"), icon: <Icon name="refresh" size={13} />, onClick: () => void loadSchemas(session) },
                                ]
                              : []),
                            { key: "copy", label: t("Copiar nombre"), icon: <Icon name="copy" size={13} />, onClick: () => void copyText(database) },
                            ...(can(id, "database_admin")
                              ? [
                                  { key: "create", label: t("Crear base de datos…"), icon: <Icon name="plus" size={13} />, onClick: () => setCreating(profile) },
                                  ...(profile.production
                                    ? []
                                    : [
                                  { key: "sep", label: "", separator: true },
                                  {
                                    key: "drop",
                                    label: t("Eliminar base de datos…"),
                                    icon: <Icon name="trash" size={13} />,
                                    danger: true,
                                    onClick: () => setDrop({ type: "database", profile, database }),
                                  },
                                      ]),
                                ]
                              : []),
                          ])
                        }
                        actions={
                          info ? (
                            <>
                              <ActionButton title={t("Nuevo editor SQL")} icon="terminal" onClick={() => props.onOpenSql(session)} />
                              <ActionButton title={t("Recargar schemas")} icon="refresh" onClick={() => loadSchemas(session)} />
                            </>
                          ) : undefined
                        }
                      />
                      {dbOpen && c?.error && <div className="tree-error">{c.error}</div>}
                      {dbOpen && !needle && !c?.schemas && !c?.error && <Row depth={2} label={t("Cargando…")} muted />}
                      {dbOpen && (needle ? renderMatches(session) : c?.schemas?.map((s) => renderSchema(session, s)))}
                    </div>
                  );
                })}
            </div>
          );
        })}
              </div>
            </div>
          );
        })}
              </div>
            </div>
          );
        })}
      </div>
      {props.shortcuts && (
        <nav className="sidebar-shortcuts" aria-label={t("Atajos de teclado")}>
          {props.shortcuts.map((s) => (
            <button key={s.label} className="ghost" disabled={s.disabled} onClick={s.run}>
              <span className="label">{s.label}</span>
              <span className="keys">
                {s.keys.map((k) => (
                  <kbd key={k}>{k}</kbd>
                ))}
              </span>
            </button>
          ))}
        </nav>
      )}
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} />}
      {drop &&
        (() => {
          const { request, unlockKey } = dropRequest(drop);
          return (
            <DropDialog
              request={request}
              onEnableWrite={async (confirm) => {
                if (unlockKey) await props.onSetReadOnly(unlockKey, false, confirm);
              }}
              onConfirm={(option, typed) => confirmDrop(drop, option, typed)}
              onClose={() => setDrop(null)}
            />
          );
        })()}
      {creating &&
        (() => {
          const { request, unlockKey } = createRequest(creating);
          return (
            <CreateDatabaseDialog
              request={request}
              onEnableWrite={async (confirm) => {
                if (unlockKey) await props.onSetReadOnly(unlockKey, false, confirm);
              }}
              onCreate={(name) => confirmCreate(creating, name)}
              onClose={() => setCreating(null)}
            />
          );
        })()}
    </aside>
  );
}
