import { describe, expect, it } from "vitest";
import { parseModel } from "./sqlModel";

const table = (sql: string, name: string) => parseModel(sql).graph.tables.find((t) => t.name === name)!;

const SHOP = `
-- tienda
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE TYPE estado AS ENUM ('nuevo', 'pagado');

CREATE TABLE IF NOT EXISTS clientes (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email       character varying(255) NOT NULL UNIQUE,
  "Nombre"    text,
  creado_en   timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE ventas.pedidos (
  id          bigserial,
  cliente_id  uuid NOT NULL REFERENCES clientes ON DELETE CASCADE,
  total       numeric(12, 2) NOT NULL DEFAULT 0 CHECK (total >= 0),
  estado      estado DEFAULT 'nuevo; con punto y coma',
  tags        text[],
  PRIMARY KEY (id),
  CONSTRAINT total_ok CHECK (total < 1000000)
);

CREATE TABLE perfiles (
  cliente_id uuid PRIMARY KEY,
  bio text
);
ALTER TABLE ONLY public.perfiles
  ADD CONSTRAINT perfiles_cliente_fk FOREIGN KEY (cliente_id) REFERENCES public.clientes (id) ON UPDATE SET NULL;

INSERT INTO clientes (email) VALUES ('a@b.c');
`;

describe("parseModel", () => {
  it("lee tablas, columnas y tipos, y salta lo que no son tablas", () => {
    const { graph, warnings } = parseModel(SHOP);
    expect(warnings).toEqual([]);
    expect(graph.tables.map((t) => `${t.schema}.${t.name}`)).toEqual(["public.clientes", "ventas.pedidos", "public.perfiles"]);
    expect(table(SHOP, "clientes").columns.map((c) => [c.name, c.dataType, c.nullable, c.primaryKey])).toEqual([
      ["id", "uuid", false, true],
      ["email", "character varying(255)", false, false],
      ["Nombre", "text", true, false],
      ["creado_en", "timestamp with time zone", false, false],
    ]);
    expect(table(SHOP, "pedidos").columns.map((c) => [c.name, c.dataType])).toEqual([
      ["id", "bigserial"],
      ["cliente_id", "uuid"],
      ["total", "numeric(12, 2)"],
      ["estado", "estado"],
      ["tags", "text[]"],
    ]);
  });

  it("saca las relaciones, en la columna y por ALTER TABLE", () => {
    const [orders, profile] = parseModel(SHOP).graph.relations;
    expect(orders).toMatchObject({
      fromTable: "pedidos",
      fromColumns: ["cliente_id"],
      toSchema: "public",
      toTable: "clientes",
      toColumns: ["id"],
      onDelete: "CASCADE",
      optional: false,
      oneToOne: false,
    });
    expect(profile).toMatchObject({ name: "perfiles_cliente_fk", onUpdate: "SET NULL", oneToOne: true });
    expect(table(SHOP, "pedidos").columns[1].foreignKey).toBe(true);
  });

  it("un índice único completo hace la relación uno a uno; uno parcial no", () => {
    const base = "CREATE TABLE a (id int primary key); CREATE TABLE b (a_id int references a);";
    expect(parseModel(base).graph.relations[0]).toMatchObject({ oneToOne: false, optional: true });
    expect(parseModel(`${base} CREATE UNIQUE INDEX ON b (a_id);`).graph.relations[0].oneToOne).toBe(true);
    expect(parseModel(`${base} CREATE UNIQUE INDEX i ON b USING btree (a_id) WHERE a_id > 0;`).graph.relations[0].oneToOne).toBe(false);
  });

  it("avisa de lo que dejaría el dibujo incompleto, con su línea", () => {
    const { warnings, graph } = parseModel(
      "CREATE TABLE a (\n  x int references nada,\n  FOREIGN KEY (y) REFERENCES a (x)\n);\nALTER TABLE otra ADD COLUMN z int;\nCREATE TABLE a (id int);\nCREATE TABLE rota (id int",
    );
    expect(graph.tables).toHaveLength(1);
    expect(warnings.map((w) => [w.line, w.message.split(" ")[0], w.params])).toEqual([
      [2, "{table}", { table: "a", target: "nada" }],
      [3, "La", { column: "y", table: "a" }],
      [5, "ALTER", { table: "otra" }],
      [6, "La", { table: "a" }],
      [7, "No", {}],
    ]);
  });

  it("tolera SQL al estilo MySQL y columnas que se llaman como palabras clave", () => {
    const sql = "CREATE TABLE `u` (`id` INT NOT NULL AUTO_INCREMENT, key varchar(40), index int, PRIMARY KEY (`id`), UNIQUE KEY uk (`key`), KEY idx (`index`)) ENGINE=InnoDB;";
    const { graph, warnings } = parseModel(sql);
    expect(warnings).toEqual([]);
    expect(graph.tables[0].columns.map((c) => [c.name, c.dataType])).toEqual([
      ["id", "INT"],
      ["key", "varchar(40)"],
      ["index", "int"],
    ]);
  });

  it("apunta dónde empieza cada tabla y no se cae con texto a medio escribir", () => {
    expect(parseModel("-- x\nCREATE TABLE a (id int);").positions.get("public.a")).toBe(5);
    for (const half of ["", "CREATE", "CREATE TABLE", "CREATE TABLE a (", "ALTER TABLE", "SELECT 'sin cerrar", "$$ abierto"]) {
      expect(() => parseModel(half)).not.toThrow();
    }
  });
});
