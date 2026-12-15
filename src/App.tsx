import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import logoLarge from "./assets/hyrax-256.png";
import {
  api,
  databaseOfSession,
  errorText,
  profileOfSession,
  type ColumnFilter,
  type ConnectionProfile,
  type ImportPreview,
  type Engine,
  type MongoConnectInfo,
  type KvConnectInfo,
  type ObjectKind,
  type ObjectRef,
  type RelationKind,
  type ResultSet,
  type SessionInfo,
} from "./api";
import { type Capability, categoryOf, engineCan, loadEngineCatalog } from "./engines";
import Sidebar, { type RevealRequest } from "./components/Sidebar";
import ConnectionDialog from "./components/ConnectionDialog";
import AiAccessDialog from "./components/AiAccessDialog";
import AiAccessPanel from "./components/AiAccessPanel";
import TableTab from "./components/TableTab";
import TableDesigner from "./components/TableDesigner";
import SqlTab from "./components/SqlTab";
import DdlView from "./components/DdlView";
import Palette, { type PaletteItem } from "./components/Palette";
import CompareDialog, { type Pin } from "./components/CompareDialog";
import TableCompareDialog, { type TableRef } from "./components/TableCompareDialog";
import ImportConnectionsDialog from "./components/ImportConnectionsDialog";
import ResetDialog from "./components/ResetDialog";
import StartScreen from "./components/StartScreen";
import SettingsDialog from "./components/SettingsDialog";
import { t as tr, useLang } from "./i18n";
import MongoCollectionTab from "./components/MongoCollectionTab";
import MongoShellTab from "./components/MongoShellTab";
import RedisConsoleTab from "./components/RedisConsoleTab";
import RedisKeyTab from "./components/RedisKeyTab";
import RedisKeysTab from "./components/RedisKeysTab";
import RedisServerTab from "./components/RedisServerTab";
import RedisPubSubTab from "./components/RedisPubSubTab";
import DiagramTab from "./components/DiagramTab";
import ModelTab from "./components/ModelTab";
import OpsTab from "./components/OpsTab";
import ReviewTab from "./components/ReviewTab";
import SchemaCompareDialog, { type CompareRequest } from "./components/SchemaCompareDialog";
import SchemaCompareTab from "./components/SchemaCompareTab";
import { markRecent } from "./recent";
import Icon, { type IconName } from "./components/Icon";
import { clearHistory } from "./history";
import { clearPositionsOf } from "./erPositions";
import { loadSession, saveSession, type SavedSession } from "./session";
import RestoredTab from "./components/RestoredTab";
import { addRecent, forget, loadQuickAccess, ofProfile, saveQuickAccess, toggleFavorite, type QuickAccess, type QuickItem } from "./quickAccess";
import { rank } from "./fuzzy";

interface Tab {
  id: string;
  kind: "table" | "sql" | "ddl" | "collection" | "shell" | "ops" | "diagram" | "review" | "schemadiff" | "kvkey" | "kvconsole" | "kvserver" | "kvpubsub" | "kvkeys" | "model";
  connId: string;
  title: string;
  schema?: string;
  table?: string;
  filters?: ColumnFilter[];
  ddl?: { kind: ObjectKind; oid: number | null };
  initialSql?: string;
  /** Viene de la sesión anterior y todavía no se ha conectado: no se lee nada hasta que se pida. */
  restored?: boolean;
  /** Pestañas de colección de MongoDB. */
  database?: string;
  collection?: string;
  /** Shell de MongoDB: texto con el que se llena la línea de entrada. */
  shellInput?: string;
  /** Comparación de esquemas: origen y destino. */
  cmp?: CompareRequest;
  /** Pestañas de Redis: base numerada y clave. */
  kvDb?: number;
  kvKey?: string;
  /** Patrón de la lista de claves. */
  kvPattern?: string;
  /** Los bytes del nombre de la clave en hexadecimal, cuando no es UTF-8. */
  kvHex?: string | null;
}

const MAX_PINS = 8;
const MAX_CLOSED_TABS = 20;

const restoredTabs = (saved: SavedSession): Tab[] =>
  saved.tabs.map((t) => ({ id: t.id, kind: t.kind, connId: t.connId, title: t.title, schema: t.schema, table: t.table, initialSql: t.text, restored: t.kind !== "model" }));

/** Cuánto vale el índice de nombres de la búsqueda entre todas las bases antes de volver a leerlo. */
const INDEX_TTL_MS = 2 * 60 * 1000;
const INDEX_PARALLEL = 3;

/** Tablas y vistas de cada base de una conexión; `at` es 0 mientras se está leyendo por primera vez. */
interface TableIndexEntry {
  at: number;
  dbs: Record<string, ObjectRef[]>;
  failed: Record<string, string>;
}

const KIND_ICON: Record<ObjectKind, IconName> = {
  table: "table",
  view: "view",
  matview: "matview",
  foreign: "foreign",
  sequence: "sequence",
  function: "func",
  procedure: "func",
  index: "key",
  constraint: "lock",
  trigger: "func",
  type: "code",
  domain: "code",
};

const KIND_LABEL: Record<ObjectKind, string> = {
  table: "tabla",
  view: "vista",
  matview: "vista materializada",
  foreign: "tabla foránea",
  sequence: "secuencia",
  function: "función",
  procedure: "procedimiento",
  index: "índice",
  constraint: "restricción",
  trigger: "trigger",
  type: "tipo",
  domain: "dominio",
};

const WRITE_WINDOW_MS = 10 * 60 * 1000;

type Theme = "auto" | "light" | "dark" | "warm";

function loadTheme(): Theme {
  try {
    const saved = localStorage.getItem("hyrax-theme");
    return saved === "light" || saved === "dark" || saved === "warm" ? saved : "auto";
  } catch {
    return "auto";
  }
}

const SIDEBAR_HIDDEN_KEY = "hyrax-sidebar-hidden";

