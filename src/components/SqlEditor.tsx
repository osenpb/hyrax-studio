import { forwardRef, useEffect, useImperativeHandle, useRef } from "react";
import { Compartment, EditorState, Prec, StateEffect, StateField, type Extension } from "@codemirror/state";
import {
  Decoration,
  EditorView,
  ViewPlugin,
  drawSelection,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  type DecorationSet,
  type ViewUpdate,
} from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { keywordCompletionSource, PostgreSQL, schemaCompletionSource, type SQLNamespace } from "@codemirror/lang-sql";
import {
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  completionKeymap,
  type Completion,
  type CompletionSource,
} from "@codemirror/autocomplete";
import { highlightSelectionMatches, search, searchKeymap } from "@codemirror/search";
import { HighlightStyle, LanguageSupport, bracketMatching, indentOnInput, syntaxHighlighting } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";
import type { ForeignKey, ObjectRef } from "../api";
import { joinSuggestions } from "../joins";
import { snippets } from "../snippets";
import { getLang, useLang } from "../i18n";
import { splitStatements, statementAt } from "../statements";
import { clauseAt, keywordsFor } from "../sqlContext";

export interface EditorExtras {
  functions: ObjectRef[];
  fks: ForeignKey[];
}

export interface SqlEditorHandle {
  /** La selección o, si no hay, todo el script. */
  getRunnable: () => string;
  /** La selección o, si no hay, la sentencia donde está el cursor. */
  getStatement: () => string;
  getAll: () => string;
  setText: (text: string) => void;
  transform: (fn: (text: string) => string) => void;
  setSchema: (schema: Record<string, string[]>) => void;
  setExtras: (extras: EditorExtras) => void;
  focus: () => void;
  /** Pone el cursor en esa posición del texto y la trae a la vista. */
  reveal: (position: number) => void;
  /** La sentencia donde está el cursor, con su posición en el texto; `null` si hay una selección o está vacío. */
  cursorStatement: () => { from: number; text: string; before: string } | null;
  /** Subraya un trozo del texto con su explicación; `null` lo quita. Cualquier cambio del texto también lo quita. */
  setProblem: (problem: { from: number; to: number; message: string } | null) => void;
}

interface Props {
  initialValue: string;
  onRun: (all: boolean) => void;
  onFormat: () => void;
  onSave?: () => void;
  /** Ctrl+clic o F4 sobre un nombre: recibe el texto entero y la posición. */
  onGoto?: (text: string, position: number) => void;
  /** Se llama con el texto entero cada vez que cambia. */
  onChange?: (text: string) => void;
  readOnly?: boolean;
  fill?: boolean;
}

const highlight = HighlightStyle.define([
  { tag: [t.keyword, t.operatorKeyword, t.modifier], color: "var(--tok-keyword)", fontWeight: "600" },
  { tag: [t.string, t.special(t.string)], color: "var(--tok-string)" },
  { tag: [t.number, t.bool, t.null], color: "var(--tok-number)" },
  { tag: [t.lineComment, t.blockComment], color: "var(--tok-comment)", fontStyle: "italic" },
  { tag: [t.typeName, t.standard(t.name)], color: "var(--tok-type)" },
  { tag: [t.operator, t.punctuation, t.separator], color: "var(--tok-operator)" },
  { tag: [t.propertyName, t.name], color: "var(--text)" },
]);

