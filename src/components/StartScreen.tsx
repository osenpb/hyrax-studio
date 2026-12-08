import { useState } from "react";
import type { ConnectionProfile, Engine } from "../api";
import { categoryLabel, ENGINES, engineSpec, UPCOMING_ENGINES } from "../engines";
import EngineLogo from "./EngineLogo";
import { t } from "../i18n";
import { recentIds, sortByRecent } from "../recent";
import Icon from "./Icon";

interface Props {
  profiles: ConnectionProfile[];
  onNew: (engine: Engine) => void;
  onImport: () => void;
  onNewModel: () => void;
  onOpen: (profile: ConnectionProfile) => void;
  logo: string;
}

/** Pantalla de inicio: una lista simple y rápida, sin tarjetas pesadas ni imágenes por conexión. */
export default function StartScreen({ profiles, onNew, onImport, onNewModel, onOpen, logo }: Props) {
  const ordered = sortByRecent(profiles, recentIds());
  /** Escondidas al llegar: la portada no enseña servidores ni usuarios sin pedirlo. */
  const [shown, setShown] = useState(false);
  return (
    <div className="start">
      <div className="start-head">
        <img className="start-logo" src={logo} alt="" />
        <div>
          <h1>Hyrax Studio</h1>
          <p>{t("Cliente de bases de datos de escritorio")}</p>
        </div>
      </div>

      <h2 className="start-title">{t("Bases de datos")}</h2>
      <ul className="engine-grid" aria-label={t("Bases de datos")}>
        {ENGINES.map((e) => (
          <li key={e.id}>
            <button
              className="engine-card"
              onClick={() => onNew(e.id)}
              aria-label={t("Nueva conexión {engine}", { engine: e.label })}
              title={t("Nueva conexión {engine}", { engine: e.label })}
            >
              <EngineLogo id={e.id} />
              <span className="engine-card-text">
                <strong>{e.label}</strong>
                <small>{t(categoryLabel(e.category))}</small>
              </span>
              <Icon name="plus" size={14} />
            </button>
          </li>
        ))}
        {UPCOMING_ENGINES.map((e) => (
          <li key={e.id}>
            <div className="engine-card soon" aria-disabled="true" title={t("{engine} llegará en una próxima versión", { engine: e.label })}>
              <EngineLogo id={e.id} muted />
              <span className="engine-card-text">
                <strong>{e.label}</strong>
                <small>{t("Próximamente")}</small>
              </span>
            </div>
          </li>
        ))}
      </ul>
      <div className="start-new">
        <button onClick={onImport} title={t("Lee un data-sources.json de DBeaver o un servers.json de pgAdmin. No importa contraseñas.")}>
          <Icon name="download" size={13} /> {t("Importar de DBeaver o pgAdmin…")}
        </button>
      </div>

      <h2 className="start-title">{t("Modelos")}</h2>
      <p className="start-empty">{t("Diseña tablas en SQL y míralas como diagrama, sin base de datos.")}</p>
      <div className="start-new">
        <button onClick={onNewModel}>
          <Icon name="foreign" size={13} /> {t("Nuevo modelo")}
        </button>
      </div>

      <h2 className="start-title">
        {ordered.length === 0 ? (
          t("Conexiones")
        ) : (
          <button type="button" className="start-toggle" aria-expanded={shown} onClick={() => setShown((s) => !s)}>
            <Icon name="chevron" size={13} />
            <span>{t("Conexiones")}</span>
            <span className="start-count">{ordered.length}</span>
          </button>
        )}
      </h2>
      {ordered.length === 0 ? (
        <p className="start-empty">
          {t("Todavía no hay conexiones. Crea una con los botones de arriba; también puedes pegar una cadena de conexión en el formulario y se detecta el motor.")}{" "}
          <code>postgresql://…</code> <code>mongodb://…</code>
        </p>
      ) : !shown ? null : (
        <ul className="start-list">
          {ordered.map((p) => (
            <li key={p.id}>
              <button
                className="start-item"
                onClick={() => onOpen(p)}
                aria-label={t("Conectar con {name}", { name: p.name })}
                title={t("Conectar con {name}", { name: p.name })}
              >
                <span className={"engine-badge engine-" + (p.engine ?? "postgres")}>
                  {engineSpec(p.engine).label}
                </span>
                <span className="start-name">{p.name}</span>
                <span className="start-detail">
                  {p.user ? `${p.user}@` : ""}
                  {p.host}
                </span>
                {p.production && <span className="tag tag-danger">PROD</span>}
              </button>
            </li>
          ))}
        </ul>
      )}
      <p className="start-hint">
        <Icon name="lock" size={12} /> {t("Las conexiones nuevas abren en modo solo lectura.")} <kbd>Ctrl</kbd>+
        <kbd>{t("Mayús")}</kbd>+<kbd>A</kbd> {t("abre los comandos")}
      </p>
    </div>
  );
}
