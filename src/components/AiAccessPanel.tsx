import { useCallback, useEffect, useState } from "react";
import { api, errorText, type AiAuditEntry, type AiGrant, type ConnectionProfile } from "../api";
import { copyText } from "../clipboard";
import { formatDuration } from "../kv";
import { t } from "../i18n";
import Icon from "./Icon";
import KvTable from "./KvTable";

/** Motores con herramientas de IA. Los demás todavía no. */
export function aiSupported(engine: ConnectionProfile["engine"]): boolean {
  return engine === "postgres" || engine === "mongodb" || engine === "redis";
}

const ENGINE: Record<string, string> = { postgres: "PostgreSQL", mongodb: "MongoDB", sqlite: "SQLite", redis: "Redis" };
const OUTCOME: Record<AiAuditEntry["outcome"], string> = { ok: "Correcta", denied: "Rechazada", error: "Error" };

interface Props {
  profiles: ConnectionProfile[];
  onConfigure: (profile: ConnectionProfile) => void;
  onClose: () => void;
}

/** Visión general del acceso para IA: cómo conectar el cliente, qué conexiones tienen acceso y qué se ha pedido. */
export default function AiAccessPanel({ profiles, onConfigure, onClose }: Props) {
  const [info, setInfo] = useState<{ path: string; exists: boolean } | null>(null);
  const [grants, setGrants] = useState<AiGrant[]>([]);
  const [audit, setAudit] = useState<AiAuditEntry[]>([]);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setGrants(await api.mcpStatus());
      setAudit(await api.mcpAudit(15));
    } catch (e) {
      setError(errorText(e));
    }
  }, []);

  useEffect(() => {
    api.mcpInfo().then(setInfo, (e) => setError(errorText(e)));
    void refresh();
    const timer = window.setInterval(() => void refresh(), 5000);
    return () => window.clearInterval(timer);
  }, [refresh]);

  const command = info ? `claude mcp add hyrax --scope user -- "${info.path}"` : "";
  const copy = async () => {
    setCopied(await copyText(command));
    window.setTimeout(() => setCopied(false), 2000);
  };
  const revoke = async (id: string) => {
    try {
      await api.mcpRevoke(id);
      await refresh();
    } catch (e) {
      setError(errorText(e));
    }
  };

  return (
    <div className="modal-backdrop" onMouseDown={onClose}>
      <div className="modal drop-dialog ai-dialog" role="dialog" aria-label={t("Acceso para IA")} onMouseDown={(e) => e.stopPropagation()}>
        <h2>{t("Acceso para IA")}</h2>
        <p className="muted">
          {t("Deja que una IA consulte tus bases en solo lectura sin darle nunca las credenciales. Tú eliges qué conexiones ve y por cuánto tiempo; todo se cierra al cerrar Hyrax.")}
        </p>

        <div>
          <div className="drop-label muted">{t("1. Conecta tu cliente de IA (una sola vez)")}</div>
          {info?.exists ? (
            <>
              <pre className="sql-preview" aria-label={t("Comando para registrar el servidor MCP")}>{command}</pre>
              <button type="button" onClick={() => void copy()}>
                <Icon name="copy" size={13} /> {copied ? t("Copiado") : t("Copiar comando")}
              </button>
              <div className="muted">{t("Es para Claude Code. Cualquier otro cliente MCP puede usar ese ejecutable como servidor por stdio.")}</div>
            </>
          ) : (
            <div className="alert alert-warn">
              <Icon name="alert" size={15} />
              <span>{t("No encuentro hyrax-mcp junto a la aplicación. Debe estar en la misma carpeta que Hyrax.")} {info?.path ? <code>{info.path}</code> : null}</span>
            </div>
          )}
        </div>

        <div>
          <div className="drop-label muted">{t("2. Elige qué conexiones puede ver")}</div>
          <KvTable
            head={[t("Conexión"), t("Motor"), t("Acceso"), t("Tiempo")]}
            rows={profiles.map((p) => {
              const grant = grants.find((g) => g.id === p.id);
              const supported = aiSupported(p.engine);
              return {
                key: p.id,
                cells: [
                  p.name + (p.production ? " · PROD" : ""),
                  ENGINE[p.engine] ?? p.engine,
                  !supported ? t("No disponible aún") : grant ? (grant.sensitive ? t("Datos sensibles visibles") : grant.level === "data" ? t("Estructura y datos") : t("Solo estructura")) : t("Apagado"),
                  grant ? formatDuration(grant.secondsLeft * 1000) : "—",
                ],
                actions: supported ? (
                  <>
                    <button type="button" className="small" onClick={() => onConfigure(p)} aria-label={t("Configurar el acceso de {name}", { name: p.name })}>
                      {grant ? t("Cambiar…") : t("Dar acceso…")}
                    </button>
                    {grant && (
                      <button type="button" className="small danger" onClick={() => void revoke(p.id)} aria-label={t("Revocar el acceso de {name}", { name: p.name })}>
                        {t("Revocar")}
                      </button>
                    )}
                  </>
                ) : null,
              };
            })}
          />
        </div>

        {error && (
          <div className="alert alert-error" role="alert">
            <Icon name="alert" size={15} />
            <span>{error}</span>
          </div>
        )}

        <div>
          <div className="drop-label muted">{t("Últimas peticiones")}</div>
          {audit.length > 0 ? (
            <KvTable
              head={[t("Hora"), t("Conexión"), t("Herramienta"), t("Consulta"), t("Resultado"), t("Filas")]}
              rows={audit.map((a, i) => ({
                key: String(i),
                cells: [new Date(a.tsMs).toLocaleTimeString(), a.connection, a.tool, a.query ?? "—", t(OUTCOME[a.outcome]), a.rows === null ? "—" : String(a.rows)],
              }))}
            />
          ) : (
            <div className="muted">{t("Sin peticiones todavía.")}</div>
          )}
        </div>

        <div className="modal-actions">
          <span className="spacer" />
          <button type="button" onClick={onClose}>
            {t("Cerrar")}
          </button>
        </div>
      </div>
    </div>
  );
}
