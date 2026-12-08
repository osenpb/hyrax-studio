import { useEffect, useMemo, useRef, useState } from "react";
import { format as formatSql } from "sql-formatter";
import { api, errorText } from "../api";
import { parseModel } from "../sqlModel";
import { tableKey } from "../erLayout";
import DiagramTab from "./DiagramTab";
import SqlEditor, { type SqlEditorHandle } from "./SqlEditor";
import Icon from "./Icon";
import { t } from "../i18n";

interface Props {
  id: string;
  initialSql?: string;
  onTitle: (title: string) => void;
  onTextChange: (text: string) => void;
}

/** Cuánto se espera al dejar de escribir antes de volver a dibujar. */
const REDRAW_MS = 250;
const MIN_WIDTH = 260;

/** Un modelo: el script SQL a la izquierda y, a la derecha, sus tablas como diagrama. Nada se ejecuta. */
export default function ModelTab({ id, initialSql = "", onTitle, onTextChange }: Props) {
  const editor = useRef<SqlEditorHandle>(null);
  const [text, setText] = useState(initialSql);
  const [drawn, setDrawn] = useState(initialSql);
  const [file, setFile] = useState<{ path: string; name: string } | null>(null);
  const [savedText, setSavedText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [width, setWidth] = useState(420);

  useEffect(() => {
    const timer = setTimeout(() => setDrawn(text), REDRAW_MS);
    return () => clearTimeout(timer);
  }, [text]);

  const model = useMemo(() => parseModel(drawn), [drawn]);
  const unsaved = text !== savedText && text.trim() !== "";

  const change = (next: string) => {
    setText(next);
    onTextChange(next);
  };

  const openFile = async () => {
    setError(null);
    try {
      const opened = await api.openTextFile("sql");
      if (!opened) return;
      editor.current?.setText(opened.content);
      setSavedText(opened.content);
      setFile({ path: opened.path, name: opened.name });
      onTitle(opened.name);
    } catch (e) {
      setError(errorText(e));
    }
  };

  const saveFile = async (asNew: boolean) => {
    setError(null);
    const content = editor.current?.getAll() ?? "";
    try {
      const saved = await api.saveTextFile(content, file?.name ?? t("modelo.sql"), asNew ? null : (file?.path ?? null));
      if (!saved) return;
      setSavedText(content);
      setFile({ path: saved.path, name: saved.name });
      onTitle(saved.name);
    } catch (e) {
      setError(errorText(e));
    }
  };

  const format = () => {
    try {
      editor.current?.transform((sql) => formatSql(sql, { language: "postgresql", keywordCase: "upper", tabWidth: 2 }));
      setError(null);
    } catch (e) {
      setError(t("No se pudo formatear: {error}", { error: errorText(e) }));
    }
  };

  const startResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const start = e.clientX;
    const from = width;
    const move = (ev: MouseEvent) => setWidth(Math.max(MIN_WIDTH, Math.min(window.innerWidth * 0.6, from + ev.clientX - start)));
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };

  return (
    <div className="model-tab">
      <div className="tab-body model-editor" style={{ width }}>
        <div className="toolbar wrap">
          <button onClick={() => void openFile()}>
            <Icon name="open" size={13} /> {t("Abrir…")}
          </button>
          <button onClick={() => void saveFile(false)} title="Ctrl+S">
            <Icon name="download" size={13} /> {t("Guardar")}
          </button>
          <button onClick={() => void saveFile(true)}>{t("Guardar como…")}</button>
          {file && (
            <span className="chip chip-plain" title={file.path}>
              {file.name}
              {unsaved ? " •" : ""}
            </span>
          )}
        </div>
        {error && (
          <div className="alert alert-error">
            <Icon name="alert" size={15} />
            <span>{error}</span>
          </div>
        )}
        <SqlEditor
          ref={editor}
          fill
          initialValue={initialSql}
          onChange={change}
          onRun={() => undefined}
          onFormat={format}
          onSave={() => void saveFile(false)}
        />
        {model.warnings.length > 0 && (
          <ul className="model-warnings">
            {model.warnings.map((w, i) => (
              <li key={i}>
                <strong>{t("Línea {n}", { n: w.line })}</strong> {t(w.message, w.params)}
              </li>
            ))}
          </ul>
        )}
      </div>
      <div className="model-split" onMouseDown={startResize} title={t("Arrastra para cambiar el ancho del editor")} />
      <div className="model-diagram">
        <DiagramTab
          connId={`model:${id}`}
          schema="public"
          production={false}
          model={model.graph}
          onOpenTable={(schema, table) => {
            const at = model.positions.get(tableKey(schema, table));
            if (at !== undefined) editor.current?.reveal(at);
          }}
        />
      </div>
    </div>
  );
}
