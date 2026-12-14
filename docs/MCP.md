# Hyrax MCP: design

Status: M0 (design), M1 (grants, audit and local channel in the app) and M2 for **PostgreSQL and MongoDB** (the `hyrax-mcp` executable and the tools) and M3 for **Redis**. SQLite comes later.

## Goal

Let an AI client (Claude Code or any MCP client) query the connections already saved in Hyrax, **production included**, without ever receiving credentials and **without being able to change anything**.

## Components

```
MCP client ──stdio──> hyrax-mcp (no secrets) ──loopback + token──> Hyrax app ──read-only session──> database
```

- **`hyrax-mcp`** (M2): a small executable that speaks MCP over stdio. It never reads `profiles.json` or the credential store. It only forwards requests to Hyrax and returns the answer.
- **Hyrax app**: opens the connections, holds the secrets, applies every rule. If the app is closed the MCP does not answer.
- **Channel**: newline-delimited JSON over a TCP socket bound to `127.0.0.1` on a random port. The socket only exists while at least one grant is active: it opens with the first grant and closes when the last one is revoked or expires. Each time it opens it gets a fresh 256-bit token, written with the port to `mcp-channel.json` in the app config directory (a per-user folder). Every request carries the token; the app compares it in constant time and closes the socket on a mismatch. The file is deleted when the socket closes, and a stale one is removed at startup. Why not a named pipe: loopback plus a token is the same on every platform and the token file is as protected as `profiles.json`.

## Grants

- Off by default for every connection. Held **in memory only**: closing Hyrax revokes everything.
- Per connection: access level (`structure` or `data`), duration (30 min, 1 h or 4 h; nothing else is accepted), and an alias the AI sees instead of the connection name (default: the connection name).
- Production connections need the connection name typed exactly (the same for every engine; it is the name you see in the sidebar).
- Production with `data` level: if the account, as the AI would use it, can still write, Hyrax asks for a second explicit confirmation. The backend requires it too. The confirmation is remembered in `ai-consents.json` (no secrets) for that account: a change of user, host, port, database, MongoDB options or SSH server asks again, and erasing the app data removes it. If the permissions cannot be checked, access is not given. The check reads table, view, column and schema privileges in PostgreSQL and the actions of `connectionStatus` in MongoDB (a server without authentication counts as writable). It does not detect every way of writing, such as functions that act on their own.
- Revoking is instant; a request already waiting is checked again when it reaches the front.
- The AI never sees host, port, user, key paths or tunnels. List results carry the alias, the engine, whether it is production, the level and the seconds left.

## Protocol (app side)

One JSON object per line, at most 64 KB. A request:

```json
{ "id": 1, "token": "<hex>", "tool": "list_connections", "args": {} }
```

A response is `{ "id": 1, "ok": <value> }` or `{ "id": 1, "error": "<message>" }`. Errors never carry host, user or paths. M1 tools: `ping` and `list_connections`. M2 adds `list_schemas`, `list_tables`, `describe_table`, `run_query` and `explain`; M3 adds the Redis tools.

Limits the dispatcher applies to every request: 30 requests per minute per connection, answers cut to 256 KB, one request in flight per socket.

## Audit

An append-only JSON lines file, `mcp-audit.log`, in the app config directory: time, connection alias, tool, the query text (never the rows), outcome (`ok`, `denied`, `error`) and the row count. It rotates at 2 MB (one previous file is kept). The app shows the latest entries. Nothing is exported to other tools.

## Tools (M2: PostgreSQL and MongoDB)

All of them read. None writes, deletes or changes structure, and the executable says so in each tool's annotations (`readOnlyHint`).

| Tool | Engine | Level | What it does |
|---|---|---|---|
| `list_connections` | any | none | The connections shared with the AI: alias, engine, production flag, level, seconds left |
| `list_schemas`, `list_tables`, `describe_table` | PostgreSQL | structure | Schemas, tables and views, columns/keys/indexes/constraints (secret-looking columns flagged `masked`) |
| `run_query` | PostgreSQL | data | One read statement, 200 rows, 10 s |
| `explain` | PostgreSQL | data | The plan, never `ANALYZE` |
| `list_databases`, `list_collections`, `describe_collection` | MongoDB | structure | Databases, collections, indexes and statistics |
| `find`, `count`, `aggregate` | MongoDB | data | Reads, 200 documents, 10 s; `$out`, `$merge`, `$where`, `$function` and `$accumulator` refused |
| `list_redis_databases`, `scan_keys`, `key_info` | Redis | structure | Numbered databases with keys; one page of key names with type and TTL (`SCAN`, never `KEYS`); type, TTL, length, memory and encoding |
| `get_key` | Redis | data | The value of one key (string, hash, list, set, sorted set, stream, JSON), in pages of at most 200 elements |

How reads are enforced:

