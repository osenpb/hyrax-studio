// Las pestañas que vuelven al reabrir la aplicación: tablas (sin filtros, que podrían llevar datos), editores SQL y modelos.
// El texto de los editores se guarda en claro, como el historial, y solo si el historial está activado.
import type { ColumnFilter } from "./api";
import { historyEnabled } from "./history";

export interface SavedTab {
  id: string;
  kind: "table" | "sql" | "model";
  connId: string;
  title: string;
  schema?: string;
  table?: string;
  text?: string;
}

export interface SavedSession {
  tabs: SavedTab[];
  active: string | null;
}

const KEY = "hyrax-session";
const MAX_TABS = 30;
/** Un script mayor que esto no se guarda: para eso están los archivos `.sql`. */
const MAX_TEXT = 200_000;

const isSaved = (v: unknown): v is SavedTab => {
  const t = v as SavedTab | null;
  if (!t || typeof t.id !== "string" || typeof t.connId !== "string" || typeof t.title !== "string") return false;
  if (t.kind === "table") return typeof t.schema === "string" && typeof t.table === "string";
  return (t.kind === "sql" || t.kind === "model") && typeof t.text === "string";
};

export function loadSession(): SavedSession {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "null");
    const tabs = Array.isArray(raw?.tabs) ? (raw.tabs as unknown[]).filter(isSaved).slice(0, MAX_TABS) : [];
    const active = tabs.some((t) => t.id === raw?.active) ? (raw.active as string) : (tabs[0]?.id ?? null);
    return { tabs, active };
  } catch {
    return { tabs: [], active: null };
  }
}

interface OpenTab {
  id: string;
  kind: string;
  connId: string;
  title: string;
  schema?: string;
  table?: string;
  filters?: ColumnFilter[];
  initialSql?: string;
}

export function saveSession(tabs: OpenTab[], active: string | null, texts: Record<string, string>) {
  const withSql = historyEnabled();
  const saved: SavedTab[] = [];
  for (const t of tabs) {
    const base = { id: t.id, connId: t.connId, title: t.title };
    if (t.kind === "table" && !t.filters) saved.push({ ...base, kind: "table", schema: t.schema, table: t.table });
    if ((t.kind === "sql" || t.kind === "model") && withSql) {
      const text = texts[t.id] ?? t.initialSql ?? "";
      if (text.length <= MAX_TEXT) saved.push({ ...base, kind: t.kind, text });
    }
  }
  try {
    localStorage.setItem(KEY, JSON.stringify({ tabs: saved.slice(-MAX_TABS), active }));
  } catch {
    // Sin sitio o sin almacenamiento: la sesión no vuelve, pero nada falla.
  }
}
