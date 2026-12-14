<p align="center">
  <img src="src-tauri/icons/icon.png" alt="Hyrax Studio logo" width="120" />
</p>

<h1 align="center">Hyrax Studio</h1>

<p align="center">
  A lightweight desktop database client, built so you don't break production.<br />
  PostgreSQL, SQLite, MongoDB and Redis, with guarded read-only access for AI assistants.<br />
  Rust + Tauri 2 on the backend, React + TypeScript on the front end.
</p>

> **Status: early version (0.1).** It is in use against production databases on Windows. Linux and macOS have not been tested and there is no signed installer yet. Read [Current limitations](#current-limitations) before relying on it.

## Preview

<p align="center">
  <img src="docs/screenshots/sql-editor.png" alt="SQL editor with its results on a read-only connection" width="900" />
</p>

| ER diagram of a schema | Redis key |
| --- | --- |
| ![ER diagram with five related tables](docs/screenshots/er-diagram.png) | ![Sorted set opened from the key browser](docs/screenshots/redis-key.png) |

<p align="center">
  <img src="docs/screenshots/ai-access.png" alt="Dialog that gives an AI assistant temporary read-only access to a connection" width="700" /><br />
  <em>Read-only AI access: you choose the connection, the level and for how long.</em>
</p>

<sub>Screenshots taken with invented data.</sub>

## Why Hyrax Studio

DataGrip and DBeaver do a lot, sometimes too much, and they are heavy. Hyrax Studio aims at what you use every day (browsing the schema, querying, reviewing and fixing data) with a small binary, instant startup and low memory use. And with one design rule: **a wrong click should not cost you a table**. That is why it starts read-only, asks for confirmation before writing and shows the exact SQL before applying any change.

## What it does

**AI access (MCP)** lets an assistant such as Claude Code query the connections you choose, production included, without receiving credentials and with read tools only. See [how it is protected](#ai-access-mcp).

**Browse (PostgreSQL)**
- Server → databases → schemas → tables/views → columns tree, lazy-loaded. The filter searches every schema of the databases you have open.
- Favorite and recent tables at the top of the sidebar; opening a table from a search unfolds the tree down to it.
- `Ctrl+N` jumps to any object by name (tables, views, functions, sequences, indexes, constraints, triggers, types); `Ctrl+Shift+N` finds a table or view across every database of your open connections; `Ctrl+Shift+A` opens the command palette.
- DDL generated from the catalog.
- Foreign keys are navigable both ways: from a value to the related row and, from a row, to whatever references it.
- **Structure** tab: columns, keys, indexes, constraints, triggers, statistics and size.

**Query**
- SQL editor with highlighting, context-aware autocomplete (aliases, `JOIN` suggested from foreign keys, functions with their signature), history, formatting and find/replace.
- `Ctrl+Enter` or `F5` runs the selection or the statement under the cursor; `Ctrl+Shift+Enter` runs the whole script. `:name` parameters, time limit, cancel.
- `Ctrl+click` or `F4` on a table name (or an alias of the statement) opens that table.
- Checks as you type (PostgreSQL): after a pause the server *prepares* the statement under the cursor, without running it, and what it rejects is underlined. Off by default on production connections, because each failure is written to the server log.
- Results can be sorted and filtered without running the query again (on the rows already loaded).
- **Manual transaction** (PostgreSQL, with write mode on): run statements on a separate connection, look at the effect and then commit or roll back. Left idle, it rolls back by itself (10 minutes, 5 on production).
- Execution plan as a tree (Explain/Analyze) with the most expensive node highlighted and warnings for bad estimates.
- Scripts folder, `.sql` files and your own snippets.
- Table and SQL editor tabs come back after reopening the app, without connecting until you ask.
- Quick bar and line charts from a SQL result.

**Work with data**
- Table viewer with pagination, multi-column sorting, per-column filters (`>5`, `=x`, `^x`, `null`…), estimated or exact count and a cell inspector with formatted JSON.
- **Safe editing**: edited cells, new rows and deleted rows stay as pending changes; you review the SQL and all of it is applied together in one transaction, with concurrent-change detection. Updatable views can be edited too.
- Select a block of cells (drag or `Shift+click`) to see count, sum, average, minimum and maximum, with exact decimals. Copy rows or cells as TSV, JSON, `INSERT`, Markdown or a list for `IN (…)`.
- Import CSV/TSV/JSON with column mapping and a dry run first; export to CSV, JSON or `INSERT` statements, streamed.
- Pin and compare results; compare two whole tables, in one connection or across two; row view as a form.

**Design and operations (PostgreSQL)**
- Table designer: columns, primary key, indexes and foreign keys of a new or existing table. It writes the `CREATE TABLE` or `ALTER TABLE` SQL and opens it in the editor; nothing runs until you run it.
- ER diagrams of a schema or of a table and its neighbours, with domain grouping, saved as SVG or PNG or copied as Mermaid.
- Design review with read-only rules (missing primary keys or foreign key indexes, redundant indexes, risky types…) and suggested SQL that is never run for you.
- Schema comparison between two schemas or connections, with a script you review and run yourself.
- Operations tab: sessions, blocking, locks, tables, indexes, roles, privileges and extensions; cancel or terminate a session.

**SQLite**
- Open a database file to browse, query, edit rows, import and export. Read-only is enforced by the engine (`PRAGMA query_only`).

**MongoDB**
- Tree of databases, collections and views; collection tab with a quick filter (`status=OPEN age>30 name~ana`) or JSON filter, sort, fields, paging, estimated or exact counts and field autocomplete.
- Documents, Table or JSON view in the mongosh / Compass style, keeping every BSON type.
- A shell tab for a safe subset of `find` and `aggregate` (parsed, no JavaScript runs), `explain` as a tree, indexes, statistics, schema by sampling and export to JSON, NDJSON and CSV.
- Writing, only with write mode on: insert, edit and delete documents, bulk changes with a preview, import with a dry run, indexes and drops ([details](docs/MONGODB.md)).

**Redis**
- Key browser (`SCAN`, never `KEYS`) with a folder tree split on `:`, a viewer and editor for every type (string, hash, list, set, sorted set, stream with consumer groups), JSON, hexadecimal and bit views, keys that are not UTF-8, expiry countdown and auto refresh.
- The keys of a database or a folder as a list in the main area, from the **View keys** button in the tree.
- Bulk delete by pattern with a mandatory preview and a cap, export and import as JSON, a command console with autocomplete and inline help, Pub/Sub, and a server panel (summary, clients, slow log, key analysis, RediSearch).
- HyperLogLog, geo coordinates and, on Redis Stack, RedisJSON, TimeSeries and probabilistic types.
- TLS, mutual TLS, ACL users and an SSH tunnel. Redis has no per-session read-only mode: the app starts read-only and offers only read commands, but the real barrier is an ACL user with `+@read`.

**Connect**
- The sidebar can be hidden to give the whole window to your work (button at its top, or `Ctrl+B`).
- `Ctrl+W` closes the current tab (not a table with unapplied changes) and `Ctrl+Shift+T` reopens the last one you closed.
- A start screen with your saved connections (engine badge, production mark, most recently used first), hidden behind a **Connections** arrow until you open it.
- Paste `postgresql://…`, `mongodb://…` or `redis://…` strings; the engine is detected from the scheme.
- Import connections from DBeaver and pgAdmin (passwords are never read).
- **SSH tunnel** with a private key, a password or the SSH agent, through up to 3 jump hosts. A server's host key is never accepted blindly: the first time its SHA-256 fingerprint is shown for you to confirm, it is pinned to the connection, and if it ever changes Hyrax refuses to connect.

**Safety**
- Read-only by default; write mode needs confirmation and expires by itself after 10 minutes, enforced in the backend.
- When you mark a PostgreSQL connection as **production**, Hyrax checks whether its user could write and warns you about excess permissions.
- Connections can be marked as **production**, with stronger confirmation. On them, destructive actions are not offered and the backend refuses them: drops, bulk deletes, deleting rows from the table grid and, in the SQL editor, statements such as `DROP`, `TRUNCATE`, `DELETE` and `ALTER ... DROP`. What runs inside functions or `DO` blocks cannot be seen.
- Passwords live in the operating system credential store, never in files. TLS with certificate verification.
- Warnings for `DELETE`/`UPDATE` without `WHERE`, `DROP` and `TRUNCATE`, and a "Test (ROLLBACK)" button to see the effect without saving anything.
- Details and residual risks in [docs/SECURITY-REVIEW.md](docs/SECURITY-REVIEW.md).

**English and Spanish** interface (English by default): the gear icon in the sidebar opens Settings, where you change the language, the theme and erase saved data. Dark, light or automatic theme. Inter and JetBrains Mono fonts are bundled with the app.

## Architecture

One desktop process: a React interface inside the system WebView and a Rust backend that holds the connections and the secrets. The interface never opens a database connection or reads a password.

```mermaid
flowchart TB
    client["MCP client<br/>(Claude Code or another)"] -- stdio --> bridge["hyrax-mcp<br/>no secrets"]

    subgraph app["Hyrax Studio"]
        ui["Interface<br/>React + TypeScript"]
        commands["Tauri commands"]
        ai["AI access<br/>grants, masking, audit"]
        engines["Engines in Rust<br/>PostgreSQL, SQLite, MongoDB, Redis"]
        profiles["Saved connections"]
        ssh["SSH tunnel<br/>(optional)"]

        ui -- invoke --> commands
        commands --> engines
        commands --> profiles
        ai -- reads only --> engines
    end

    bridge -- "127.0.0.1 + token" --> ai
    profiles --> json[("profiles.json<br/>no passwords")]
    profiles --> store[("OS credential store<br/>passwords and SSH keys")]
    engines --> file[("SQLite file")]
    engines -- "direct, optional TLS" --> servers[("PostgreSQL, MongoDB<br/>and Redis servers")]
    engines -.-> ssh
    ssh -.-> servers
```

Design decisions and trade-offs are in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## AI access (MCP)

`hyrax-mcp` is a small [MCP](https://modelcontextprotocol.io) server that connects an AI client to Hyrax. It works with **PostgreSQL, MongoDB and Redis**.

```mermaid
sequenceDiagram
    actor You
    participant AI as MCP client
    participant Bridge as hyrax-mcp
    participant App as Hyrax
    participant DB as Database

    You->>App: Give access to a connection (level and duration)
    Note over App: Opens a socket on 127.0.0.1<br/>and writes its port and a new token
    AI->>Bridge: Tool call (stdio)
    Bridge->>App: Request + token
    Note over App: Checks token, rate limit, grant,<br/>level and the query itself
    alt Not allowed
        App-->>Bridge: Refused, and logged
    else Allowed
        App->>DB: Read on a separate connection
        DB-->>App: Result (capped)
        Note over App: Hides secret-looking fields<br/>and writes the audit log
        App-->>Bridge: Answer
    end
    Bridge-->>AI: Tool result
    You->>App: Revoke, let it expire or close Hyrax
```

**You decide what it sees**
- Off by default. You give access per connection, to the structure only or to structure and data, for 30 minutes, 1 hour or 4 hours. Revoking is immediate and closing Hyrax revokes everything.
- Production connections require typing the connection name.
- For PostgreSQL, Hyrax warns you if the connection user could write.
- To limit the AI to some schemas, Hyrax writes the SQL of a restricted read-only user for you to review and run.
- The assistant sees an alias, never the host, user, password, key paths or tunnels. `hyrax-mcp` does not read the saved connections or the credential store.

**Guardrails on every request**
- Read tools only. PostgreSQL uses a separate read-only connection and runs one statement inside `BEGIN READ ONLY`, always rolled back; functions that change settings, end sessions, read server files, open other connections or run SQL given as text are refused, even with a quoted name. MongoDB aggregation stages that write or run JavaScript are refused. Redis has no command input at all: each tool runs its own fixed read commands.
- Columns and fields whose name looks like a secret (`password`, `token`, `hash`, `card_number`…) come back hidden, and queries that name them are refused.
- You can choose to show sensitive data when giving access. It is off every time and is never allowed in production.
- 200 rows or documents, 10 seconds, 30 requests per minute per connection, and capped cell and answer sizes.
- A local audit log with the time, connection, tool, query text and outcome, never the returned rows. If it cannot be written, access fails.
- The local channel listens on `127.0.0.1` only while some access is active, with a new token each time.

**What it does not guarantee.** Masking goes by name: a secret in a column with an innocent name, or a whole row selected as one value, is not caught. A superuser saved in a PostgreSQL 14+ connection is lowered to `pg_read_all_data` for the AI, and giving access to the data of a production connection whose account can still write asks for a second confirmation, once per account (asked again if the user, server or database changes). MongoDB has no read-only session. For production, connect with a database user that can only read (the `read` role in MongoDB) and cannot see sensitive columns. Whatever the assistant reads is sent to your AI provider.

**Set it up.** Keep `hyrax-mcp` in the same folder as Hyrax (a build from source leaves both in `src-tauri/target/release`) and register it:

```
claude mcp add hyrax --scope user -- "C:\Hyrax\hyrax-mcp.exe"
```

The lock button in the sidebar shows this command with your own path, the access of each connection and the latest requests. Design and details in [docs/MCP.md](docs/MCP.md).

## Current limitations

What you should know before trusting Hyrax:

**Security**
- **The app's read-only mode is a guardrail, not a barrier.** Someone who knows Postgres can find ways around it (for example, server-side functions). The real protection is connecting with a database account that has **no write permissions**.
- The production protections only work if you mark the connection as production; Hyrax cannot guess it.
- With `ssl=require` (no verification) a man in the middle could impersonate the server. Use "Encrypted and verify the certificate".
- Query history, and the text of the SQL editors restored on the next start, are stored in plain text on your machine while history is enabled.
- With an SSH tunnel open, the local port (`127.0.0.1` only) accepts connections from any process on your machine for the duration of the session, as with any port forward; the database still requires its own authentication.
- The tunnel, jump hosts and agent authentication were tested against a local `sshd` (the agent with a test one, not the Windows service or Pageant); SSH password authentication and TLS verification through a PostgreSQL tunnel have not been tested end to end. Each open database of a tunneled connection opens its own SSH session.
- Dependencies: on 2026-12-02 `cargo audit` and `npm audit` reported no vulnerabilities (7 warnings about unmaintained or yanked crates). A full audit with fuzzing and hostile servers is still pending; findings and open items in [docs/SECURITY-REVIEW.md](docs/SECURITY-REVIEW.md).

**Maturity**
- Tested on **Windows** only.
- Automated and end-to-end tests run against disposable servers; managed cloud services have not been tested.
- No signed installer and no automatic updates yet.
- Requires PostgreSQL 11 or later.

**Data and performance (PostgreSQL)**
- All values are shown as text (Postgres simple protocol); there are no native types in the grid.
- A result with more than 100,000 rows is cancelled on the server and shown as "100,000+"; up to 5,000 rows per result are kept on screen.
- Import supports up to 200,000 rows or 64 MB per file, in UTF-8.
- Editing requires a **primary key**; views that PostgreSQL cannot update automatically are read-only.
- `:name` parameters are substituted as escaped literals, not as bound protocol parameters, and are not detected inside strings, comments or `$$` blocks.

**Not available yet**
- AI access for SQLite.
- MySQL / MariaDB, SQL Server and cloud authentication (IAM, Azure AD). `mongodb+srv://`, Redis Cluster and Sentinel.
- An SSH tunnel for MongoDB replica sets. A MongoDB server with a private CA needs it as a PEM file.
- Reading `~/.ssh/known_hosts`. Connection strings with libpq parameters other than `sslmode` and `sslrootcert`.
- Installing extensions or managing roles from the interface (the Operations tab only reads them).

The full plan is in [docs/ROADMAP.md](docs/ROADMAP.md).

## Recommended use in production

1. Connect with a database account that has **no write permissions** (there is an example role in [docs/SECURITY-REVIEW.md](docs/SECURITY-REVIEW.md)).
2. Choose "Encrypted and verify the certificate".
3. Mark the connection as production.
4. Enable write mode only when needed and always review the SQL before applying.
5. If you give an AI assistant access, use that read-only account, the shortest duration, and "structure only" when that is enough.

## Saved data and how to erase it

Connections are stored in your user data folder (`%APPDATA%\dev.osen.hyrax\profiles.json`), and passwords and SSH keys in the Windows Credential Manager. **None of that ships inside the installer**: a fresh install on another machine or user account starts empty. On a machine where you already used the app, the installed version reads those same connections, and uninstalling does not remove them.

To leave the app as if freshly installed: Settings → "Erase saved connections and passwords…" (or `Ctrl+Shift+A` → the same command). You must type `ERASE` (`BORRAR` in the Spanish interface). It removes the connections, their passwords and SSH keys, and optionally the query history. It does not touch any database.

## Run from source

Requirements: Rust (MSVC on Windows), Node 20+ and WebView2 (included in Windows 11).

```
npm install
npm run tauri dev      # development
npm run tauri build    # installer
```

## Tests

```
npm test                         # UI, with a mocked backend
cd src-tauri && cargo test       # backend unit tests
```

The backend integration tests are marked `#[ignore]` and need real servers. The read tests use `HYRAX_TEST_HOST/PORT/DB/USER/PASSWORD`. The **write** tests use `HYRAX_WRITE_TEST_*` and refuse to run unless the database is named `scratch`: use them only with a disposable Postgres, never with real data. The TLS tests also need `HYRAX_TLS_CA_PATH`. The MongoDB tests need a disposable `mongod` (`HYRAX_MONGO_TEST_HOST` and `HYRAX_MONGO_TEST_PORT`).

```
cargo test -- --include-ignored
```

## Documentation

- [docs/ROADMAP.md](docs/ROADMAP.md): finished and pending stages.
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): structure and design decisions.
- [docs/SECURITY-REVIEW.md](docs/SECURITY-REVIEW.md): security review and residual risks.
- [docs/MCP.md](docs/MCP.md): AI access, its design and rules.
- [docs/MONGODB.md](docs/MONGODB.md): MongoDB support.
- [docs/MULTI-ENGINE.md](docs/MULTI-ENGINE.md): support for several engines.
- [SECURITY.md](SECURITY.md): how to report vulnerabilities.

## Project status and contributions

Hyrax Studio is a personal project under active development. Bug reports are welcome; for security problems use the private channel described in [SECURITY.md](SECURITY.md), not a public issue.

## License

[MIT](LICENSE).

The logos of the database engines shown on the start screen come from [Simple Icons](https://simpleicons.org) (CC0 1.0). They are trademarks of their respective owners and are used only to identify the compatible engines.