- **PostgreSQL**: the AI has its own connection, opened with `default_transaction_read_only = on`. If the saved account is a **superuser** and the server is PostgreSQL 14 or later, that connection switches to `pg_read_all_data` (`SET ROLE`), so one superuser can be saved for every database and the server itself refuses the AI's writes. `SET`, `RESET` and `set_config` are not accepted from the AI. Older servers stay as superuser, which counts as writable. Each text is first **prepared** on the server, which rejects more than one statement whatever Hyrax's scanner reads. Each query is one statement that starts with `SELECT`, `WITH`, `VALUES`, `TABLE`, `SHOW` or `EXPLAIN`, runs inside `BEGIN READ ONLY` and is always rolled back. `row_to_json(t)` and `to_jsonb(t)` are allowed because their output is masked field by field, but not together with a key extraction (`->`, `#>`, `jsonb_path*`, `json_extract_path*`, `json(b)_array_elements`, `jsonb_object_keys`), and the `json(b)_each*`, `json(b)_populate*`, `json(b)_to_record*` and `hstore` families and the catalogs `pg_stats`, `pg_statistic`, `pg_stat_statements`, `pg_stat_activity` and `pg_prepared_*` are refused. A list of functions is refused, also when the name is quoted: those that change settings, end sessions, read server files, take advisory locks, open other connections (`dblink`) or run SQL given as text (`query_to_xml`, `ts_stat`, `crosstab`). Identifiers with Unicode escapes are refused. One query runs at a time on that connection. A `WITH ... DELETE` passes the scanner and is stopped by the database itself (tested).
- **Redis**: there is **no way to send a command**. Each tool builds its own fixed commands (`SCAN`, `TYPE`, `PTTL`, `GETRANGE`, `HSCAN`, `LRANGE`…) and the only things that come from the AI are key names, patterns and numbers, so a key such as `x\r\nFLUSHALL` is just a name that does not exist (tested). The session never enables writing. Masking: a key whose **name** looks like a secret (`reset_token:…`) is not listed and cannot be opened, a pattern that names a secret is refused, hash and stream fields with a secret name and secret fields inside JSON values come back as `«oculto»`, and the hexadecimal view of strings is dropped. On production with data level, Hyrax asks `ACL DRYRUN` whether the account could run a write command of each family (Redis 7 or later); if the server cannot answer (older server, no `ACL WHOAMI` or `ACL DRYRUN` for the user) the account counts as writable and the second confirmation is asked. A read-only user needs `+@read` plus `+info` to see the key counts (without it, only the default database is counted) and `+acl|whoami` and `+acl|dryrun` for the check to give a clear answer. The real barrier is an ACL user with `+@read`.
- **MongoDB** has no read-only mode per session. Only the read tools exist, the pipeline validator refuses the stages that write or run code, and the real barrier is a MongoDB user with the `read` role.
- **Masking**: columns and fields whose name looks like a secret (`password`, `token`, `secret`, `hash`, `api_key`, `card_number`, `ssn`, `dni`...) come back as `«oculto»`, also inside JSON cells. Hiding the output is not enough, because `WHERE password LIKE 'a%'` would let the AI deduce the value, so **a query, filter, sort, projection or pipeline that names such a word is refused**, quoted or escaped names included; MongoDB's `$objectToArray` is refused because it turns field names into values. `SELECT *` is allowed and comes back masked. It is a safety net, not a guarantee: a secret in a column with an innocent name, or reached through `SELECT t FROM users t` (the whole row as one value), is not caught. A database user without access to those columns is the real protection.
- **Show sensitive data** (a checkbox when giving data access; off every time): for that grant nothing is hidden and queries may name sensitive columns, fields and keys, so those values reach your AI provider. It is **refused in production**, and a connection marked as production afterwards is masked again. It does not change anything else: the access stays read-only.
- The AI connection is separate from the editor's, closes on revoke or expiry, and an error opening it never reveals host, user or paths.

## Where to configure it in Hyrax

- The **lock button in the sidebar header** opens the AI access panel: the command that registers the server in Claude Code (with a copy button), every connection with its state (off, structure only, structure and data, time left) and buttons to give, change or revoke access, and the latest requests.
- The **lock button on a PostgreSQL, MongoDB or Redis connection** opens the same configuration for that one connection. SQLite does not have it yet (the backend also refuses to grant it).

## Register it in Claude Code

`hyrax-mcp` is built next to the app (`target/release/hyrax-mcp.exe`). Then:

```
claude mcp add hyrax -- "C:\Hyrax\hyrax-mcp.exe"
```

It finds Hyrax's data folder by itself (`%APPDATA%\dev.osen.hyrax`); pass `--config-dir <folder>` or set `HYRAX_CONFIG_DIR` for another one. In Hyrax, use the lock button on a connection to give access. With no access active there is no channel and every tool answers that Hyrax is not open.

## Rules for the tools (M2 and later)

- Read-only enforced by the database: PostgreSQL `BEGIN READ ONLY` in a session of its own, SQLite `query_only`; Redis has no command input at all, only fixed read commands. The statement scanner is a second layer.
- 200 rows, 10 s and one statement per query. Columns whose names suggest a secret are masked, unless you chose to show sensitive data.
- No tool writes, deletes or changes structure, in any version.
- After giving access to a PostgreSQL connection, Hyrax reads the catalog (it writes nothing) and warns if the connection user is a superuser, can write to tables or can create in schemas.
- To limit the AI to some schemas, the dialog writes the SQL of a read-only database user restricted to them (Hyrax does not run it): save another connection with that user and share that one. The database enforces the limit; Hyrax does not filter by schema, because views and functions could get around such a filter.
- Planned, not implemented yet: editing the list of masked names per connection.