const theme = EditorView.theme({
  "&": { height: "100%", backgroundColor: "var(--bg)", color: "var(--text)", fontSize: "13px" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { fontFamily: "var(--mono)", fontWeight: "var(--mono-weight)", lineHeight: "1.6" },
  ".cm-content": { caretColor: "var(--accent)", padding: "10px 0" },
  ".cm-cursor": { borderLeftColor: "var(--accent)" },
  ".cm-gutters": { backgroundColor: "var(--surface)", color: "var(--muted)", border: "none", borderRight: "1px solid var(--border)" },
  ".cm-activeLine": { backgroundColor: "var(--zebra)" },
  ".cm-activeLineGutter": { backgroundColor: "var(--surface-3)", color: "var(--text-soft)" },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection": { backgroundColor: "var(--accent-soft)" },
  ".cm-matchingBracket": { backgroundColor: "var(--accent-soft)", outline: "1px solid var(--accent)" },
  ".cm-tooltip": {
    backgroundColor: "var(--surface-2)",
    border: "1px solid var(--border-strong)",
    borderRadius: "8px",
    boxShadow: "var(--shadow)",
    color: "var(--text)",
    overflow: "hidden",
  },
  ".cm-tooltip-autocomplete > ul": { fontFamily: "var(--mono)", fontSize: "12px", maxHeight: "260px" },
  ".cm-tooltip-autocomplete ul li": { padding: "2px 10px" },
  ".cm-tooltip-autocomplete ul li[aria-selected]": { backgroundColor: "var(--accent-soft)", color: "var(--text)" },
  ".cm-completionDetail": { color: "var(--muted)", marginLeft: "10px" },
  ".cm-panels": { backgroundColor: "var(--surface)", color: "var(--text)", borderColor: "var(--border)" },
  ".cm-panels-top": { borderBottom: "1px solid var(--border)" },
  ".cm-search": { display: "flex", flexWrap: "wrap", alignItems: "center", gap: "4px 6px", padding: "6px 10px" },
  ".cm-search br": { display: "none" },
  ".cm-search label": { fontSize: "12px", color: "var(--text-soft)", display: "inline-flex", alignItems: "center", gap: "3px" },
  ".cm-textfield": {
    backgroundColor: "var(--bg)",
    color: "var(--text)",
    border: "1px solid var(--border-strong)",
    borderRadius: "6px",
    padding: "3px 8px",
    fontSize: "12px",
  },
  ".cm-button": {
    backgroundImage: "none",
    backgroundColor: "var(--surface-2)",
    color: "var(--text)",
    border: "1px solid var(--border-strong)",
    borderRadius: "6px",
    padding: "3px 9px",
    fontSize: "12px",
  },
  ".cm-search [name=close]": { color: "var(--muted)", background: "none", border: "none", fontSize: "16px" },
  ".cm-searchMatch": { backgroundColor: "var(--warn-soft)", outline: "1px solid var(--warn)" },
  ".cm-searchMatch-selected": { backgroundColor: "var(--accent-soft)", outline: "1px solid var(--accent)" },
  ".cm-selectionMatch": { backgroundColor: "var(--ok-soft)" },
  ".cm-current-stmt": { boxShadow: "inset 2px 0 0 var(--accent)" },
});

const PHRASES_ES: Record<string, string> = {
  Find: "Buscar",
  Replace: "Reemplazar",
  next: "siguiente",
  previous: "anterior",
  all: "todos",
  "match case": "mayúsculas",
  regexp: "regex",
  "by word": "palabra",
  replace: "reemplazar",
  "replace all": "reemplazar todo",
  close: "cerrar",
  "Go to line": "Ir a la línea",
  go: "ir",
  "current match": "coincidencia actual",
  "on line": "en la línea",
};

const phrasesFor = () => (getLang() === "es" ? PHRASES_ES : {});

const MAX_HIGHLIGHT_CHARS = 200_000;

const currentStatement = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = this.build(view);
    }
    update(update: ViewUpdate) {
      if (update.docChanged || update.selectionSet) this.decorations = this.build(update.view);
    }
    build(view: EditorView): DecorationSet {
      const { state } = view;
      const selection = state.selection.main;
      if (!selection.empty || state.doc.length > MAX_HIGHLIGHT_CHARS) return Decoration.none;
      const text = state.doc.toString();
      if (splitStatements(text).length < 2) return Decoration.none;
      const stmt = statementAt(text, selection.head);
      if (!stmt) return Decoration.none;
      const first = state.doc.lineAt(stmt.from).number;
      const last = state.doc.lineAt(stmt.to).number;
      const line = Decoration.line({ class: "cm-current-stmt" });
      const ranges = [];
      for (let n = first; n <= last; n++) ranges.push(line.range(state.doc.line(n).from));
      return Decoration.set(ranges);
    }
  },
  { decorations: (v) => v.decorations },
);

const problemEffect = StateEffect.define<{ from: number; to: number; message: string } | null>();

const problemField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    let next = tr.docChanged ? Decoration.none : value;
    for (const effect of tr.effects) {
      if (!effect.is(problemEffect)) continue;
      const p = effect.value;
      next =
        p && p.to > p.from && p.to <= tr.state.doc.length
          ? Decoration.set([Decoration.mark({ class: "cm-problem", attributes: { title: p.message } }).range(p.from, p.to)])
          : Decoration.none;
    }
    return next;
  },
  provide: (field) => EditorView.decorations.from(field),
});

const wordBefore = (ctx: Parameters<CompletionSource>[0]) => {
  const word = ctx.matchBefore(/[A-Za-z_]\w*/);
  if (!word) return null;
  if (ctx.state.sliceDoc(Math.max(0, word.from - 1), word.from) === ".") return null;
  return word;
};

