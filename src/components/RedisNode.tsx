import { useEffect, useMemo, useRef, useState } from "react";
import { api, errorText, KV_KINDS, type ConnectionProfile, type KvDbInfo, type KvKeyItem, type KvKind } from "../api";
import RedisNewKeyDialog from "./RedisNewKeyDialog";
import RedisBulkDeleteDialog from "./RedisBulkDeleteDialog";
import { RedisExportDialog, RedisImportDialog } from "./RedisTransferDialogs";
import { copyText } from "../clipboard";
import { ActionButton, Row } from "./TreeRow";
import ContextMenu, { type MenuItem } from "./ContextMenu";
import Icon from "./Icon";
import { t } from "../i18n";
import { buildKeyTree, flattenKeyTree, folderPattern } from "../redisTree";

interface Props {
  profile: ConnectionProfile;
  connected: boolean;
  /** Abre la sesión; devuelve false si falló (el aviso lo muestra quien llama). */
  onConnect: (profileId: string) => Promise<boolean>;
  onDisconnect: (profileId: string) => void;
  onReconnect: (profileId: string) => Promise<boolean>;
  onEdit: (profile: ConnectionProfile) => void;
  onAiAccess?: (profile: ConnectionProfile) => void;
  onDelete: (profile: ConnectionProfile) => void;
  /** `hex` trae los bytes del nombre cuando no es UTF-8. */
  onOpenKey: (profileId: string, db: number, key: string, hex?: string | null) => void;
  onOpenConsole: (profileId: string, db?: number) => void;
  /** Abre en la pantalla principal las claves de una base, filtradas por un patrón. */
  onOpenKeys: (profileId: string, db: number, pattern: string) => void;
  /** Abre el panel del servidor (resumen, clientes, consultas lentas, análisis de claves). */
  onOpenServer?: (profileId: string) => void;
  /** Abre la pestaña de Pub/Sub. */
  onOpenPubSub?: (profileId: string) => void;
  /** La pantalla de inicio pide abrir esta conexión (n cambia en cada petición). */
  openRequestN?: number;
  /** Cambia cuando el conjunto de claves cambió desde fuera (renombrar, duplicar, eliminar): se vuelve a leer lo abierto. */
  refreshN?: number;
  /** Modo de la sesión (solo lectura por omisión) y cómo cambiarlo, para el borrado masivo. */
  readOnly?: boolean;
  onSetReadOnly?: (profileId: string, readOnly: boolean, confirm?: string) => Promise<void>;
}

/** Cuántas claves se piden por viaje y cuántas se buscan como mínimo antes de dejar de insistir. */
const PAGE = 200;
const WANTED = 50;
const MAX_ROUNDS = 20;

interface Listing {
  keys: KvKeyItem[];
  cursor: string;
  loading: boolean;
  error: string | null;
  pattern: string;
  kind: KvKind | "";
}

const empty = (): Listing => ({ keys: [], cursor: "0", loading: false, error: null, pattern: "", kind: "" });

