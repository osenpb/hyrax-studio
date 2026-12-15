import { useCallback, useEffect, useState } from "react";
import { api, databaseOfSession, errorText, type AiAuditEntry, type AiGrant, type AiLevel, type AiWriteAccess, type ConnectionProfile } from "../api";
import { formatDuration } from "../kv";
import { t } from "../i18n";
import Icon from "./Icon";
import KvTable from "./KvTable";
import RoleScript from "./RoleScript";

interface Props {
  profile: ConnectionProfile;
  /** Una sesión abierta de esta conexión, si la hay: de ella salen los schemas para el usuario limitado. */
  session?: string;
  /** Las bases de esta conexión que el usuario tiene abiertas: son las que puede compartir con la IA. */
  openDatabases?: string[];
  onClose: () => void;
}

const DURATIONS: { minutes: number; label: string }[] = [
  { minutes: 30, label: "30 minutos" },
  { minutes: 60, label: "1 hora" },
  { minutes: 240, label: "4 horas" },
];

const OUTCOME: Record<AiAuditEntry["outcome"], string> = { ok: "Correcta", denied: "Rechazada", error: "Error" };

/** Da, ve y revoca el acceso de una IA a una conexión. Todo lo decide Hyrax; la IA nunca recibe credenciales. */
export default function AiAccessDialog({ profile, session, openDatabases = [], onClose }: Props) {
  const [grant, setGrant] = useState<AiGrant | null>(null);
  const [audit, setAudit] = useState<AiAuditEntry[]>([]);
  const [level, setLevel] = useState<AiLevel>("data");
  const [minutes, setMinutes] = useState(60);
  const [alias, setAlias] = useState(profile.name);
  // PostgreSQL: la IA ve una sola base, la que se elige aquí (por defecto la que tienes abierta, no la del perfil).
  const databases = [...new Set([...openDatabases, profile.database].map((d) => d.trim()).filter(Boolean))];
  const [database, setDatabase] = useState(() => (session ? databaseOfSession(session) : "") || openDatabases[0] || profile.database);
  const shared = profile.engine === "postgres" && database.trim() !== "" ? database.trim() : null;
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  // Apagado cada vez que se abre el diálogo y después de dar un acceso.
  const [sensitive, setSensitive] = useState(false);
  // En producción, si la cuenta puede escribir hay que confirmarlo antes de dar acceso a los datos. El backend
  // recuerda la confirmación y solo la vuelve a pedir si cambia la cuenta o adónde se conecta.
  const [risky, setRisky] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const all = await api.mcpStatus();
      setGrant(all.find((g) => g.id === profile.id) ?? null);
      const mine = all.find((g) => g.id === profile.id)?.alias ?? profile.name;
      setAudit((await api.mcpAudit(200)).filter((e) => e.connection === mine).slice(0, 20));
    } catch (e) {
      setError(errorText(e));
    }
  }, [profile.id, profile.name]);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => void refresh(), 5000);
    return () => window.clearInterval(timer);
  }, [refresh]);

  // Con el acceso ya dado se mira, una vez, si la cuenta de la base podría escribir: la IA no puede, pero con un
  // usuario de solo lectura tampoco podría un fallo de Hyrax.
  const [writes, setWrites] = useState<AiWriteAccess | "unknown" | null>(null);
  const granted = !!grant && profile.engine === "postgres";
  useEffect(() => {
    if (!granted) {
      setWrites(null);
      return;
    }
    let cancelled = false;
    api.mcpWriteAccess(profile.id).then(
      (found) => !cancelled && setWrites(found),
      () => !cancelled && setWrites("unknown"),
    );
    return () => {
      cancelled = true;
    };
  }, [granted, profile.id]);
  const excess = writes && writes !== "unknown" && (writes.superuser || writes.writableTables > 0 || writes.creatableSchemas > 0) ? writes : null;

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
      await refresh();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const asks = profile.production && level === "data";
  const give = () =>
    run(async () => {
      if (asks && !accepted && (await api.mcpNeedsConsent(profile.id, level, shared))) {
        setRisky(true);
        return;
      }
      const show = sensitive && level === "data" && !profile.production;
      await api.mcpGrant(profile.id, level, minutes, alias.trim() || null, profile.production ? typed : null, asks && accepted, show, shared);
      setSensitive(false);
      setRisky(false);
      setAccepted(false);
    });
  const revoke = () => run(async () => void (await api.mcpRevoke(profile.id)));
  const canGive = !busy && alias.trim() !== "" && (!profile.production || typed === profile.name) && !(asks && risky && !accepted);

  return (
    <div className="modal-backdrop" onMouseDown={() => !busy && onClose()}>
      <form
        className="modal drop-dialog ai-dialog"
        role="dialog"
        aria-label={t("Acceso para IA")}
        onMouseDown={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          if (!grant && canGive) void give();
        }}
      >
        <h2>
          {t("Acceso para IA")} <code>{profile.name}</code>
        </h2>
        <p className="muted">
          {t("La IA podrá consultar esta conexión solo en lectura, sin ver credenciales ni su configuración. El acceso se cierra solo al caducar o al cerrar Hyrax.")}
        </p>

        {!grant && (
          <>
            <div className={"alert " + (profile.production ? "alert-error" : "alert-warn")}>
              <Icon name="alert" size={15} />
              <span>
                {profile.production
                  ? t("Es una conexión de producción. Lo que la IA consulte pasa por el proveedor del modelo: usa un usuario de la base con permisos de solo lectura.")
                  : t("Lo que la IA consulte pasa por el proveedor del modelo.")}
              </span>
            </div>
            {profile.engine === "postgres" && (
              <label>
                <span>{t("Base de datos")}</span>
                <select aria-label={t("Base de datos para la IA")} value={database} onChange={(e) => setDatabase(e.target.value)}>
                  {databases.map((d) => (
                    <option key={d} value={d}>
                      {d}
                    </option>
                  ))}
                </select>
                <small className="muted">{t("La IA solo verá esta base, no el resto del servidor.")}</small>
              </label>
            )}
            <label>
              <span>{t("Nivel")}</span>
              <select aria-label={t("Nivel de acceso")} value={level} onChange={(e) => setLevel(e.target.value as AiLevel)}>
                <option value="structure">{t("Solo estructura (tablas y columnas)")}</option>
                <option value="data">{t("Estructura y lectura de datos")}</option>
              </select>
            </label>
            <label>
              <span>{t("Duración")}</span>
              <select aria-label={t("Duración del acceso")} value={minutes} onChange={(e) => setMinutes(Number(e.target.value))}>
                {DURATIONS.map((d) => (
                  <option key={d.minutes} value={d.minutes}>
                    {t(d.label)}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span>{t("Alias que verá la IA")}</span>
              <input aria-label={t("Alias para la IA")} value={alias} autoComplete="off" spellCheck={false} onChange={(e) => setAlias(e.target.value)} />
            </label>
            {level === "data" && (
              <>
                <label className="check">
                  <input type="checkbox" checked={sensitive && !profile.production} disabled={profile.production} onChange={(e) => setSensitive(e.target.checked)} />
                  <span>{t("Mostrar datos sensibles (contraseñas, tokens, DNI…)")}</span>
                </label>
                {profile.production && <div className="muted">{t("En producción no se pueden mostrar: salen siempre como «oculto».")}</div>}
                {sensitive && !profile.production && (
                  <div className="alert alert-error" role="alert">
                    <Icon name="alert" size={15} />
                    <span>{t("La IA verá esos datos sin ocultar y llegarán al proveedor del modelo. No se pueden recuperar.")}</span>
                  </div>
                )}
              </>
            )}
            {profile.production && (
              <label>
                <span>
                  {t("Escribe")} <strong>{profile.name}</strong> {t("para confirmar")}
                </span>
                <input
                  aria-label={t("Escribe el nombre de la conexión para confirmar")}
                  value={typed}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(e) => setTyped(e.target.value)}
                />
              </label>
            )}
            {asks && risky && (
              <>
                <div className="alert alert-error" role="alert">
                  <Icon name="alert" size={15} />
                  <span>{t("Esta cuenta puede escribir en producción. Ninguna herramienta de la IA escribe, pero la base no frenaría un fallo de Hyrax.")}</span>
                </div>
                <label className="check">
                  <input type="checkbox" checked={accepted} onChange={(e) => setAccepted(e.target.checked)} />
                  <span>{t("Entiendo el riesgo y quiero dar acceso con esta cuenta (no se vuelve a preguntar)")}</span>
                </label>
              </>
            )}
          </>
        )}

        {grant && (
          <div className="alert alert-warn">
            <Icon name="unlock" size={15} />
            <span>
              {t("Acceso activo")}: <strong>{grant.alias}</strong>
              {grant.database && <> · {t("Base")}: <strong>{grant.database}</strong></>} · {grant.level === "data" ? t("Estructura y lectura de datos") : t("Solo estructura (tablas y columnas)")} ·{" "}
              {t("Le quedan {time}", { time: formatDuration(grant.secondsLeft * 1000) })}
              {grant.sensitive && <strong> · {t("Datos sensibles visibles")}</strong>}
            </span>
          </div>
        )}

        {grant && excess && (
          <div className={"alert " + (profile.production ? "alert-error" : "alert-warn")} role="alert">
            <Icon name="alert" size={15} />
            <span>
              {excess.superuser
                ? t("El usuario de esta conexión es superusuario. La IA solo puede leer, pero conviene darle una cuenta de solo lectura.")
                : t("El usuario de esta conexión puede escribir (tablas con escritura: {tables}; schemas donde puede crear: {schemas}). La IA solo puede leer, pero conviene una cuenta de solo lectura.", {
                    tables: excess.writableTables,
                    schemas: excess.creatableSchemas,
                  })}
            </span>
          </div>
        )}
        {grant && writes && writes !== "unknown" && writes.downgraded && (
          <div className="muted">{t("La cuenta es superusuario: la IA consulta con el rol pg_read_all_data, que no puede escribir.")}</div>
        )}
        {grant && writes === "unknown" && <div className="muted">{t("No se pudieron comprobar los permisos del usuario de la base.")}</div>}

        {error && (
          <div className="alert alert-error" role="alert">
            <Icon name="alert" size={15} />
            <span>{error}</span>
          </div>
        )}

        {profile.engine === "postgres" && <RoleScript session={session} />}

        {audit.length > 0 ? (
          <div>
            <div className="muted drop-label">{t("Últimas peticiones")}</div>
            <KvTable
              head={[t("Hora"), t("Conexión"), t("Herramienta"), t("Consulta"), t("Resultado"), t("Filas")]}
              rows={audit.map((a, i) => ({
                key: String(i),
                cells: [new Date(a.tsMs).toLocaleTimeString(), a.connection, a.tool, a.query ?? "—", t(OUTCOME[a.outcome]), a.rows === null ? "—" : String(a.rows)],
              }))}
            />
          </div>
        ) : (
          <div className="muted">{t("Sin peticiones todavía.")}</div>
        )}

        <div className="modal-actions">
          <span className="spacer" />
          <button type="button" onClick={onClose}>
            {t("Cerrar")}
          </button>
          {grant ? (
            <button type="button" className="danger" disabled={busy} onClick={() => void revoke()}>
              {t("Revocar acceso")}
            </button>
          ) : (
            <button type="submit" className="primary" disabled={!canGive}>
              {t("Dar acceso")}
            </button>
          )}
        </div>
      </form>
    </div>
  );
}