/**
 * Palabras clave del dialecto PostgreSQL con prioridad según la cláusula en la que está el cursor: tras `FROM` suben
 * `JOIN` y `WHERE`, en un `WHERE` suben `AND`, `IN`, `LIKE`… Las que no encajan bajan, y solo aparecen al escribir
 * al menos dos letras (o con Ctrl+Espacio), para que no estorben.
 */
const baseKeywords = keywordCompletionSource(PostgreSQL);
const keywordSource: CompletionSource = (ctx) => {
  const result = baseKeywords(ctx) as ReturnType<typeof baseKeywords> & { options: Completion[]; from: number };
  if (!result || !("options" in result)) return result;
  const doc = ctx.state.doc.toString();
  const start = statementAt(doc, ctx.pos)?.from ?? 0;
  const wanted = keywordsFor(clauseAt(doc.slice(start, result.from)));
  if (wanted.size === 0) return result;
  const typed = ctx.pos - result.from;
  const options = result.options
    .filter((o) => wanted.has(o.label.toLowerCase()) || typed >= 2 || ctx.explicit)
    .map((o) => ({ ...o, boost: wanted.has(o.label.toLowerCase()) ? 20 : -10 }));
  return { ...result, options };
};

/** El lenguaje SQL del editor: dialecto PostgreSQL, nombres del esquema y palabras clave según el contexto. */
function sqlSupport(schema?: SQLNamespace): LanguageSupport {
  return new LanguageSupport(PostgreSQL.language, [
    PostgreSQL.language.data.of({ autocomplete: schemaCompletionSource({ dialect: PostgreSQL, schema, defaultSchema: "public" }) }),
    PostgreSQL.language.data.of({ autocomplete: keywordSource }),
  ]);
}

const snippetSource: CompletionSource = (ctx) => {
  const word = wordBefore(ctx);
  if (!word || (word.from === word.to && !ctx.explicit)) return null;
  return { from: word.from, options: snippets(), validFor: /^\w*$/ };
};

function functionSource(functions: ObjectRef[]): CompletionSource {
  const options: Completion[] = functions.map((f) => ({
    label: f.name,
    detail: `(${f.detail ?? ""})`,
    type: "function",
    boost: -1,
    apply: (view, _completion, from, to) => {
      view.dispatch({
        changes: { from, to, insert: `${f.name}()` },
        selection: { anchor: from + f.name.length + 1 },
      });
    },
  }));
  return (ctx) => {
    const word = wordBefore(ctx);
    if (!word || (word.to - word.from < 2 && !ctx.explicit)) return null;
    return { from: word.from, options, validFor: /^\w*$/ };
  };
}

function joinSource(fks: ForeignKey[]): CompletionSource {
  return (ctx) => {
    const before = ctx.state.sliceDoc(Math.max(0, ctx.pos - 200), ctx.pos);
    const match = /\bjoin\s+(\w*)$/i.exec(before);
    if (!match || (match[1] === "" && !ctx.explicit)) return null;
    const doc = ctx.state.doc.toString();
    const statement = statementAt(doc, ctx.pos)?.text ?? doc;
    const suggestions = joinSuggestions(statement, fks);
    if (suggestions.length === 0) return null;
    return {
      from: ctx.pos - match[1].length,
      options: suggestions.map((s) => ({
        label: s.label,
        detail: s.detail,
        type: "class",
        boost: 99,
        info: s.insert,
        apply: s.insert,
      })),
      validFor: /^\w*$/,
    };
  };
}

const sources = (...list: CompletionSource[]): Extension[] =>
  list.map((autocomplete) => EditorState.languageData.of(() => [{ autocomplete }]));