export default function App() {
  const [profiles, setProfiles] = useState<ConnectionProfile[]>([]);
  const [connected, setConnected] = useState<Record<string, SessionInfo>>({});
  const [selectedConn, setSelectedConn] = useState<string | null>(null);
  const [previous] = useState(loadSession);
  const [tabs, setTabs] = useState<Tab[]>(() => restoredTabs(previous));
  const [activeTab, setActiveTab] = useState<string | null>(previous.active);
  /** Texto actual de cada editor SQL: no pasa por el estado para no redibujar la aplicación en cada tecla. */
  const sqlTexts = useRef<Record<string, string>>({});
  /** Pestañas que cerró el usuario, la última al final, para `Ctrl+Shift+T`. Solo viven en memoria. */
  const closedTabs = useRef<{ tab: Tab; index: number }[]>([]);
  /** Cambios sin aplicar de cada pestaña de tabla. */
  const pendingChanges = useRef<Record<string, number>>({});
  const sessionTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const latestSession = useRef({ tabs, activeTab });
  latestSession.current = { tabs, activeTab };
  const [dialog, setDialog] = useState<{ profile: ConnectionProfile | null; engine?: Engine } | null>(null);
  const mongoTimers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  const [mongoConnected, setMongoConnected] = useState<Record<string, MongoConnectInfo>>({});
  const kvTimers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});
  const [kvConnected, setKvConnected] = useState<Record<string, KvConnectInfo>>({});
  const kvCounter = useRef(0);
  const [kvRefresh, setKvRefresh] = useState(0);
  const [openRequest, setOpenRequest] = useState<{ id: string; n: number } | null>(null);
  const [reveal, setReveal] = useState<RevealRequest | null>(null);
  const revealCounter = useRef(0);
  const [quick, setQuick] = useState<QuickAccess>(loadQuickAccess);
  useEffect(() => saveQuickAccess(quick), [quick]);
  const [toDelete, setToDelete] = useState<ConnectionProfile | null>(null);
  const [aiProfile, setAiProfile] = useState<ConnectionProfile | null>(null);
  const [aiPanel, setAiPanel] = useState(false);
  const [resetOpen, setResetOpen] = useState(false);
  const [importPreview, setImportPreview] = useState<ImportPreview | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  // Al cambiar de idioma se vuelve a dibujar toda la aplicación.
  const lang = useLang();
  const [banner, setBanner] = useState<string | null>(null);
  const [sidebarWidth, setSidebarWidth] = useState(300);
  const [sidebarHidden, setSidebarHidden] = useState(() => localStorage.getItem(SIDEBAR_HIDDEN_KEY) === "1");
  useEffect(() => localStorage.setItem(SIDEBAR_HIDDEN_KEY, sidebarHidden ? "1" : "0"), [sidebarHidden]);
  const [theme, setTheme] = useState<Theme>(loadTheme);
  const [palette, setPalette] = useState<"objects" | "commands" | "everywhere" | null>(null);
  const [tableIndex, setTableIndex] = useState<Record<string, TableIndexEntry>>({});
  const [indexProgress, setIndexProgress] = useState<{ done: number; total: number } | null>(null);
  const tableIndexRef = useRef(tableIndex);
  tableIndexRef.current = tableIndex;
  const indexing = useRef(new Set<string>());
  const [objects, setObjects] = useState<Record<string, ObjectRef[]>>({});
  const [objectsStatus, setObjectsStatus] = useState<string | null>(null);
  const [pins, setPins] = useState<Pin[]>([]);
  const [compareOpen, setCompareOpen] = useState(false);
  const [tableCompare, setTableCompare] = useState<TableRef | null>(null);
  const [designing, setDesigning] = useState<{ id: string; schema: string; table?: string } | null>(null);
  const [schemaDiffDialog, setSchemaDiffDialog] = useState<{ id: string; schema: string } | "empty" | null>(null);
  const [note, setNote] = useState<string | null>(null);
  // Los editores restaurados conservan su número: los nuevos siguen a partir del mayor.
  const sqlCounter = useRef(Math.max(0, ...previous.tabs.map((t) => Number(/^q:(\d+)$/.exec(t.id)?.[1] ?? 0))));
  const shellCounter = useRef(0);
  const pinCounter = useRef(0);

  // Tema efectivo (claro u oscuro, también con «auto»): las reglas de modern.css solo actúan en el oscuro.
  useEffect(() => {
    const root = document.documentElement;
    const query = window.matchMedia?.("(prefers-color-scheme: dark)");
    const apply = () => root.setAttribute("data-mode", theme === "dark" || (theme === "auto" && (query?.matches ?? true)) ? "dark" : "light");
    apply();
    query?.addEventListener?.("change", apply);
    return () => query?.removeEventListener?.("change", apply);
  }, [theme]);

  useEffect(() => {
    const root = document.documentElement;
    if (theme === "auto") root.removeAttribute("data-theme");
    else root.setAttribute("data-theme", theme);
    try {
      localStorage.setItem("hyrax-theme", theme);
    } catch {
      return;
    }
  }, [theme]);

  const sessionTimers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});

  const reloadProfiles = useCallback(async () => {
    try {
      setProfiles(await api.listProfiles());
    } catch (e) {
      setBanner(errorText(e));
    }
  }, []);

  useEffect(() => {
    void reloadProfiles();
  }, [reloadProfiles]);

  // Las capacidades de cada motor vienen del backend; al llegar se redibuja lo que dependa de ellas.
  const [, setCatalogLoaded] = useState(false);
  useEffect(() => {
    void loadEngineCatalog().then(() => setCatalogLoaded(true));
  }, []);

  const isProduction = (key: string) => profiles.find((p) => p.id === profileOfSession(key))?.production ?? false;

  const nameOf = (key: string) => {
    const profile = profiles.find((p) => p.id === profileOfSession(key));
    return profile ? `${profile.name} / ${databaseOfSession(key)}` : key;
  };

  const connect = async (profileId: string, database: string, key: string) => {
    setBanner(null);
    try {
      const info = await api.connect(profileId, database);
      setConnected((prev) => ({ ...prev, [key]: info }));
      markRecent(profileId);
      return true;
    } catch (e) {
      setBanner(tr("No se pudo conectar: {error}", { error: errorText(e) }));
      return false;
    }
  };

  /** Abre de nuevo las sesiones de una conexión con las credenciales guardadas, sin cerrar las pestañas. */
  const reconnect = async (profileId: string) => {
    const profile = profiles.find((p) => p.id === profileId);
    if (categoryOf(profile?.engine) === "document") return connectMongo(profileId);
    if (categoryOf(profile?.engine) === "keyvalue") return connectKv(profileId);
    setBanner(null);
    try {
      const result = await api.reconnectProfile(profileId);
      setConnected((prev) => {
        const next = { ...prev };
        for (const s of result.reconnected) next[s.key] = s.info;
        return next;
      });
      markRecent(profileId);
      const failure = result.failed[0];
      if (failure) {
        setBanner(tr("No se pudo reconectar {name}: {error}", { name: `${profile?.name ?? profileId} / ${failure.database}`, error: failure.error }));
        return false;
      }
      return true;
    } catch (e) {
      setBanner(tr("No se pudo reconectar: {error}", { error: errorText(e) }));
      return false;
    }
  };

  const connectMongo = async (profileId: string) => {
    setBanner(null);
    try {
      const info = await api.mongoConnect(profileId);
      setMongoConnected((prev) => ({ ...prev, [profileId]: info }));
      markRecent(profileId);
      return true;
    } catch (e) {
      setBanner(tr("No se pudo conectar: {error}", { error: errorText(e) }));
      return false;
    }
  };

  const openCollection = (profileId: string, database: string, collection: string) => {
    const id = `m:${profileId}:${database}.${collection}`;
    setTabs((prev) =>
      prev.some((t) => t.id === id)
        ? prev
        : [...prev, { id, kind: "collection", connId: profileId, database, collection, title: collection }],
    );
    setActiveTab(id);
  };

  const connectKv = async (profileId: string) => {
    setBanner(null);
    try {
      const info = await api.kvConnect(profileId);
      setKvConnected((prev) => ({ ...prev, [profileId]: info }));
      markRecent(profileId);
      return true;
    } catch (e) {
      setBanner(tr("No se pudo conectar: {error}", { error: errorText(e) }));
      return false;
    }
  };

  const openKey = (profileId: string, db: number, key: string, hex?: string | null) => {
    const id = `k:${profileId}:${db}:${hex ? "hex:" + hex : key}`;
    setTabs((prev) =>
      prev.some((t) => t.id === id)
        ? prev
        : [
            ...prev,
            { id, kind: "kvkey", connId: profileId, kvDb: db, kvKey: key, kvHex: hex ?? null, title: key.length > 40 ? key.slice(0, 39) + "…" : key },
          ],
    );
    setActiveTab(id);
  };

  /** Las claves de una base de Redis, o de una carpeta, en la pantalla principal. */
  const openKvKeys = (profileId: string, db: number, pattern: string) => {
    const id = `kk:${profileId}:${db}:${pattern}`;
    const title = pattern ? `db${db} · ${pattern.length > 30 ? pattern.slice(0, 29) + "…" : pattern}` : `${tr("Claves")} · db${db}`;
    setTabs((prev) => (prev.some((t) => t.id === id) ? prev : [...prev, { id, kind: "kvkeys", connId: profileId, kvDb: db, kvPattern: pattern, title }]));
    setActiveTab(id);
  };

  /** Panel del servidor de Redis (uno por conexión). */
  const openKvServer = (profileId: string) => {
    const profile = profiles.find((p) => p.id === profileId);
    const id = `ks:${profileId}`;
    setTabs((prev) =>
      prev.some((t) => t.id === id)
        ? prev
        : [...prev, { id, kind: "kvserver", connId: profileId, kvDb: profile?.redis?.db ?? 0, title: `${tr("Servidor")} · ${profile?.name ?? ""}` }],
    );
    setActiveTab(id);
  };

  /** Pub/Sub de Redis: una pestaña por conexión. */
  const openKvPubSub = (profileId: string) => {
    const profile = profiles.find((p) => p.id === profileId);
    const id = `kp:${profileId}`;
    setTabs((prev) =>
      prev.some((t) => t.id === id)
        ? prev
        : [...prev, { id, kind: "kvpubsub", connId: profileId, kvDb: profile?.redis?.db ?? 0, title: `Pub/Sub · ${profile?.name ?? ""}` }],
    );
    setActiveTab(id);
  };

  const openKvConsole = (profileId: string, db?: number) => {
    const profile = profiles.find((p) => p.id === profileId);
    const index = db ?? profile?.redis?.db ?? 0;
    kvCounter.current += 1;
    const id = `kc:${profileId}:${kvCounter.current}`;
    setTabs((prev) => [...prev, { id, kind: "kvconsole", connId: profileId, kvDb: index, title: `${tr("Consola")} · db${index}` }]);
    setActiveTab(id);
  };

  /** Lo que hay que escribir para habilitar la escritura en producción: `host:puerto`. */
  const serverLabelOf = (profileId: string) => {
    const profile = profiles.find((p) => p.id === profileId);
    return profile ? `${profile.host.trim()}:${profile.port}` : "";
  };

  /** Modo de escritura de una conexión de Redis (vuelve solo a lectura tras 10 minutos). */
  const changeKvReadOnly = async (profileId: string, enabled: boolean, confirm?: string) => {
    const readOnly = await api.kvSetReadOnly(profileId, enabled, confirm);
    setKvConnected((prev) => (profileId in prev ? { ...prev, [profileId]: { ...prev[profileId], readOnly } } : prev));
  };

  /** Abre un shell de MongoDB (subconjunto de solo lectura de mongosh) en la base indicada. */
  const openShell = (profileId: string, database?: string, input?: string) => {
    const profile = profiles.find((p) => p.id === profileId);
    const db = database || profile?.database.trim() || "test";
    shellCounter.current += 1;
    const id = `ms:${profileId}:${shellCounter.current}`;
    setTabs((prev) => [
      ...prev,
      { id, kind: "shell", connId: profileId, database: db, title: `Shell · ${db}`, shellInput: input },
    ]);
    setActiveTab(id);
  };

  /** Modo de escritura de una conexión de MongoDB (vuelve solo a lectura tras 10 minutos). */
  const changeMongoReadOnly = async (profileId: string, database: string, enabled: boolean, confirm?: string) => {
    const readOnly = await api.mongoSetReadOnly(profileId, enabled, confirm, database);
    setMongoConnected((prev) => (profileId in prev ? { ...prev, [profileId]: { ...prev[profileId], readOnly } } : prev));
  };

  useEffect(() => {
    const timers = mongoTimers.current;
    for (const key of Object.keys(timers)) {
      if (!(key in mongoConnected) || mongoConnected[key].readOnly) {
        clearTimeout(timers[key]);
        delete timers[key];
      }
    }
    for (const [key, info] of Object.entries(mongoConnected)) {
      if (!info.readOnly && !(key in timers)) {
        timers[key] = setTimeout(() => {
          delete timers[key];
          api
            .mongoSetReadOnly(key, true, undefined, "")
            .then((readOnly) => {
              setMongoConnected((prev) => (key in prev ? { ...prev, [key]: { ...prev[key], readOnly } } : prev));
              setBanner(tr("La escritura se desactivó sola tras 10 minutos en {name}. La sesión volvió a solo lectura.", { name: nameOf(key) }));
            })
            .catch(() => undefined);
        }, WRITE_WINDOW_MS);
      }
    }
  }, [mongoConnected]);

  useEffect(() => {
    const timers = kvTimers.current;
    for (const key of Object.keys(timers)) {
      if (!(key in kvConnected) || kvConnected[key].readOnly) {
        clearTimeout(timers[key]);
        delete timers[key];
      }
    }
    for (const [key, info] of Object.entries(kvConnected)) {
      if (!info.readOnly && !(key in timers)) {
        timers[key] = setTimeout(() => {
          delete timers[key];
          api
            .kvSetReadOnly(key, true)
            .then((readOnly) => {
              setKvConnected((prev) => (key in prev ? { ...prev, [key]: { ...prev[key], readOnly } } : prev));
              setBanner(tr("La escritura se desactivó sola tras 10 minutos en {name}. La sesión volvió a solo lectura.", { name: nameOf(key) }));
            })
            .catch(() => undefined);
        }, WRITE_WINDOW_MS);
      }
    }
  }, [kvConnected]);

  const changeReadOnly = async (key: string, enabled: boolean, confirm?: string) => {
    const readOnly = await api.setReadOnly(key, enabled, confirm);
    setConnected((prev) => (key in prev ? { ...prev, [key]: { ...prev[key], readOnly } } : prev));
  };

  useEffect(() => {
    const timers = sessionTimers.current;
    for (const key of Object.keys(timers)) {
      if (!(key in connected) || connected[key].readOnly) {
        clearTimeout(timers[key]);
        delete timers[key];
      }
    }
    for (const [key, info] of Object.entries(connected)) {
      if (!info.readOnly && !(key in timers)) {
        timers[key] = setTimeout(() => {
          delete timers[key];
          api
            .setReadOnly(key, true)
            .then((readOnly) => {
              setConnected((prev) => (key in prev ? { ...prev, [key]: { ...prev[key], readOnly } } : prev));
              setBanner(tr("La escritura se desactivó sola tras 10 minutos en {name}. La sesión volvió a solo lectura.", { name: nameOf(key) }));
            })
            .catch(() => undefined);
        }, WRITE_WINDOW_MS);
      }
    }
  }, [connected]);

  /** Lo que se cierra solo (desconectar, borrar) no vuelve con `Ctrl+Shift+T`: ya no tendría con qué abrirse. */
  const forgetClosed = (predicate: (t: Tab) => boolean) => {
    closedTabs.current = closedTabs.current.filter((c) => !predicate(c.tab));
  };

  const closeTabsOf = (profileId: string) => {
    forgetClosed((t) => profileOfSession(t.connId) === profileId);
    setTabs((prev) => prev.filter((t) => profileOfSession(t.connId) !== profileId));
    setActiveTab((cur) => {
      const tab = tabs.find((t) => t.id === cur);
      return tab && profileOfSession(tab.connId) === profileId ? null : cur;
    });
  };

  const closeTabsWhere = (predicate: (t: Tab) => boolean) => {
    forgetClosed(predicate);
    const closing = new Set(tabs.filter(predicate).map((t) => t.id));
    if (closing.size === 0) return;
    setTabs((prev) => prev.filter((t) => !closing.has(t.id)));
    setActiveTab((cur) => (cur && closing.has(cur) ? null : cur));
  };

  const forgetSessions = (profileId: string) => {
    setTableIndex((prev) => Object.fromEntries(Object.entries(prev).filter(([id]) => id !== profileId)));
    setConnected((prev) =>
      Object.fromEntries(Object.entries(prev).filter(([key]) => profileOfSession(key) !== profileId)),
    );
    setMongoConnected((prev) => Object.fromEntries(Object.entries(prev).filter(([key]) => key !== profileId)));
    setKvConnected((prev) => Object.fromEntries(Object.entries(prev).filter(([key]) => key !== profileId)));
  };

  const disconnect = async (profileId: string) => {
    await api.disconnectProfile(profileId).catch(() => undefined);
    forgetSessions(profileId);
    closeTabsOf(profileId);
  };

  const openTable = (connId: string, schema: string, table: string, filters?: ColumnFilter[], kind?: RelationKind) => {
    const filtered = filters && filters.length > 0 ? filters : undefined;
    const id = `t:${connId}:${schema}.${table}` + (filtered ? `:${JSON.stringify(filtered)}` : "");
    const title = filtered
      ? `${table} · ${filtered.map((f) => `${f.column}=${f.value}`).join(", ")}`.slice(0, 44)
      : table;
    setTabs((prev) =>
      prev.some((t) => t.id === id)
        ? prev
        : [...prev, { id, kind: "table", connId, schema, table, title, filters: filtered }],
    );
    setActiveTab(id);
    if (!filtered) {
      // El tipo solo decide el icono: si quien abre no lo sabe, se usa el ya guardado.
      setQuick((prev) => addRecent(prev, { session: connId, schema, table, kind: kind ?? kindOf(prev, connId, schema, table) }));
    }
  };

  const kindOf = (list: QuickAccess, session: string, schema: string, table: string) =>
    [...list.favorites, ...list.recents].find((i) => i.session === session && i.schema === schema && i.table === table)?.kind ?? "table";

  const openSql = (connId: string, initialSql?: string) => {
    sqlCounter.current += 1;
    const id = `q:${sqlCounter.current}`;
    setTabs((prev) => [
      ...prev,
      { id, kind: "sql", connId, title: `SQL ${sqlCounter.current}`, initialSql },
    ]);
    setActiveTab(id);
  };

  /** Abre la comparación de dos esquemas: qué cambiar en el destino para que quede como el origen. */
  const openSchemaCompare = (req: CompareRequest) => {
    const id = `cmp:${req.sourceId}:${req.sourceSchema}>${req.targetId}:${req.targetSchema}`;
    setTabs((prev) =>
      prev.some((t) => t.id === id)
        ? prev
        : [...prev, { id, kind: "schemadiff", connId: req.targetId, cmp: req, title: `Δ ${req.sourceSchema} → ${req.targetSchema}` }],
    );
    setActiveTab(id);
  };

  /** Abre la revisión de diseño de un esquema o, sin esquema, de todos los de la base. */
  const openReview = (connId: string, schema: string | null) => {
    const id = `rv:${connId}:${schema ?? "*"}`;
    setTabs((prev) =>
      prev.some((t) => t.id === id)
        ? prev
        : [...prev, { id, kind: "review", connId, schema: schema ?? undefined, title: `${tr("Revisión")} · ${schema ?? databaseOfSession(connId)}` }],
    );
    setActiveTab(id);
  };

  /** Abre el diagrama entidad-relación de un esquema o, con tabla, de esa tabla y las relacionadas con ella. */
  const openDiagram = (connId: string, schema: string, table?: string) => {
    const id = `er:${connId}:${schema}.${table ?? ""}`;
    setTabs((prev) =>
      prev.some((t) => t.id === id)
        ? prev
        : [...prev, { id, kind: "diagram", connId, schema, table, title: `ER · ${table ?? schema}` }],
    );
    setActiveTab(id);
  };

  /** Un modelo nuevo: tablas diseñadas en SQL y dibujadas sin base de datos. El id es único para que no herede
   * las posiciones guardadas de otro modelo. */
  const openModel = () => {
    const id = `md:${Date.now()}`;
    setTabs((prev) => [...prev, { id, kind: "model", connId: "", title: tr("Modelo") }]);
    setActiveTab(id);
  };

  /** Abre el monitor de operaciones (sesiones, bloqueos, estadísticas, roles…) de una sesión de PostgreSQL. */
  const openOps = (connId: string) => {
    const id = `o:${connId}`;
    setTabs((prev) =>
      prev.some((t) => t.id === id)
        ? prev
        : [...prev, { id, kind: "ops", connId, title: `${tr("Operaciones")} · ${databaseOfSession(connId)}` }],
    );
    setActiveTab(id);
  };

  const openDdl = (connId: string, schema: string, name: string, kind: ObjectKind, oid: number | null = null) => {
    const id = `d:${connId}:${schema}.${name}:${oid ?? ""}`;
    setTabs((prev) =>
      prev.some((t) => t.id === id)
        ? prev
        : [...prev, { id, kind: "ddl", connId, schema, table: name, title: `DDL ${name}`, ddl: { kind, oid } }],
    );
    setActiveTab(id);
  };

  const renameTab = (id: string, title: string) =>
    setTabs((prev) => prev.map((t) => (t.id === id ? { ...t, title } : t)));

  const pinResult = (label: string, result: ResultSet) => {
    pinCounter.current += 1;
    const pin: Pin = { id: pinCounter.current, label, result, at: Date.now() };
    setPins((prev) => [...prev, pin].slice(-MAX_PINS));
    setNote(tr("Resultado fijado: {label}. Usa «Comparar» para ver las diferencias con otro.", { label }));
  };

  useEffect(() => {
    if (!note) return;
    const timer = setTimeout(() => setNote(null), 6000);
    return () => clearTimeout(timer);
  }, [note]);

  const closeTab = (id: string, restorable = true) => {
    const index = tabs.findIndex((t) => t.id === id);
    if (index < 0) return;
    if (restorable) {
      const tab = tabs[index];
      const closed = { tab: { ...tab, initialSql: sqlTexts.current[id] ?? tab.initialSql }, index };
      closedTabs.current = [...closedTabs.current, closed].slice(-MAX_CLOSED_TABS);
    }
    delete pendingChanges.current[id];
    const remaining = tabs.filter((t) => t.id !== id);
    setTabs(remaining);
    if (activeTab === id) setActiveTab(remaining[Math.min(index, remaining.length - 1)]?.id ?? null);
  };

  const reopenTab = () => {
    let last = closedTabs.current.pop();
    // Lo que ya se volvió a abrir a mano se salta.
    while (last && tabs.some((t) => t.id === last!.tab.id)) last = closedTabs.current.pop();
    if (!last) return;
    const { tab, index } = last;
    setTabs((prev) => [...prev.slice(0, index), tab, ...prev.slice(index)]);
    setActiveTab(tab.id);
  };

  /** `Ctrl+W`: una tecla no descarta cambios sin aplicar; para eso está el botón de la pestaña. */
  const closeActiveTab = () => {
    if (!activeTab) return;
    if (pendingChanges.current[activeTab]) {
      setNote(tr("Esta pestaña tiene cambios sin aplicar. Aplícalos o descártalos antes de cerrarla con Ctrl+W."));
      return;
    }
    closeTab(activeTab);
  };
  const tabKeys = useRef({ close: closeActiveTab, reopen: reopenTab });
  tabKeys.current = { close: closeActiveTab, reopen: reopenTab };

  const saveProfile = async (profile: ConnectionProfile) => {
    await api.saveProfile(profile);
    await disconnect(profile.id);
    await reloadProfiles();
    setDialog(null);
  };

  // Elige el archivo de DBeaver o pgAdmin y enseña qué se importaría; guardar lo marcado va por `saveProfile`.
  const startImport = async () => {
    try {
      const preview = await api.importConnectionsPreview();
      if (preview) setImportPreview(preview);
    } catch (e) {
      setBanner(errorText(e));
    }
  };

  const confirmDelete = async () => {
    if (!toDelete) return;
    const id = toDelete.id;
    await api.deleteProfile(id).catch((e) => setBanner(errorText(e)));
    clearHistory(id);
    clearPositionsOf(id);
    setQuick((prev) => forget(prev, ofProfile(id)));
    forgetSessions(id);
    closeTabsOf(id);
    setToDelete(null);
    await reloadProfiles();
  };

  // Tras borrar todo lo guardado la app queda como recién instalada.
  const afterReset = async () => {
    setResetOpen(false);
    closedTabs.current = [];
    setTabs([]);
    setActiveTab(null);
    setConnected({});
    setPins([]);
    setQuick({ favorites: [], recents: [] });
    await reloadProfiles();
  };

  const startResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const move = (ev: MouseEvent) => setSidebarWidth(Math.min(600, Math.max(220, ev.clientX)));
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };

  const sqlTarget = selectedConn && selectedConn in connected ? selectedConn : (Object.keys(connected)[0] ?? null);
  const engineOfSession = (session: string) => profiles.find((p) => p.id === profileOfSession(session))?.engine;

  // Conexión de MongoDB para el shell: la de la pestaña activa, la seleccionada o la primera abierta.
  const mongoIds = Object.keys(mongoConnected);
  const activeMongo = tabs.find((t) => t.id === activeTab && (t.kind === "collection" || t.kind === "shell"));
  const mongoTarget =
    activeMongo && activeMongo.connId in mongoConnected
      ? activeMongo.connId
      : selectedConn && selectedConn in mongoConnected
        ? selectedConn
        : (mongoIds[0] ?? null);

  // Conexión de Redis para la consola: la de la pestaña activa, la seleccionada o la primera abierta.
  const kvIds = Object.keys(kvConnected);
  const activeKv = tabs.find((t) => t.id === activeTab && (t.kind === "kvkey" || t.kind === "kvconsole" || t.kind === "kvserver" || t.kind === "kvpubsub" || t.kind === "kvkeys"));
  const kvTarget =
    activeKv && activeKv.connId in kvConnected
      ? activeKv.connId
      : selectedConn && selectedConn in kvConnected
        ? selectedConn
        : (kvIds[0] ?? null);
  // En una pestaña de Redis (o con solo Redis conectado) el botón de la barra abre una consola.
  const onKvSide = !!activeKv || (!sqlTarget && !mongoTarget && !!kvTarget);

  // En una pestaña de MongoDB (o con solo MongoDB conectado) el botón de la barra abre un shell, no un editor SQL.
  const onMongoSide = !!activeMongo || (!sqlTarget && !!mongoTarget);

  // La portada va limpia: la barra de pestañas aparece con la primera pestaña (o con resultados fijados).
  const showTabbar = tabs.length > 0 || pins.length > 0;

  const persistSession = useCallback(() => {
    clearTimeout(sessionTimer.current);
    saveSession(latestSession.current.tabs, latestSession.current.activeTab, sqlTexts.current);
  }, []);
  const persistSoon = () => {
    clearTimeout(sessionTimer.current);
    sessionTimer.current = setTimeout(persistSession, 400);
  };
  useEffect(persistSession, [tabs, activeTab, persistSession]);
  useEffect(() => {
    window.addEventListener("beforeunload", persistSession);
    return () => window.removeEventListener("beforeunload", persistSession);
  }, [persistSession]);

  // En cuanto su base tiene sesión, una pestaña restaurada pasa a ser una pestaña normal.
  useEffect(() => {
    if (!tabs.some((t) => t.restored && t.connId in connected)) return;
    setTabs((prev) => prev.map((t) => (t.restored && t.connId in connected ? { ...t, restored: false } : t)));
  }, [tabs, connected]);

  const cycleTheme = () => setTheme((cur) => (cur === "auto" ? "dark" : cur === "dark" ? "light" : cur === "light" ? "warm" : "auto"));

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const key = e.key.toLowerCase();
      if (key === "n" && !e.shiftKey) {
        e.preventDefault();
        setPalette("objects");
      } else if (key === "n" && e.shiftKey) {
        e.preventDefault();
        setPalette("everywhere");
      } else if (key === "a" && e.shiftKey) {
        e.preventDefault();
        setPalette("commands");
      } else if (key === "b" && !e.shiftKey) {
        e.preventDefault();
        setSidebarHidden((hidden) => !hidden);
      } else if ((key === "w" && !e.shiftKey) || (key === "t" && e.shiftKey)) {
        // Se anula siempre, para que la ventana no haga lo suyo; con un diálogo abierto no se toca nada.
        e.preventDefault();
        if (document.querySelector(".modal-backdrop")) return;
        if (key === "w") tabKeys.current.close();
        else tabKeys.current.reopen();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  useEffect(() => {
    if (palette !== "objects" || !sqlTarget) return;
    let cancelled = false;
    setObjectsStatus(tr("Cargando objetos…"));
    api
      .searchObjects(sqlTarget)
      .then((list) => {
        if (cancelled) return;
        setObjects((prev) => ({ ...prev, [sqlTarget]: list }));
        setObjectsStatus(null);
      })
      .catch((e) => !cancelled && setObjectsStatus(errorText(e)));
    return () => {
      cancelled = true;
    };
  }, [palette, sqlTarget]);

  const objectList = sqlTarget ? (objects[sqlTarget] ?? []) : [];
  const objectByKey = useMemo(() => {
    const map = new Map<string, ObjectRef>();
    for (const o of objectList) map.set(`${o.kind}:${o.schema}.${o.name}:${o.oid}`, o);
    return map;
  }, [objectList]);

  const searchObjects = useCallback(
    (query: string): PaletteItem[] =>
      rank(objectList, query, (o) => [o.name, `${o.schema}.${o.name}`], 60).map((o) => ({
        key: `${o.kind}:${o.schema}.${o.name}:${o.oid}`,
        label: o.kind === "function" || o.kind === "procedure" ? `${o.name}(${o.detail ?? ""})` : o.name,
        detail: `${o.schema} · ${tr(KIND_LABEL[o.kind])}${
          o.kind === "index" || o.kind === "constraint" || o.kind === "trigger"
            ? ` · ${tr("en {table}", { table: o.detail ?? "" })}`
            : o.kind === "type" && o.detail
              ? ` · ${o.detail}`
              : ""
        }`,
        icon: <Icon name={KIND_ICON[o.kind]} size={14} className={"ic-" + o.kind} />,
      })),
    [objectList, lang],
  );

  const pickObject = (item: PaletteItem, alternate: boolean) => {
    const o = objectByKey.get(item.key);
    if (!o || !sqlTarget) return;
    setPalette(null);
    const openable = o.kind === "table" || o.kind === "view" || o.kind === "matview" || o.kind === "foreign";
    if (openable) revealInTree(sqlTarget, o);
    if (openable && !alternate) openTable(sqlTarget, o.schema, o.name, undefined, o.kind as RelationKind);
    else openDdl(sqlTarget, o.schema, o.name, o.kind, o.oid);
  };

  /** Lo abierto desde un buscador se despliega también en el árbol. Solo tablas y vistas: lo demás no está en él. */
  const revealInTree = (session: string, o: ObjectRef) => {
    revealCounter.current += 1;
    setReveal({ session, schema: o.schema, table: o.name, kind: o.kind as RelationKind, n: revealCounter.current });
  };

  const connectedRef = useRef(connected);
  connectedRef.current = connected;

  /**
   * Búsqueda entre todas las bases: al abrir la paleta se leen las tablas y vistas de cada base de las conexiones
   * abiertas (como mucho {INDEX_PARALLEL} a la vez, con sesiones temporales de solo lectura para las bases sin
   * sesión). El índice queda en memoria y se renueva pasados {INDEX_TTL_MS}; si se cierra la paleta, la lectura sigue.
   */
  useEffect(() => {
    if (palette !== "everywhere") return;
    const firstSession = new Map<string, string>();
    for (const key of Object.keys(connectedRef.current)) {
      const id = profileOfSession(key);
      if (!firstSession.has(id)) firstSession.set(id, key);
    }
    const stale = [...firstSession].filter(([id]) => {
      const entry = tableIndexRef.current[id];
      return !indexing.current.has(id) && !(entry && entry.at > 0 && Date.now() - entry.at < INDEX_TTL_MS);
    });
    if (stale.length === 0) return;
    for (const [id] of stale) indexing.current.add(id);

    const update = (id: string, change: (e: TableIndexEntry) => TableIndexEntry) =>
      setTableIndex((prev) => ({ ...prev, [id]: change(prev[id] ?? { at: 0, dbs: {}, failed: {} }) }));

    void (async () => {
      const jobs: { id: string; database: string }[] = [];
      const databasesOf = new Map<string, string[]>();
      await Promise.all(
        stale.map(async ([id, key]) => {
          try {
            const names = await api.listDatabases(key);
            databasesOf.set(id, names);
            for (const database of names) jobs.push({ id, database });
            update(id, (e) => ({ ...e, failed: {} }));
          } catch {
            const name = profiles.find((p) => p.id === id)?.name ?? id;
            databasesOf.set(id, Object.keys(tableIndexRef.current[id]?.dbs ?? {}));
            update(id, (e) => ({ ...e, failed: { [name]: "" } }));
          }
        }),
      );
      let done = 0;
      setIndexProgress({ done, total: jobs.length });
      let next = 0;
      const worker = async () => {
        while (next < jobs.length) {
          const { id, database } = jobs[next++];
          try {
            const list = await api.searchDatabaseRelations(id, database);
            update(id, (e) => ({ ...e, dbs: { ...e.dbs, [database]: list } }));
          } catch {
            update(id, (e) => ({ ...e, failed: { ...e.failed, [database]: "" } }));
          }
          done += 1;
          setIndexProgress({ done, total: jobs.length });
        }
      };
      await Promise.all(Array.from({ length: Math.min(INDEX_PARALLEL, jobs.length) }, worker));
      for (const [id] of stale) {
        const kept = new Set(databasesOf.get(id));
        update(id, (e) => ({
          ...e,
          at: Date.now(),
          dbs: Object.fromEntries(Object.entries(e.dbs).filter(([database]) => kept.has(database))),
        }));
        indexing.current.delete(id);
      }
      setIndexProgress(null);
    })();
  }, [palette]);

  const everywhereList = useMemo(() => {
    const list: { id: string; database: string; o: ObjectRef; key: string }[] = [];
    for (const [id, entry] of Object.entries(tableIndex)) {
      for (const [database, refs] of Object.entries(entry.dbs)) {
        for (const o of refs) list.push({ id, database, o, key: `${id}::${database}::${o.kind}:${o.schema}.${o.name}:${o.oid}` });
      }
    }
    return list;
  }, [tableIndex]);

  const everywhereByKey = useMemo(() => new Map(everywhereList.map((e) => [e.key, e])), [everywhereList]);

  const searchEverywhere = useCallback(
    (query: string): PaletteItem[] => {
      const several = Object.keys(tableIndex).length > 1;
      return rank(
        everywhereList,
        query,
        (e) => [e.o.name, `${e.o.schema}.${e.o.name}`, `${e.database}.${e.o.schema}.${e.o.name}`],
        60,
      ).map((e) => ({
        key: e.key,
        label: e.o.name,
        detail: `${several ? `${profiles.find((p) => p.id === e.id)?.name ?? e.id} › ` : ""}${e.database} · ${e.o.schema} · ${tr(KIND_LABEL[e.o.kind])}`,
        icon: <Icon name={KIND_ICON[e.o.kind]} size={14} className={"ic-" + e.o.kind} />,
      }));
    },
    [everywhereList, tableIndex, profiles, lang],
  );

  const everywhereFailed = Object.values(tableIndex).flatMap((e) => Object.keys(e.failed));

  const pickEverywhere = async (item: PaletteItem, alternate: boolean) => {
    const found = everywhereByKey.get(item.key);
    if (!found) return;
    setPalette(null);
    const session = `${found.id}::${found.database}`;
    if (!(session in connectedRef.current) && !(await connect(found.id, found.database, session))) return;
    setSelectedConn(session);
    const { o } = found;
    const openable = o.kind === "table" || o.kind === "view" || o.kind === "matview" || o.kind === "foreign";
    if (openable) revealInTree(session, o);
    if (openable && !alternate) {
      openTable(session, o.schema, o.name, undefined, o.kind as RelationKind);
    } else {
      openDdl(session, o.schema, o.name, o.kind, o.oid);
    }
  };

  /** Abre una tabla de favoritos o recientes: conecta si hace falta y la despliega en el árbol. */
  const openQuick = async (item: QuickItem) => {
    const { session, schema, table, kind } = item;
    if (!(session in connectedRef.current) && !(await connect(profileOfSession(session), databaseOfSession(session), session))) return;
    setSelectedConn(session);
    revealInTree(session, { schema, name: table, kind, detail: null, oid: 0 });
    openTable(session, schema, table, undefined, kind);
  };

  const activeTabInfo = tabs.find((t) => t.id === activeTab) ?? null;

  const commands = useMemo(() => {
    const list: (PaletteItem & { run: () => void })[] = [
      {
        key: "goto",
        label: tr("Ir a tabla, vista o función…"),
        detail: "Ctrl+N",
        icon: <Icon name="search" size={14} />,
        disabled: !sqlTarget,
        run: () => setPalette("objects"),
      },
      {
        key: "goto-everywhere",
        label: tr("Buscar tabla en todas las bases…"),
        detail: "Ctrl+Shift+N",
        icon: <Icon name="search" size={14} />,
        disabled: !sqlTarget,
        run: () => setPalette("everywhere"),
      },
      {
        key: "sidebar",
        label: sidebarHidden ? tr("Mostrar la barra lateral") : tr("Ocultar la barra lateral"),
        detail: "Ctrl+B",
        icon: <Icon name="sidebar" size={14} />,
        run: () => setSidebarHidden((hidden) => !hidden),
      },
      {
        key: "sql",
        label: tr("Nuevo editor SQL"),
        detail: sqlTarget ? nameOf(sqlTarget) : tr("conéctate primero"),
        icon: <Icon name="terminal" size={14} />,
        disabled: !sqlTarget,
        run: () => sqlTarget && openSql(sqlTarget),
      },
      {
        key: "model",
        label: tr("Nuevo modelo (diagrama desde SQL)"),
        icon: <Icon name="foreign" size={14} />,
        run: openModel,
      },
      {
        key: "schema-compare",
        label: tr("Comparar esquemas…"),
        detail: sqlTarget ? nameOf(sqlTarget) : tr("conéctate primero"),
        icon: <Icon name="compare" size={14} />,
        disabled: !sqlTarget,
        run: () => setSchemaDiffDialog(sqlTarget ? { id: sqlTarget, schema: activeTabInfo?.schema ?? "public" } : "empty"),
      },
      {
        key: "review",
        label: tr("Revisión de diseño"),
        detail: sqlTarget ? nameOf(sqlTarget) : tr("conéctate primero"),
        icon: <Icon name="alert" size={14} />,
        disabled: !sqlTarget,
        run: () => sqlTarget && openReview(sqlTarget, null),
      },
      {
        key: "er-schema",
        label: tr("Diagrama ER del schema"),
        detail: sqlTarget ? `${activeTabInfo?.schema ?? "public"}` : tr("conéctate primero"),
        icon: <Icon name="foreign" size={14} />,
        disabled: !sqlTarget,
        run: () => sqlTarget && openDiagram(sqlTarget, activeTabInfo?.schema ?? "public"),
      },
      {
        key: "er-table",
        label: tr("Diagrama ER de la tabla abierta"),
        detail: activeTabInfo?.kind === "table" ? `${activeTabInfo.schema}.${activeTabInfo.table}` : tr("abre una tabla"),
        icon: <Icon name="foreign" size={14} />,
        disabled: activeTabInfo?.kind !== "table",
        run: () =>
          activeTabInfo?.kind === "table" && openDiagram(activeTabInfo.connId, activeTabInfo.schema!, activeTabInfo.table),
      },
      {
        key: "ops",
        label: tr("Abrir operaciones (sesiones, bloqueos, estadísticas)"),
        detail: sqlTarget ? nameOf(sqlTarget) : tr("conéctate primero"),
        icon: <Icon name="settings" size={14} />,
        disabled: !sqlTarget,
        run: () => sqlTarget && openOps(sqlTarget),
      },
      {
        key: "kv-console",
        label: tr("Abrir consola de Redis"),
        detail: kvTarget ? (profiles.find((p) => p.id === kvTarget)?.name ?? "") : tr("conéctate a Redis primero"),
        icon: <Icon name="terminal" size={14} />,
        disabled: !kvTarget,
        run: () => kvTarget && openKvConsole(kvTarget, activeKv?.kvDb),
      },
      {
        key: "mongo-shell",
        label: tr("Abrir shell de MongoDB"),
        detail: mongoTarget
          ? (profiles.find((p) => p.id === mongoTarget)?.name ?? "")
          : tr("conéctate a MongoDB primero"),
        icon: <Icon name="terminal" size={14} />,
        disabled: !mongoTarget,
        run: () =>
          mongoTarget && openShell(mongoTarget, activeMongo?.connId === mongoTarget ? activeMongo.database : undefined),
      },
      {
        key: "compare",
        label: tr("Comparar resultados fijados…"),
        detail: tr("{n} fijados", { n: pins.length }),
        icon: <Icon name="compare" size={14} />,
        run: () => setCompareOpen(true),
      },
      {
        key: "ddl",
        label: tr("Ver DDL de la tabla abierta"),
        detail: activeTabInfo?.kind === "table" ? `${activeTabInfo.schema}.${activeTabInfo.table}` : tr("abre una tabla"),
        icon: <Icon name="code" size={14} />,
        disabled: activeTabInfo?.kind !== "table",
        run: () =>
          activeTabInfo?.kind === "table" &&
          openDdl(activeTabInfo.connId, activeTabInfo.schema!, activeTabInfo.table!, "table"),
      },
      {
        key: "close",
        label: tr("Cerrar la pestaña actual"),
        detail: "Ctrl+W",
        icon: <Icon name="close" size={14} />,
        disabled: !activeTabInfo,
        run: () => activeTabInfo && closeTab(activeTabInfo.id),
      },
      {
        key: "reopen",
        label: tr("Restaurar la última pestaña cerrada"),
        detail: "Ctrl+Shift+T",
        icon: <Icon name="refresh" size={14} />,
        run: () => tabKeys.current.reopen(),
      },
      {
        key: "theme",
        label: tr("Cambiar tema (automático, oscuro, claro, cálido)"),
        icon: <Icon name="moon" size={14} />,
        run: cycleTheme,
      },
      {
        key: "new-connection",
        label: tr("Nueva conexión…"),
        icon: <Icon name="plus" size={14} />,
        run: () => setDialog({ profile: null }),
      },
      {
        key: "import-connections",
        label: tr("Importar conexiones de DBeaver o pgAdmin…"),
        icon: <Icon name="download" size={14} />,
        run: () => void startImport(),
      },
      {
        key: "settings",
        label: tr("Ajustes…"),
        icon: <Icon name="settings" size={14} />,
        run: () => setSettingsOpen(true),
      },
      {
        key: "reset",
        label: tr("Borrar conexiones y contraseñas guardadas…"),
        detail: tr("{n} guardadas", { n: profiles.length }),
        icon: <Icon name="trash" size={14} />,
        run: () => setResetOpen(true),
      },
    ];
    // Lo que el motor de la conexión no sabe hacer no se ofrece (sin conexión se muestra, desactivado).
    const needs: Record<string, Capability> = {
      "schema-compare": "schema_tools",
      review: "schema_tools",
      "er-schema": "schema_tools",
      "er-table": "schema_tools",
      ops: "operations",
    };
    return list.filter((c) => {
      const capability = needs[c.key];
      const session = c.key === "er-table" ? (activeTabInfo?.kind === "table" ? activeTabInfo.connId : null) : sqlTarget;
      return !capability || !session || engineCan(engineOfSession(session), capability);
    });
  }, [sqlTarget, mongoTarget, kvTarget, pins.length, activeTabInfo, profiles, tabs, lang]);

  const searchCommands = useCallback(
    (query: string): PaletteItem[] => rank(commands, query, (c) => [c.label], 30),
    [commands],
  );

  return (
    <div
      className={"app" + (sidebarHidden ? " no-sidebar" : "")}
      style={{ gridTemplateColumns: sidebarHidden ? "42px 1fr" : `${sidebarWidth}px 4px 1fr` }}
    >
      {sidebarHidden && (
        <div className="sidebar-rail">
          <button
            className="ghost icon-btn"
            title={tr("Mostrar la barra lateral (Ctrl+B)")}
            aria-label={tr("Mostrar la barra lateral (Ctrl+B)")}
            onClick={() => setSidebarHidden(false)}
          >
            <Icon name="sidebar" size={15} />
          </button>
        </div>
      )}
      <Sidebar
        onHide={() => setSidebarHidden(true)}
        profiles={profiles}
        connected={connected}
        selectedConn={selectedConn}
        theme={theme}
        onCycleTheme={cycleTheme}
        onSettings={() => setSettingsOpen(true)}
        onNewModel={openModel}
        onSelectConn={setSelectedConn}
        onConnect={connect}
        onDisconnect={disconnect}
        onReconnect={reconnect}
        onNew={(engine) => setDialog({ profile: null, engine })}
        openRequest={openRequest}
        reveal={reveal}
        shortcuts={[
          { keys: ["Ctrl", "N"], label: tr("Ir a objeto"), disabled: !sqlTarget, run: () => setPalette("objects") },
          { keys: ["Ctrl", tr("Mayús"), "N"], label: tr("Buscar en todas las bases"), disabled: !sqlTarget, run: () => setPalette("everywhere") },
          { keys: ["Ctrl", tr("Mayús"), "A"], label: tr("Comandos"), run: () => setPalette("commands") },
        ]}
        mongoConnected={Object.fromEntries(Object.keys(mongoConnected).map((k) => [k, true]))}
        onMongoConnect={connectMongo}
        mongoWritable={Object.fromEntries(Object.entries(mongoConnected).map(([k, info]) => [k, !info.readOnly]))}
        onMongoSetReadOnly={changeMongoReadOnly}
        kvConnected={Object.fromEntries(Object.keys(kvConnected).map((k) => [k, true]))}
        kvWritable={Object.fromEntries(Object.entries(kvConnected).map(([k, info]) => [k, !info.readOnly]))}
        onKvConnect={connectKv}
        onOpenKey={openKey}
        onOpenKvConsole={openKvConsole}
        onOpenKvKeys={openKvKeys}
        onOpenKvServer={openKvServer}
        onOpenKvPubSub={openKvPubSub}
        kvRefresh={kvRefresh}
        onKvSetReadOnly={changeKvReadOnly}
        onOpenCollection={openCollection}
        onOpenShell={openShell}
        onEdit={(profile) => setDialog({ profile })}
        onAiAccess={setAiProfile}
        onAiPanel={() => setAiPanel(true)}
        onDelete={setToDelete}
        onOpenSql={(connId, sql) => openSql(connId, sql)}
        onOpenOps={openOps}
        onOpenDiagram={openDiagram}
        onOpenReview={openReview}
        onCompareSchema={(connId, schema) => setSchemaDiffDialog({ id: connId, schema })}
        onCompareTable={(id, schema, table) => setTableCompare({ id, schema, table })}
        onDesignTable={(id, schema, table) => setDesigning({ id, schema, table })}
        onSetReadOnly={changeReadOnly}
        quick={quick}
        onOpenQuick={(item) => void openQuick(item)}
        onToggleFavorite={(item) => setQuick((prev) => toggleFavorite(prev, item))}
        onClearRecents={() => setQuick((prev) => ({ ...prev, recents: [] }))}
        onObjectDropped={(connId, schema, name) => {
          setQuick((prev) => forget(prev, (i) => i.session === connId && i.schema === schema && i.table === name));
          closeTabsWhere(
            (t) =>
              t.connId === connId &&
              t.schema === schema &&
              t.table === name &&
              (t.kind === "table" || t.kind === "ddl"),
          );
        }}
        onDatabaseDropped={(profileId, database) => {
          const key = `${profileId}::${database}`;
          setQuick((prev) => forget(prev, (i) => i.session === key));
          setConnected((prev) => Object.fromEntries(Object.entries(prev).filter(([k]) => k !== key)));
          closeTabsWhere((t) => t.connId === key);
          setSelectedConn((cur) => (cur === key ? null : cur));
          setNote(tr("Base de datos {name} eliminada.", { name: database }));
        }}
        onOpenTable={(connId, schema, table, kind) => openTable(connId, schema, table, undefined, kind)}
        onOpenDdl={openDdl}
      />
      <div className="resizer" onMouseDown={startResize} />
      <main className="main">
        {note && (
          <div className="alert alert-ok banner">
            <Icon name="pin" size={15} />
            <span>{note}</span>
            <button className="ghost icon-btn" onClick={() => setNote(null)} title={tr("Cerrar")}>
              <Icon name="close" />
            </button>
          </div>
        )}
        {banner && (
          <div className="alert alert-error banner">
            <Icon name="alert" size={15} />
            <span>{banner}</span>
            <button className="ghost icon-btn" onClick={() => setBanner(null)} title={tr("Cerrar")}>
              <Icon name="close" />
            </button>
          </div>
        )}
        {showTabbar && (
          <div className="tabbar">
            {tabs.map((t) => (
              <div
                key={t.id}
                className={"tab" + (t.id === activeTab ? " active" : "") + (isProduction(t.connId) ? " prod" : "")}
                onClick={() => setActiveTab(t.id)}
                title={
                  t.kind === "collection"
                    ? `${profiles.find((p) => p.id === t.connId)?.name ?? ""} · ${t.database}.${t.collection}`
                    : t.kind === "kvkey"
                      ? `${profiles.find((p) => p.id === t.connId)?.name ?? ""} · db${t.kvDb} · ${t.kvKey}`
                      : t.kind === "kvserver" || t.kind === "kvpubsub"
                      ? `${profiles.find((p) => p.id === t.connId)?.name ?? ""} · ${serverLabelOf(t.connId)}`
                      : t.kind === "table"
                      ? `${nameOf(t.connId)} · ${t.schema}.${t.table}`
                      : t.kind === "model"
                      ? t.title
                      : nameOf(t.connId)
                }
              >
                <Icon
                  name={
                    t.kind === "sql" || t.kind === "shell" || t.kind === "kvconsole"
                      ? "terminal"
                      : t.kind === "kvkey" || t.kind === "kvkeys"
                        ? "key"
                        : t.kind === "kvserver"
                          ? "server"
                        : t.kind === "kvpubsub"
                          ? "sequence"
                        : t.kind === "ops"
                        ? "settings"
                        : t.kind === "schemadiff"
                          ? "compare"
                          : t.kind === "diagram" || t.kind === "model"
                          ? "foreign"
                          : t.kind === "review"
                            ? "alert"
                          : t.kind === "ddl"
                            ? "code"
                            : "table"
                  }
                  className={t.kind === "sql" || t.kind === "shell" || t.kind === "kvconsole" ? "ic-sql" : t.kind === "ddl" ? "ic-ddl" : "ic-table"}
                />
                <span className="tab-title">{t.title}</span>
                <button
                  className="ghost icon-btn tab-close"
                  title={tr("Cerrar pestaña")}
                  onClick={(e) => {
                    e.stopPropagation();
                    closeTab(t.id);
                  }}
                >
                  <Icon name="close" size={12} />
                </button>
              </div>
            ))}
            <span className="spacer" />
            {pins.length > 0 && (
              <button className="new-sql" onClick={() => setCompareOpen(true)} title={tr("Comparar resultados fijados")}>
                <Icon name="compare" size={13} /> {tr("Comparar")} ({pins.length})
              </button>
            )}
            {tabs.length === 0 ? null : onKvSide ? (
              <button
                className="new-sql"
                disabled={!kvTarget}
                onClick={() => kvTarget && openKvConsole(kvTarget, activeKv?.kvDb)}
                title={tr("Nueva consola de Redis")}
              >
                <Icon name="plus" size={13} /> {tr("Consola")}
              </button>
            ) : onMongoSide ? (
              // la pestaña de una colección ya tiene su propio botón «Shell», que lleva la consulta actual
              activeMongo?.kind === "collection" ? null : (
              <button
                className="new-sql"
                disabled={!mongoTarget}
                onClick={() => mongoTarget && openShell(mongoTarget, activeMongo?.database)}
                title={tr("Nuevo shell de MongoDB")}
              >
                <Icon name="plus" size={13} /> Shell
              </button>
              )
            ) : (
              <button
                className="new-sql"
                disabled={!sqlTarget}
                onClick={() => sqlTarget && openSql(sqlTarget)}
                title={sqlTarget ? tr("Nuevo editor SQL en {name}", { name: nameOf(sqlTarget) }) : tr("Conéctate primero")}
              >
                <Icon name="plus" size={13} /> SQL
              </button>
            )}
          </div>
        )}
        <div className="tab-content">
          {tabs.length === 0 && (
            <StartScreen
              profiles={profiles}
              logo={logoLarge}
              onNew={(engine) => setDialog({ profile: null, engine })}
              onImport={() => void startImport()}
              onNewModel={openModel}
              onOpen={(profile) => {
                // La conexión se abre en el árbol: con la barra escondida no se vería nada.
                setSidebarHidden(false);
                setOpenRequest((prev) => ({ id: profile.id, n: (prev?.n ?? 0) + 1 }));
              }}
            />
          )}
          {tabs.map((t) => (
            <div key={t.id} className="tab-pane" hidden={t.id !== activeTab}>
              {t.restored ? (
                <RestoredTab
                  name={nameOf(t.connId)}
                  known={profiles.some((p) => p.id === profileOfSession(t.connId))}
                  production={isProduction(t.connId)}
                  text={t.initialSql}
                  onConnect={async () => {
                    if (await connect(profileOfSession(t.connId), databaseOfSession(t.connId), t.connId)) setSelectedConn(t.connId);
                  }}
                />
              ) : t.kind === "model" ? (
                <ModelTab
                  id={t.id}
                  initialSql={t.initialSql}
                  onTitle={(title) => renameTab(t.id, title)}
                  onTextChange={(text) => {
                    sqlTexts.current[t.id] = text;
                    persistSoon();
                  }}
                />
              ) : t.kind === "schemadiff" ? (
                <SchemaCompareTab
                  sourceId={t.cmp!.sourceId}
                  sourceSchema={t.cmp!.sourceSchema}
                  targetId={t.cmp!.targetId}
                  targetSchema={t.cmp!.targetSchema}
                  sourceLabel={`${nameOf(t.cmp!.sourceId)} · ${t.cmp!.sourceSchema}`}
                  targetLabel={`${nameOf(t.cmp!.targetId)} · ${t.cmp!.targetSchema}`}
                  targetProduction={isProduction(t.cmp!.targetId)}
                  onOpenSql={(connId, sql) => openSql(connId, sql)}
                />
              ) : t.kind === "review" ? (
                <ReviewTab
                  connId={t.connId}
                  schema={t.schema ?? null}
                  production={isProduction(t.connId)}
                  onOpenTable={(schema, table) => openTable(t.connId, schema, table)}
                  onOpenSql={(sql) => openSql(t.connId, sql)}
                />
              ) : t.kind === "diagram" ? (
                <DiagramTab
                  connId={t.connId}
                  schema={t.schema!}
                  table={t.table}
                  production={isProduction(t.connId)}
                  onOpenTable={(schema, table) => openTable(t.connId, schema, table)}
                  onOpenDdl={(schema, table) => openDdl(t.connId, schema, table, "table")}
                />
              ) : t.kind === "ops" ? (
                <OpsTab connId={t.connId} database={databaseOfSession(t.connId)} production={isProduction(t.connId)} />
              ) : t.kind === "shell" ? (
                <MongoShellTab
                  profileId={t.connId}
                  database={t.database!}
                  production={isProduction(t.connId)}
                  initialInput={t.shellInput}
                  onDatabase={(db) => renameTab(t.id, `Shell · ${db}`)}
                />
              ) : t.kind === "kvkey" ? (
                <RedisKeyTab
                  profileId={t.connId}
                  db={t.kvDb!}
                  keyName={t.kvKey!}
                  keyHex={t.kvHex}
                  production={isProduction(t.connId)}
                  serverLabel={serverLabelOf(t.connId)}
                  readOnly={kvConnected[t.connId]?.readOnly ?? true}
                  onSetReadOnly={(enabled, confirm) => changeKvReadOnly(t.connId, enabled, confirm)}
                  onDeleted={() => closeTab(t.id, false)}
                  onRenamed={(newKey) => {
                    closeTab(t.id, false);
                    openKey(t.connId, t.kvDb!, newKey);
                  }}
                  onOpenKey={(key) => openKey(t.connId, t.kvDb!, key)}
                  onChanged={() => setKvRefresh((n) => n + 1)}
                />
              ) : t.kind === "kvkeys" ? (
                <RedisKeysTab
                  profileId={t.connId}
                  db={t.kvDb ?? 0}
                  initialPattern={t.kvPattern ?? ""}
                  production={isProduction(t.connId)}
                  refreshN={kvRefresh}
                  onOpenKey={(key, hex) => openKey(t.connId, t.kvDb ?? 0, key, hex)}
                />
              ) : t.kind === "kvpubsub" ? (
                <RedisPubSubTab
                  profileId={t.connId}
                  db={t.kvDb ?? 0}
                  production={isProduction(t.connId)}
                  serverLabel={serverLabelOf(t.connId)}
                  readOnly={kvConnected[t.connId]?.readOnly ?? true}
                  onSetReadOnly={(enabled, confirm) => changeKvReadOnly(t.connId, enabled, confirm)}
                />
              ) : t.kind === "kvserver" ? (
                <RedisServerTab
                  profileId={t.connId}
                  db={t.kvDb ?? 0}
                  production={isProduction(t.connId)}
                  serverLabel={serverLabelOf(t.connId)}
                  readOnly={kvConnected[t.connId]?.readOnly ?? true}
                  onSetReadOnly={(enabled, confirm) => changeKvReadOnly(t.connId, enabled, confirm)}
                  onOpenKey={(db, key, hex) => openKey(t.connId, db, key, hex)}
                />
              ) : t.kind === "kvconsole" ? (
                <RedisConsoleTab
                  profileId={t.connId}
                  db={t.kvDb ?? 0}
                  production={isProduction(t.connId)}
                  serverLabel={serverLabelOf(t.connId)}
                  readOnly={kvConnected[t.connId]?.readOnly ?? true}
                  onSetReadOnly={(enabled, confirm) => changeKvReadOnly(t.connId, enabled, confirm)}
                  onDatabase={(db) => renameTab(t.id, `${tr("Consola")} · db${db}`)}
                />
              ) : t.kind === "collection" ? (
                <MongoCollectionTab
                  profileId={t.connId}
                  database={t.database!}
                  collection={t.collection!}
                  production={isProduction(t.connId)}
                  readOnly={mongoConnected[t.connId]?.readOnly ?? true}
                  onSetReadOnly={(enabled, confirm) => changeMongoReadOnly(t.connId, t.database!, enabled, confirm)}
                  onOpenShell={(input) => openShell(t.connId, t.database, input)}
                />
              ) : t.kind === "table" ? (
                <TableTab
                  connId={t.connId}
                  schema={t.schema!}
                  table={t.table!}
                  initialFilters={t.filters}
                  readOnly={connected[t.connId]?.readOnly ?? true}
                  production={isProduction(t.connId)}
                  onSetReadOnly={(enabled, confirm) => changeReadOnly(t.connId, enabled, confirm)}
                  onOpenTable={(schema, table, filters) => openTable(t.connId, schema, table, filters)}
                  onOpenInSql={(sql) => openSql(t.connId, sql)}
                  onPin={pinResult}
                  onPendingChange={(n) => {
                    pendingChanges.current[t.id] = n;
                  }}
                />
              ) : t.kind === "ddl" ? (
                <div className={"tab-body" + (isProduction(t.connId) ? " is-prod" : "")}>
                  <DdlView
                    connId={t.connId}
                    schema={t.schema!}
                    name={t.table!}
                    kind={t.ddl!.kind}
                    oid={t.ddl!.oid}
                    onOpenInSql={(sql) => openSql(t.connId, sql)}
                  />
                </div>
              ) : (
                <SqlTab
                  connId={t.connId}
                  connName={nameOf(t.connId)}
                  readOnly={connected[t.connId]?.readOnly ?? true}
                  production={isProduction(t.connId)}
                  canExplain={engineCan(engineOfSession(t.connId), "explain")}
                  initialSql={t.initialSql}
                  onTextChange={(text) => {
                    sqlTexts.current[t.id] = text;
                    persistSoon();
                  }}
                  onSetReadOnly={(enabled, confirm) => changeReadOnly(t.connId, enabled, confirm)}
                  onTitle={(title) => renameTab(t.id, title)}
                  onPin={pinResult}
                  onOpenTable={(schema, table) => openTable(t.connId, schema, table)}
                  canTransact={engineCan(engineOfSession(t.connId), "manual_transaction")}
                  canCheck={engineCan(engineOfSession(t.connId), "sql_check")}
                />
              )}
            </div>
          ))}
        </div>
      </main>

      {palette === "objects" && (
        <Palette
          title={tr("Ir a objeto")}
          placeholder={
            sqlTarget
              ? tr("Buscar en {name}: tablas, vistas, funciones…", { name: nameOf(sqlTarget) })
              : tr("Conéctate a una base primero")
          }
          search={searchObjects}
          version={objectList}
          status={
            !sqlTarget
              ? tr("Conéctate a una base de datos para buscar sus objetos.")
              : objectList.length === 0
                ? objectsStatus
                : null
          }
          hint={tr("Enter abre · Ctrl+Enter abre el DDL · Esc cierra")}
          onPick={pickObject}
          onClose={() => setPalette(null)}
        />
      )}
      {palette === "everywhere" && (
        <Palette
          title={tr("Buscar en todas las bases")}
          placeholder={sqlTarget ? tr("Tabla o vista en cualquier base conectada…") : tr("Conéctate a una base primero")}
          search={searchEverywhere}
          version={everywhereList}
          status={
            !sqlTarget
              ? tr("Conéctate a una base de datos para buscar sus objetos.")
              : indexProgress
                ? tr("Leyendo bases… {done}/{total}", indexProgress)
                : everywhereFailed.length > 0
                  ? tr("No se pudo leer: {names}", { names: everywhereFailed.join(", ") })
                  : null
          }
          hint={tr("Enter abre · Ctrl+Enter abre el DDL · Esc cierra")}
          onPick={(item, alternate) => void pickEverywhere(item, alternate)}
          onClose={() => setPalette(null)}
        />
      )}
      {palette === "commands" && (
        <Palette
          title={tr("Comandos")}
          placeholder={tr("Escribe un comando…")}
          search={searchCommands}
          version={commands}
          hint={tr("Enter ejecuta · Esc cierra")}
          onPick={(item) => {
            setPalette(null);
            commands.find((c) => c.key === item.key)?.run();
          }}
          onClose={() => setPalette(null)}
        />
      )}
      {schemaDiffDialog && (
        <SchemaCompareDialog
          sessions={Object.keys(connected).map((key) => ({ key, label: nameOf(key) }))}
          initialSource={schemaDiffDialog === "empty" ? undefined : schemaDiffDialog}
          onCompare={(req) => {
            setSchemaDiffDialog(null);
            openSchemaCompare(req);
          }}
          onClose={() => setSchemaDiffDialog(null)}
        />
      )}
      {designing && (
        <TableDesigner
          connId={designing.id}
          schema={designing.schema}
          table={designing.table}
          onOpenSql={(sql) => {
            openSql(designing.id, sql);
            setDesigning(null);
          }}
          onClose={() => setDesigning(null)}
        />
      )}
      {tableCompare && (
        <TableCompareDialog
          source={tableCompare}
          sessions={Object.keys(connected).map((key) => ({ key, label: nameOf(key) }))}
          onClose={() => setTableCompare(null)}
        />
      )}
      {compareOpen && (
        <CompareDialog
          pins={pins}
          onRemove={(id) => setPins((prev) => prev.filter((p) => p.id !== id))}
          onClose={() => setCompareOpen(false)}
        />
      )}

      {settingsOpen && (
        <SettingsDialog
          theme={theme}
          onTheme={setTheme}
          onEraseData={() => {
            setSettingsOpen(false);
            setResetOpen(true);
          }}
          onClose={() => setSettingsOpen(false)}
        />
      )}
      {importPreview && (
        <ImportConnectionsDialog
          preview={importPreview}
          onClose={() => setImportPreview(null)}
          onDone={(n) => {
            setImportPreview(null);
            setNote(tr("{n} conexiones importadas. Edita cada una para añadir su contraseña.", { n }));
            void reloadProfiles();
          }}
        />
      )}
      {resetOpen && (
        <ResetDialog count={profiles.length} onDone={() => void afterReset()} onClose={() => setResetOpen(false)} />
      )}
      {dialog && (
        <ConnectionDialog
          initial={dialog.profile}
          initialEngine={dialog.engine}
          onSave={saveProfile}
          onClose={() => setDialog(null)}
        />
      )}
      {aiPanel && <AiAccessPanel profiles={profiles} onConfigure={setAiProfile} onClose={() => setAiPanel(false)} />}
      {aiProfile && (() => {
        // La base que se ofrece por defecto es la que estás mirando (la seleccionada), si no la última que abriste.
        const open = Object.keys(connected).filter((k) => profileOfSession(k) === aiProfile.id);
        const active = selectedConn && open.includes(selectedConn) ? selectedConn : open[open.length - 1];
        return <AiAccessDialog profile={aiProfile} session={active} openDatabases={open.map(databaseOfSession)} onClose={() => setAiProfile(null)} />;
      })()}
      {toDelete && (
        <div className="modal-backdrop" onMouseDown={() => setToDelete(null)}>
          <div className="modal small" onMouseDown={(e) => e.stopPropagation()}>
            <h2>{tr("Eliminar conexión")}</h2>
            <p>
              {tr("¿Eliminar")} <strong>{toDelete.name}</strong>{tr("? Solo se borra de Hyrax, no de la base de datos.")}
            </p>
            <div className="modal-actions">
              <span className="spacer" />
              <button onClick={() => setToDelete(null)}>{tr("Cancelar")}</button>
              <button className="danger" onClick={confirmDelete}>
                {tr("Eliminar")}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
