// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import ModelTab from "./ModelTab";
import { setLang } from "../i18n";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

const SQL = `CREATE TABLE autores (id serial PRIMARY KEY);
CREATE TABLE libros (id serial PRIMARY KEY, autor_id int REFERENCES autores, tema_id int REFERENCES temas);`;

describe("ModelTab", () => {
  beforeEach(() => {
    setLang("es");
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("dibuja las tablas del script y avisa de lo que falta, sin pedir nada al backend", () => {
    const { container } = render(<ModelTab id="md:1" initialSql={SQL} onTitle={() => {}} onTextChange={() => {}} />);
    expect([...container.querySelectorAll(".er-title")].map((n) => n.textContent)).toEqual(["autores", "libros"]);
    expect(container.querySelectorAll(".er-edge")).toHaveLength(1);
    expect(screen.getByText("libros apunta a temas, que no está en el modelo.", { exact: false })).toBeTruthy();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("enseña todas las columnas y, con solo las claves, abre y recoge cada tabla", () => {
    const sql = "CREATE TABLE clientes (id serial PRIMARY KEY, nombre text, correo text);";
    const { container } = render(<ModelTab id="md:2" initialSql={sql} onTitle={() => {}} onTextChange={() => {}} />);
    const names = () => [...container.querySelectorAll(".er-name")].map((n) => n.textContent);
    expect(names()).toEqual(["id", "nombre", "correo"]);

    fireEvent.change(screen.getByLabelText("Columnas"), { target: { value: "keys" } });
    expect(names()).toEqual(["id"]);
    fireEvent.click(screen.getByText("+2 columnas más"));
    expect(names()).toEqual(["id", "nombre", "correo"]);
    fireEvent.click(screen.getByText("Mostrar menos"));
    expect(names()).toEqual(["id"]);
  });
});