const SqlEditor = forwardRef<SqlEditorHandle, Props>(function SqlEditor(
  { initialValue, onRun, onFormat, onSave, onGoto, onChange, readOnly = false, fill = false },
  ref,
) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const language = useRef(new Compartment());
  const extras = useRef(new Compartment());
  const phrases = useRef(new Compartment());
  const lang = useLang();
  const runRef = useRef(onRun);
  const formatRef = useRef(onFormat);
  const saveRef = useRef(onSave);
  runRef.current = onRun;
  formatRef.current = onFormat;
  saveRef.current = onSave;
  const gotoRef = useRef(onGoto);
  gotoRef.current = onGoto;
  const changeRef = useRef(onChange);
  changeRef.current = onChange;

  useEffect(() => {
    if (!host.current) return;
    const editor = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc: initialValue,
        extensions: [
          Prec.highest(
            keymap.of([
              {
                key: "Mod-Enter",
                run: () => {
                  runRef.current(false);
                  return true;
                },
              },
              {
                key: "F5",
                preventDefault: true,
                run: () => {
                  runRef.current(false);
                  return true;
                },
              },
              {
                key: "Shift-Mod-Enter",
                run: () => {
                  runRef.current(true);
                  return true;
                },
              },
              {
                key: "Shift-Alt-f",
                run: () => {
                  formatRef.current();
                  return true;
                },
              },
              {
                key: "F4",
                preventDefault: true,
                run: (v) => {
                  gotoRef.current?.(v.state.doc.toString(), v.state.selection.main.head);
                  return true;
                },
              },
              {
                key: "Mod-s",
                preventDefault: true,
                run: () => {
                  saveRef.current?.();
                  return true;
                },
              },
            ]),
          ),
          EditorView.domEventHandlers({
            mousedown: (event, v) => {
              if (!gotoRef.current || event.button !== 0 || !(event.ctrlKey || event.metaKey)) return false;
              const position = v.posAtCoords({ x: event.clientX, y: event.clientY });
              if (position === null) return false;
              event.preventDefault();
              gotoRef.current(v.state.doc.toString(), position);
              return true;
            },
          }),
          phrases.current.of(EditorState.phrases.of(phrasesFor())),
          EditorState.readOnly.of(readOnly),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) changeRef.current?.(update.state.doc.toString());
          }),
          lineNumbers(),
          highlightActiveLineGutter(),
          highlightActiveLine(),
          drawSelection(),
          history(),
          indentOnInput(),
          bracketMatching(),
          closeBrackets(),
          search({ top: true }),
          highlightSelectionMatches(),
          autocompletion({ activateOnTyping: true }),
          language.current.of(sqlSupport()),
          extras.current.of(sources(snippetSource)),
          readOnly ? [] : currentStatement,
          problemField,
          syntaxHighlighting(highlight),
          theme,
          keymap.of([
            ...closeBracketsKeymap,
            ...defaultKeymap,
            ...searchKeymap,
            ...historyKeymap,
            ...completionKeymap,
            indentWithTab,
          ]),
        ],
      }),
    });
    view.current = editor;
    return () => {
      editor.destroy();
      view.current = null;
    };
  }, []);

  // Si cambia el idioma, el panel de buscar y reemplazar cambia sin recrear el editor ni perder el texto.
  useEffect(() => {
    view.current?.dispatch({ effects: phrases.current.reconfigure(EditorState.phrases.of(phrasesFor())) });
  }, [lang]);

  useImperativeHandle(ref, () => ({
    getRunnable: () => {
      const v = view.current;
      if (!v) return "";
      const { from, to } = v.state.selection.main;
      return from === to ? v.state.doc.toString() : v.state.sliceDoc(from, to);
    },
    getStatement: () => {
      const v = view.current;
      if (!v) return "";
      const { from, to, head } = v.state.selection.main;
      if (from !== to) return v.state.sliceDoc(from, to);
      return statementAt(v.state.doc.toString(), head)?.text ?? "";
    },
    getAll: () => view.current?.state.doc.toString() ?? "",
    setText: (text) => {
      const v = view.current;
      if (v) v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: text } });
    },
    transform: (fn) => {
      const v = view.current;
      if (!v) return;
      const { from, to } = v.state.selection.main;
      if (from === to) {
        const next = fn(v.state.doc.toString());
        v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: next } });
      } else {
        const next = fn(v.state.sliceDoc(from, to));
        v.dispatch({ changes: { from, to, insert: next } });
      }
    },
    setSchema: (schema) => {
      view.current?.dispatch({
        effects: language.current.reconfigure(sqlSupport(schema)),
      });
    },
    setExtras: ({ functions, fks }) => {
      view.current?.dispatch({
        effects: extras.current.reconfigure(sources(snippetSource, functionSource(functions), joinSource(fks))),
      });
    },
    focus: () => view.current?.focus(),
    reveal: (position) => {
      const v = view.current;
      if (!v) return;
      const anchor = Math.min(position, v.state.doc.length);
      v.dispatch({ selection: { anchor }, effects: EditorView.scrollIntoView(anchor, { y: "start", yMargin: 20 }) });
      v.focus();
    },
    cursorStatement: () => {
      const v = view.current;
      if (!v || !v.state.selection.main.empty) return null;
      const text = v.state.doc.toString();
      const found = statementAt(text, v.state.selection.main.head);
      return found ? { from: found.from, text: found.text, before: text.slice(0, found.from) } : null;
    },
    setProblem: (problem) => view.current?.dispatch({ effects: problemEffect.of(problem) }),
  }));

  return <div className={"editor-host" + (fill ? " fill" : "")} ref={host} />;
});

export default SqlEditor;