/** Una conexión de Redis en el árbol: servidor → bases numeradas → claves. */
export default function RedisNode(props: Props) {
  const { profile, connected } = props;
  const id = profile.id;
  const defaultDb = profile.redis?.db ?? 0;
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [databases, setDatabases] = useState<KvDbInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [openDbs, setOpenDbs] = useState<Set<number>>(new Set());
  const [showEmpty, setShowEmpty] = useState(false);
  const [listings, setListings] = useState<Record<number, Listing>>({});
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);
  const [creatingIn, setCreatingIn] = useState<number | null>(null);
  const [exporting, setExporting] = useState<{ db: number; pattern: string; kind: KvKind | null } | null>(null);
  const [importingTo, setImportingTo] = useState<number | null>(null);
  const [bulk, setBulk] = useState<{ db: number; pattern: string; kind: KvKind | null } | null>(null);
  /** Carpetas abiertas por base (la ruta completa, p. ej. `user:1`). */
  const [openFolders, setOpenFolders] = useState<Record<number, Set<string>>>({});

  const used = databases?.filter((d) => d.keys > 0 || d.index === defaultDb);
  const hideEmpty = !showEmpty && !!used && used.length > 0;
  const visible = hideEmpty ? used : databases;
  const hiddenCount = databases && used ? databases.length - used.length : 0;

  const loadDatabases = async () => {
    setError(null);
    try {
      setDatabases(await api.kvDatabases(id));
    } catch (e) {
      setError(errorText(e));
    }
  };

  const patch = (db: number, change: Partial<Listing>) =>
    setListings((prev) => ({ ...prev, [db]: { ...(prev[db] ?? empty()), ...change } }));

  /** Pide páginas hasta reunir unas cuantas claves: un `SCAN` con filtro puede devolver páginas vacías. */
  const loadKeys = async (db: number, reset: boolean, pattern?: string, kind?: KvKind | "") => {
    const base = reset ? empty() : (listings[db] ?? empty());
    const filter = { pattern: pattern ?? base.pattern, kind: kind ?? base.kind };
    setListings((prev) => ({ ...prev, [db]: { ...base, ...filter, loading: true, error: null } }));
    let cursor = base.cursor;
    let keys = base.keys;
    const seen = new Set(keys.map((k) => k.key));
    const startLength = keys.length;
    try {
      for (let round = 0; round < MAX_ROUNDS; round++) {
        const page = await api.kvScan(id, db, cursor, filter.pattern, PAGE, filter.kind || null);
        const fresh = page.keys.filter((k) => !seen.has(k.key));
        fresh.forEach((k) => seen.add(k.key));
        keys = [...keys, ...fresh];
        cursor = page.cursor;
        if (cursor === "0" || keys.length - startLength >= WANTED) break;
      }
      patch(db, { ...filter, keys, cursor, loading: false });
    } catch (e) {
      patch(db, { ...filter, keys, cursor, loading: false, error: errorText(e) });
    }
  };

  const clickServer = async () => {
    if (busy) return;
    if (connected) {
      const opening = !open;
      setOpen(opening);
      if (opening && !databases) await loadDatabases();
      return;
    }
    setBusy(true);
    try {
      if (await props.onConnect(id)) {
        setOpen(true);
        await loadDatabases();
      }
    } finally {
      setBusy(false);
    }
  };

  const clickDatabase = async (index: number) => {
    const opening = !openDbs.has(index);
    setOpenDbs((prev) => {
      const next = new Set(prev);
      if (opening) next.add(index);
      else next.delete(index);
      return next;
    });
    if (opening && !listings[index]) await loadKeys(index, true);
  };

  const keyMenu = (e: React.MouseEvent, db: number, item: KvKeyItem) => {
    e.preventDefault();
    e.stopPropagation();
    setMenu({
      x: e.clientX,
      y: e.clientY,
      items: [
        { key: "open", label: t("Abrir clave"), icon: <Icon name="open" size={13} />, onClick: () => props.onOpenKey(id, db, item.key, item.hex) },
        { key: "copy", label: t("Copiar nombre"), icon: <Icon name="copy" size={13} />, onClick: () => void copyText(item.key) },
      ],
    });
  };

  const toggleFolder = (db: number, path: string) =>
    setOpenFolders((prev) => {
      const next = new Set(prev[db] ?? []);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return { ...prev, [db]: next };
    });

  const folderMenu = (e: React.MouseEvent, db: number, path: string) => {
    e.preventDefault();
    e.stopPropagation();
    setMenu({
      x: e.clientX,
      y: e.clientY,
      items: [
        { key: "view", label: t("Ver claves"), icon: <Icon name="open" size={13} />, onClick: () => props.onOpenKeys(id, db, folderPattern(path)) },
        { key: "pattern", label: t("Copiar patrón ({pattern})", { pattern: folderPattern(path) }), icon: <Icon name="copy" size={13} />, onClick: () => void copyText(folderPattern(path)) },
        { key: "export", label: t("Exportar la carpeta…"), icon: <Icon name="download" size={13} />, onClick: () => setExporting({ db, pattern: folderPattern(path), kind: null }) },
        ...(profile.production
          ? []
          : [{ key: "delete", label: t("Eliminar las claves de la carpeta…"), icon: <Icon name="trash" size={13} />, danger: true, onClick: () => setBulk({ db, pattern: folderPattern(path), kind: null }) }]),
      ],
    });
  };

  const reconnect = () => {
    if (busy) return;
    setBusy(true);
    void props
      .onReconnect(id)
      .then((ok) => (ok ? loadDatabases() : undefined))
      .finally(() => setBusy(false));
  };

  // Lo que no cabe en la fila sin tapar el nombre de la conexión.
  const serverMenu = (e: React.MouseEvent) => {
    if (!connected) return;
    e.preventDefault();
    e.stopPropagation();
    setMenu({
      x: e.clientX,
      y: e.clientY,
      items: [
        ...(props.onOpenServer
          ? [{ key: "server", label: t("Panel del servidor"), icon: <Icon name="settings" size={13} />, onClick: () => props.onOpenServer?.(id) }]
          : []),
        ...(props.onOpenPubSub
          ? [{ key: "pubsub", label: t("Pub/Sub"), icon: <Icon name="sequence" size={13} />, onClick: () => props.onOpenPubSub?.(id) }]
          : []),
        { key: "reload", label: t("Recargar bases de datos"), icon: <Icon name="refresh" size={13} />, onClick: () => void loadDatabases() },
        { key: "reconnect", label: t("Reconectar (usa las credenciales guardadas)"), icon: <Icon name="plug" size={13} />, onClick: reconnect },
        { key: "edit", label: t("Editar"), icon: <Icon name="edit" size={13} />, onClick: () => props.onEdit(profile) },
        { key: "delete", label: t("Eliminar"), icon: <Icon name="trash" size={13} />, danger: true, onClick: () => props.onDelete(profile) },
      ],
    });
  };

  const databaseMenu = (e: React.MouseEvent, db: number) => {
    e.preventDefault();
    e.stopPropagation();
    setMenu({
      x: e.clientX,
      y: e.clientY,
      items: [
        { key: "view", label: t("Ver claves"), icon: <Icon name="open" size={13} />, onClick: () => props.onOpenKeys(id, db, listings[db]?.pattern ?? "") },
        { key: "new", label: t("Nueva clave…"), icon: <Icon name="plus" size={13} />, onClick: () => setCreatingIn(db) },
        { key: "console", label: t("Abrir consola"), icon: <Icon name="terminal" size={13} />, onClick: () => props.onOpenConsole(id, db) },
        { key: "reload", label: t("Recargar claves"), icon: <Icon name="refresh" size={13} />, onClick: () => void loadKeys(db, true) },
        { key: "export", label: listings[db]?.pattern.trim() || listings[db]?.kind ? t("Exportar las claves del filtro…") : t("Exportar las claves…"), icon: <Icon name="download" size={13} />, onClick: () => setExporting({ db, pattern: listings[db]?.pattern ?? "", kind: listings[db]?.kind || null }) },
        { key: "import", label: t("Importar claves…"), icon: <Icon name="upload" size={13} />, onClick: () => setImportingTo(db) },
        ...(listings[db]?.pattern.trim() && !profile.production
          ? [{ key: "bulk", label: t("Borrar las claves que coinciden con el filtro…"), icon: <Icon name="trash" size={13} />, danger: true, onClick: () => setBulk({ db, pattern: listings[db].pattern, kind: listings[db].kind || null }) }]
          : []),
      ],
    });
  };

  // Si la sesión se cierra desde fuera (editar o desconectar), el árbol se vacía.
  useEffect(() => {
    if (!connected) {
      setOpen(false);
      setDatabases(null);
      setError(null);
      setOpenDbs(new Set());
      setListings({});
      setOpenFolders({});
    }
  }, [connected]);

  // Una clave se renombró, duplicó o eliminó desde su pestaña: se vuelven a leer las bases y las listas abiertas.
  const lastRefresh = useRef<number | undefined>(props.refreshN);
  useEffect(() => {
    if (props.refreshN === lastRefresh.current) return;
    lastRefresh.current = props.refreshN;
    if (!connected) return;
    void loadDatabases();
    for (const db of openDbs) void loadKeys(db, true, listings[db]?.pattern ?? "", listings[db]?.kind ?? "");
    // Solo debe reaccionar a un cambio de refreshN.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.refreshN]);

  // La pantalla de inicio pide abrir la conexión: solo reacciona a una petición nueva.
  const lastRequest = useRef<number | undefined>(props.openRequestN);
  useEffect(() => {
    if (props.openRequestN !== undefined && props.openRequestN !== lastRequest.current) {
      lastRequest.current = props.openRequestN;
      void clickServer();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.openRequestN]);

  // Una sola construcción del árbol por cambio en las claves cargadas, no una por pintado.
  const trees = useMemo(() => {
    const built: Record<number, ReturnType<typeof buildKeyTree>> = {};
    for (const [db, listing] of Object.entries(listings)) built[Number(db)] = buildKeyTree(listing.keys);
    return built;
  }, [listings]);

  return (
    <div>
      <Row
        depth={0}
        label={busy ? t("{name} — conectando…", { name: profile.name }) : profile.name}
        icon="server"
        iconClass={connected ? "ic-on" : "ic-off"}
        tag={profile.production ? { text: "PROD", tone: "danger" } : undefined}
        expandable={connected}
        expanded={open}
        title={`${profile.host}:${profile.port}`}
        onClick={() => void clickServer()}
        onContextMenu={serverMenu}
        actions={
          <>
            {connected && (
              <>
                <ActionButton title={t("Ver claves")} icon="open" onClick={() => props.onOpenKeys(id, defaultDb, "")} />
                <ActionButton title={t("Abrir consola")} icon="terminal" onClick={() => props.onOpenConsole(id)} />
                <ActionButton title={t("Desconectar")} icon="power" onClick={() => props.onDisconnect(id)} />
              </>
            )}
            {props.onAiAccess && <ActionButton title={t("Acceso para IA")} icon="lock" onClick={() => props.onAiAccess?.(profile)} />}
            {connected ? (
              <ActionButton title={t("Más acciones")} icon="more" onClick={serverMenu} />
            ) : (
              <>
                <ActionButton title={t("Editar")} icon="edit" onClick={() => props.onEdit(profile)} />
                <ActionButton title={t("Eliminar")} icon="trash" danger onClick={() => props.onDelete(profile)} />
              </>
            )}
          </>
        }
      />
      {open && error && <div className="tree-error">{error}</div>}
      {open && !databases && !error && <Row depth={1} label={t("Cargando…")} muted />}
      {open &&
        visible?.map((db) => {
          const dbOpen = openDbs.has(db.index);
          const listing = listings[db.index];
          return (
            <div key={db.index}>
              <Row
                depth={1}
                label={`db${db.index}`}
                icon="database"
                iconClass="ic-db"
                tag={{ text: String(db.keys), tone: "info" }}
                expandable
                expanded={dbOpen}
                title={t("{n} claves", { n: db.keys })}
                onClick={() => void clickDatabase(db.index)}
                onContextMenu={(e) => databaseMenu(e, db.index)}
                actions={
                  <>
                    <ActionButton title={t("Ver claves")} icon="open" onClick={() => props.onOpenKeys(id, db.index, listing?.pattern ?? "")} />
                    <ActionButton title={t("Nueva clave…")} icon="plus" onClick={() => setCreatingIn(db.index)} />
                    <ActionButton title={t("Abrir consola")} icon="terminal" onClick={() => props.onOpenConsole(id, db.index)} />
                    <ActionButton title={t("Recargar claves")} icon="refresh" onClick={() => void loadKeys(db.index, true)} />
                  </>
                }
              />
              {dbOpen && (
                <form
                  className="kv-filter"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const data = new FormData(e.currentTarget);
                    void loadKeys(db.index, true, String(data.get("pattern") ?? ""), String(data.get("kind") ?? "") as KvKind | "");
                  }}
                >
                  <input
                    name="pattern"
                    defaultValue={listing?.pattern ?? ""}
                    aria-label={t("Patrón de claves")}
                    placeholder={t("Patrón (user:*)")}
                    spellCheck={false}
                  />
                  <select name="kind" defaultValue={listing?.kind ?? ""} aria-label={t("Tipo de clave")} onChange={(e) => e.currentTarget.form?.requestSubmit()}>
                    <option value="">{t("Todos los tipos")}</option>
                    {KV_KINDS.map((k) => (
                      <option key={k} value={k}>
                        {k}
                      </option>
                    ))}
                  </select>
                </form>
              )}
              {dbOpen && !listing && <Row depth={2} label={t("Cargando…")} muted />}
              {dbOpen && listing?.error && <div className="tree-error">{listing.error}</div>}
              {dbOpen && listing && !listing.loading && !listing.error && listing.keys.length === 0 && (
                <Row depth={2} label={listing.pattern || listing.kind ? t("Ninguna clave coincide") : t("Sin claves")} muted />
              )}
              {dbOpen &&
                listing &&
                flattenKeyTree(trees[db.index], openFolders[db.index] ?? new Set(), 2).map((entry) =>
                  entry.type === "folder" ? (
                    <Row
                      key={"f:" + entry.path}
                      depth={entry.depth}
                      label={entry.name}
                      icon="folder"
                      tag={{ text: String(entry.count), tone: "info" }}
                      expandable
                      expanded={openFolders[db.index]?.has(entry.path)}
                      title={t("{n} claves cargadas en esta carpeta", { n: entry.count })}
                      onClick={() => toggleFolder(db.index, entry.path)}
                      onContextMenu={(e) => folderMenu(e, db.index, entry.path)}
                      actions={<ActionButton title={t("Ver claves")} icon="open" onClick={() => props.onOpenKeys(id, db.index, folderPattern(entry.path))} />}
                    />
                  ) : (
                    <Row
                      key={"k:" + entry.item.key}
                      depth={entry.depth}
                      label={entry.name}
                      icon="key"
                      iconClass={"ic-kv ic-kv-" + entry.item.kind}
                      tag={{ text: entry.item.kind, tone: "info" }}
                      title={entry.item.lossy ? t("{key} · el nombre no es texto válido: se abre por sus bytes", { key: entry.item.key }) : entry.item.key}
                      onClick={() => props.onOpenKey(id, db.index, entry.item.key, entry.item.hex)}
                      onContextMenu={(e) => keyMenu(e, db.index, entry.item)}
                    />
                  ),
                )}
              {dbOpen && listing?.loading && <Row depth={2} label={t("Cargando…")} muted />}
              {dbOpen && listing && !listing.loading && listing.cursor !== "0" && (
                <Row depth={2} label={t("Cargar más claves…")} muted onClick={() => void loadKeys(db.index, false)} />
              )}
            </div>
          );
        })}
      {open && hiddenCount > 0 && (
        <Row
          depth={1}
          label={showEmpty ? t("Ocultar bases vacías") : t("Mostrar bases vacías ({n})", { n: hiddenCount })}
          muted
          onClick={() => setShowEmpty((v) => !v)}
        />
      )}
      {exporting && <RedisExportDialog profileId={id} db={exporting.db} pattern={exporting.pattern} kind={exporting.kind} onClose={() => setExporting(null)} />}
      {importingTo !== null && (
        <RedisImportDialog
          profileId={id}
          db={importingTo}
          production={!!profile.production}
          serverLabel={`${profile.host.trim()}:${profile.port}`}
          readOnly={props.readOnly ?? true}
          onSetReadOnly={(ro, confirm) => (props.onSetReadOnly ? props.onSetReadOnly(id, ro, confirm) : Promise.resolve())}
          onClose={() => setImportingTo(null)}
          onImported={() => {
            const db = importingTo;
            void loadDatabases();
            void loadKeys(db, true, "", "");
          }}
        />
      )}
      {bulk && (
        <RedisBulkDeleteDialog
          profileId={id}
          db={bulk.db}
          pattern={bulk.pattern}
          kind={bulk.kind}
          production={!!profile.production}
          serverLabel={`${profile.host.trim()}:${profile.port}`}
          readOnly={props.readOnly ?? true}
          onSetReadOnly={(ro, confirm) => (props.onSetReadOnly ? props.onSetReadOnly(id, ro, confirm) : Promise.resolve())}
          onClose={() => setBulk(null)}
          onDeleted={() => {
            const db = bulk.db;
            void loadDatabases();
            void loadKeys(db, true, listings[db]?.pattern ?? "", listings[db]?.kind ?? "");
          }}
        />
      )}
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={() => setMenu(null)} />}
      {creatingIn !== null && (
        <RedisNewKeyDialog
          profileId={id}
          db={creatingIn}
          onClose={() => setCreatingIn(null)}
          onCreated={(key) => {
            const db = creatingIn;
            setOpenDbs((prev) => new Set(prev).add(db));
            void loadKeys(db, true, "", "");
            void loadDatabases();
            props.onOpenKey(id, db, key);
          }}
        />
      )}
    </div>
  );
}
