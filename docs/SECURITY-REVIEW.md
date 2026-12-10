# Security review (2026-11-10)

Scope: Hyrax v0.1 after stages 1–8, with use against production databases in mind. Method: code reading (SQL construction, data crossing into the webview, credential storage, TLS, Tauri configuration), dependency audit (`npm audit`, `cargo audit`) and tests against real Postgres servers, including an end-to-end test with the real application driven through the WebView2 debugger.

## Summary

No exploitable vulnerabilities were found in the dependencies (as of the original version; see the SSH tunnel update for the current situation) nor SQL injection. There were four design problems that mattered for production, all fixed (S-01 to S-04), plus several minor hardenings. What remains true: the application's read-only mode is a safety net against mistakes, **not** a barrier against someone who wants to write; for production the real barrier is a database account without write permissions (see "Recommendations").

## Findings

| ID | Severity | Finding | Status |
|---|---|---|---|
| S-01 | High | Passwords were stored in plain text in `profiles.json` and also sent to the webview with every connection listing | **Fixed.** They go to the Windows Credential Manager (Keychain / Secret Service on other systems). They never reach the webview (only a "has password" flag). The file does not contain them (a test checks it). Old passwords are migrated automatically, re-reading them before deleting them from the file |
| S-02 | High | "SSL required" encrypted but accepted any certificate: vulnerable to a man in the middle | **Mitigated.** New "Encrypted and verify the certificate" mode (chain and host name; own CA optional). The non-verifying mode still exists with a visible warning. Tested against a server with a self-signed certificate: without the CA it rejects, with the CA it connects |
| S-03 | High | Read-only mode could be turned off with SQL (`SET default_transaction_read_only = off`, `BEGIN READ WRITE`, `set_config`, `RESET ALL`, `DO`…) | **Fixed against mistakes.** Hyrax's backend rejects those statements while the session is read-only. It is not a barrier against an attacker: see residual risks |
| S-04 | Medium | The production confirmation (typing the database name) only existed in the UI | **Fixed.** The backend requires it and rejects the attempt even if the command is called directly (checked in the real application) |
| S-05 | Medium | No Content Security Policy (CSP) on the window | **Fixed.** Strict CSP: no `unsafe-eval`, no inline scripts, no external connections, images or frames. Verified in a binary with embedded resources |
| S-06 | Medium | The automatic return to read-only after 10 minutes depended on a UI timer | **Fixed.** It is also enforced on the server side on every operation |
| S-07 | Medium | In production, queries could be launched with no time limit | **Fixed.** A 5-minute cap enforced on the server side, and the "No limit" option is not offered in production |
| S-08 | Low | The export path was not validated in the backend | **Fixed.** It must be absolute, end in the format's extension, and the folder must exist |
| S-09 | Low | Query history is stored unencrypted in the window's local storage and may contain sensitive data | **Mitigated.** "Save history" switch and automatic deletion when a connection is removed. It is not encrypted |
| S-10 | Info | Dependencies | `npm audit`: 0 vulnerabilities. `cargo audit`: 0 vulnerabilities and 5 informational notices (`glib`, `proc-macro-error`, `zbus*`), all in code that is only compiled on Linux |
| S-11 | Info | SQL injection | All points that build SQL were reviewed. Identifiers with `quote_ident`; filter values as escaped literals (`E'...'` if there are backslashes); data changes with bound parameters; column types come from the server's catalog, never from the client; row counts, timeouts and modes are numbers or constants |
| S-12 | Accepted | The CSP allows inline styles | React and CodeMirror need them. It does not allow running code |
| S-13 | Accepted | Anyone who controls your Windows session can read the Credential Manager | It is the normal trust boundary of any database client |
| S-14 | Pending | No code signing or automatic updates | For public distribution |

## Update (2026-11-11): SSH tunnel, connection strings and rename to Hyrax

- **SSH tunnel** (`src-tauri/src/tunnel.rs`): local port forwarding with `russh`. The local port listens only on `127.0.0.1` and is closed when the session is dropped. The **SSH server's host key is pinned by its SHA-256 fingerprint in the connection**: with no saved fingerprint the connection fails returning the fingerprint for confirmation; if it later changes, it fails with a warning of a possible man-in-the-middle attack. An unknown key is never silently accepted. The key passphrase or SSH password goes to the system store (`ssh:<id>` entry), not to `profiles.json`.
- With verified TLS through the tunnel, the certificate is validated against the real host (the connection goes to `127.0.0.1` with `hostaddr` but `host` stays the server).
- **Connection strings**: parsed in the UI; the password goes to the system store when saving and the field is cleared once applied. Unknown `sslmode` values are rejected and `prefer`/`allow` are not silently translated.
- **Rename PgDesk → Hyrax**: the app identifier and the credential store service changed. On startup the old `profiles.json` is copied once, and the first read of each password moves it from the `pgdesk` service to `hyrax`. Both paths have automated tests.
- **Dependency audit after adding `russh`** (`cargo audit`, 2026-11-11): `russh 0.54` had two notices of its own (RUSTSEC-2026-0153 and -0154, unbounded allocation from server-provided data); they were fixed by upgrading to `russh 0.60.3`. What remains: `crypto-bigint 0.7.0-rc.28` (RUSTSEC-2026-0387, timing variations in operations that should be constant-time), which comes from `russh` and is compiled; and `rsa 0.10.0-rc.16` (RUSTSEC-2023-0071, Marvin attack), which appears in `Cargo.lock` but is **not compiled** (`cargo tree -i rsa` does not find it). Neither can be fixed from Hyrax: they depend on a new version of `russh`. They are timing side channels that require an attacker to measure operations with your private key on your own machine. They will be reviewed when `russh` is updated. `npm audit`: 0 vulnerabilities.
- Code review of the tunnel (findings fixed): time limit also during authentication; the private key is decrypted off the async threads; if the SSH server cannot forward to Postgres the error says so up front (checked against an unreachable target); the SSH secret is only stored when the tunnel is enabled and can be forgotten; changing the SSH host or port invalidates the trusted fingerprint; `~` in the key path; validated ports; `postgresql://h:80/db` no longer loses the port and strings without a host are rejected with a clear message.
- **Erasing saved data** (`reset_app_data`): typed confirmation (`BORRAR`) also validated in the backend; it removes `profiles.json`, the passwords and SSH keys from the system store (including those of the old `pgdesk` service) and the old PgDesk copy. If a credential cannot be deleted, the connections file is kept so it can be retried. The PgDesk migration now happens only once (`.legacy-checked` marker): before, after erasing the connections they reappeared from the old folder; a test in the real app caught it and it is now covered by automated tests. The complete erase was tested with temporary folders and the real Windows store using test ids; it was not repeated in the real app because it cleans a folder shared with the developer's real data.
- Known cost: each open database of a tunneled profile opens its own SSH session (with its own authentication); one shared tunnel per profile is pending.
- New residual risks: any local process can open the tunnel's port while the session is open; SSH password authentication and TLS through the tunnel were not tested end to end (private key, unknown fingerprint, changed fingerprint, unauthorized key and port closing were, against a local `sshd`).

## Update (2026-11-30): Redis (multi-engine step 6)

- **No per-session read-only:** Redis has none, so what the application does is a **guardrail**: no write command leaves while the session is read-only. The real barrier is an ACL user restricted to reads (`+@read`); this was tested against a disposable server, where the server itself rejected the write with the ACL message even with writing enabled in Hyrax.
- **Console:** commands are split into three classes. A closed allow-list of read commands runs always; a list of commands that never run from the console (`FLUSHALL`, `FLUSHDB`, `CONFIG`, `KEYS`, `EVAL` and every script or function command, `MODULE`, `ACL`, `CLUSTER`, `CLIENT`, `SELECT`, `MOVE`, `COPY`, transactions, subscriptions, blocking commands, `DEBUG`, `SHUTDOWN`, replication, `SAVE`…) is refused with the reason, even with writing enabled; everything else, including commands from modules we do not know, needs the write window. `XREAD` with `BLOCK` is refused. The command name is validated and the arguments travel as binary-safe arguments, never pasted into a command.
- **Writes:** every change goes through one typed operation (`Mutation`), built by a pure function that is tested without a server; values are arguments, so a value with quotes or line breaks cannot become another command. Strings cannot overwrite a key of another type, a new key never overwrites an existing one, renaming and copying refuse an existing name unless asked, and a value is capped at 1 MB. Deleting uses `UNLINK` (it frees memory in the background). Creating a key and its expiry go out in one atomic transaction.
- **Keys and values:** keys are walked with `SCAN` in pages (never `KEYS`); large values are read by pages and strings are cut at 256 KB. A key whose name is not UTF-8 is opened and edited by its exact bytes, so a name shown with substitution characters can never address a different key.
- **Write window and production:** opens read-only, writing lasts 10 minutes, and in production enabling it needs the typed server address (`host:port`).
- **Credentials:** the password lives in the system credential store like the others and never in error messages (tested with a wrong password).
- **Not covered yet:** SSH tunnel (the connection is refused with a clear message if enabled), TLS against a real TLS server and mutual TLS (the three modes are built but untested), Redis Cluster and Sentinel, and a read-only analysis of big keys. Hyrax does not store the console history on disk.
- **Residual risks:** an ACL user that can write is trusted by the server, not by Hyrax; a very large keyspace makes `SCAN` slow (it is paged and bounded per click); the string allow-list can fall behind new Redis commands, which is why unknown commands default to the write class.

## Update (2026-11-30): SQLite connections (multi-engine step 4)

- **No server and no network:** the engine is compiled into the application (`rusqlite` with the bundled SQLite), so a file is read with a fixed, known version and no system library can be swapped in. Native extension loading is not enabled (the C interface exists, but `load_extension()` is off at runtime and `SQLITE_DBCONFIG_TRUSTED_SCHEMA` is off, so a file from someone else cannot run unsafe functions from its views or triggers).
- **The file:** the path must be absolute, exist and be a file; a URI is never interpreted, a symbolic link is not followed and Hyrax **never creates** a database (a typo does not leave an empty file behind). The file picker returns only the path, which is not approved for writing: opening and exporting are separate permissions.
- **Read-only is enforced by the engine** (`PRAGMA query_only`), not only by the application, so it is stronger than MongoDB's guardrail. A file that is read-only on disk can never be switched to write mode (SQLite opens it read-only without saying so; Hyrax asks the connection). The 10-minute write window and the typed production confirmation work as in PostgreSQL.
- **What user SQL cannot do:** `PRAGMA query_only`/`writable_schema`/`trusted_schema` cannot be changed, `ATTACH`/`DETACH` are refused by an authorizer and the attached-database limit is 0 (they would open or create other files), and `VACUUM INTO` is refused by the application (it writes a file at any path even on a read-only database; use Export). Double-quoted names that do not exist are errors, not strings (`DQS` is off), so a mistyped column in a filter cannot silently match nothing.
- **Editing:** only plain tables with a primary key; BLOB columns are never edited or imported (they are shown as their size, so writing that text back would destroy the content); row changes keep the concurrency check and roll back as a batch. Values travel as bound parameters, never concatenated.
- **Cancel and time limit** use the interrupt handle and a progress handler; production still caps every query at 5 minutes.
- **Testing:** 21 unit tests on real temporary files (including the refusals above), 49 checks through the real Tauri bridge in the isolated app against a disposable file, and UI tests for the form and the hidden tools. Not tested: databases encrypted with SQLCipher (rejected with a clear message), files on network drives, and very large files.
- **Process incident, same day:** the first real-app run was not isolated (the app did not see the test `profiles.json` and copied the old PgDesk profile list), and a script opened three connections to `localhost:5432` that only ran `SELECT version()`; nothing was written and the credential store was not changed. The isolated runs now check that the app sees only the test profile before doing anything, and abort otherwise.
- **Residual risks:** a SQLite file from someone else is untrusted input to a C parser (keep the bundled SQLite updated with the app); anyone who can write to the folder of an open database can replace the file between sessions; the write window protects against slips, not against a malicious SQL script run with writing enabled.

## Update (2026-12-01, later): no destructive actions on production connections

Connections marked as production no longer offer destructive actions at all; no confirmation unlocks them. The backend refuses them (`dropping::refuse_in_production`) and the interface hides them:

- PostgreSQL and SQLite: drop table, view, materialized view, foreign table, index or trigger, and drop database.
- MongoDB: drop database, collection and index, and delete by filter (`deleteMany`). Deleting one document and updating stay behind the normal production confirmation.
- Redis: bulk delete by pattern and `CLIENT KILL` (the console already blocks `FLUSH*`).

Verified against a disposable PostgreSQL 16 container (real `DROP TABLE ... CASCADE` and `DROP DATABASE` work on a normal connection, and both are refused on a production one without deleting anything) and a disposable Redis 7 container (bulk delete refused in production even with the right typed confirmation, nothing deleted). The MongoDB commands carry the same one-line guard but were not run against a live server. The SQL editor (PostgreSQL and SQLite) also refuses destructive statements on production: `DROP`, `TRUNCATE`, `DELETE`, `ALTER ... DROP`, and a `DELETE` inside a `WITH`, `MERGE` or `EXPLAIN` (`sqlscan::destructive`, which ignores comments, strings and `$$` blocks). Everything else runs normally, and the ROLLBACK rehearsal stays allowed. **Not covered:** what happens inside functions or `DO` blocks, which the scanner cannot see; the database permissions of the user remain the real barrier.

## Update (2026-12-01): Redis, stages R2 to R5

New surface added to the Redis adapter, with what was done to contain it and how it was verified (against disposable Redis 7 servers, a Redis Stack server, TLS and mutual-TLS servers and a temporary local `sshd`; none of the user's servers was touched).

- **Bulk delete** (`kv/bulk.rs`): only `UNLINK`; the pattern needs at least one fixed character (a bare `*` would be a disguised `FLUSHDB`, which the console blocks); at most 10 000 keys per confirmation and a bounded `SCAN` walk; the preview count must match at delete time or nothing is deleted; in production the pattern and the number must be typed. Needs the write window. Tested, including the cap, a stale count, a read-only session and the production confirmation.
- **Import and export** (`kv/transfer.rs`): the JSON carries names and values byte-exact (non-UTF-8 as hex), nothing is built by concatenating text into a command, each key is written in one transaction, `skip` never overwrites and `overwrite` replaces the whole key, limits on keys (10 000), elements per key (100 000) and size (24 MB export, 64 MB import). Needs the write window; production asks for `importar N`. A file that is not a Hyrax export is refused before touching the server.
- **Server panel** (`kv/admin.rs`): `INFO`, `CLIENT LIST`, `SLOWLOG GET` and a bounded key sample are reads. `CLIENT KILL ID` needs the write window and refuses this app's own connection (the app announces itself as `hyrax-studio`; Redis rejects spaces in that name). Slow-log arguments are cut at 200 characters because they can hold values or secrets.
- **Pub/Sub** (`kv/pubsub.rs`): every subscription has its **own connection**, at most 5 at once, 30 minutes, 5 000 messages and 8 MB; messages are polled from a ring buffer (no event channel). Dropping the session closes all of them (verified from the server side). Publishing needs the write window. ACL channel permissions are enforced by the server and the error is shown.
- **SSH tunnel for Redis**: reuses the existing tunnel (pinned host keys, jump hosts, agent). The TLS certificate is not verified through a tunnel, and the dialog refuses `verify` with a tunnel instead of silently weakening it. Verified with a real `sshd`: unknown key, changed key, a full session, Pub/Sub and "encrypt without verifying" to a TLS server.
- **TLS and mutual TLS**: verified against real TLS servers (right CA, no CA, wrong CA, a name that is not in the certificate, a server that requires a client certificate). Certificate failures used to read "connection refused"; they now say what is wrong. Client certificate and key are file paths read with a 256 KB cap, both or neither, and error messages never include their content.
- **Console**: autocomplete never offers the blocked commands; the help comes from `COMMAND DOCS` with the command name validated; module read commands are on the allow-list and module writes are not.
- **Module types and search**: reads only. `JSON.SET` and `TS.ADD` need the write window, validate their input and only apply to a key that already has that type. The search query travels as an argument, never pasted into a command.
- **Not verified**: Cluster and Sentinel (not implemented), the real Windows `ssh-agent`, and behaviour against managed cloud Redis (ElastiCache, Upstash).
- **Process**: Docker Desktop was started for the tests and the containers and the Redis Stack image were removed afterwards.

## Update (2026-11-30): connection import, SSH agent and jump hosts (stage 14)

- **Importing connections** (`connimport.rs`): reads a DBeaver `data-sources.json` or a pgAdmin `servers.json` chosen through the native dialog. **Secrets are never read**: only named fields are taken (host, port, database, user, TLS mode, SSH tunnel without its password); DBeaver's encrypted `credentials-config.json` is not touched. The file content does not reach the webview (only the filtered result does), errors never quote the file, the chosen path is not approved for writing, and imported connections come in read-only (`prod` in DBeaver maps to the production mark). pgAdmin's `prefer`/`allow` TLS modes import as "encrypt", so a server without TLS fails instead of silently falling back to plaintext. Tested with invented fixtures that carry marker passwords and assert they never appear in the result; no real DBeaver or pgAdmin file was opened.
- **SSH agent authentication**: the private key never leaves the agent; Hyrax only asks it to sign the server's challenge. The agent is **not forwarded** to the remote server. On Windows it connects to the OpenSSH named pipe and then Pageant (never an arbitrary path). Only plain public keys are offered (certificates are refused with a clear message), at most 5 per attempt, because servers count each failed attempt against `MaxAuthTries` and offering every key reveals which keys the user holds; an optional fingerprint or comment restricts the offer to a single identity and **never falls back to other keys** when it matches nothing. With the agent enabled no key path or passphrase is kept, and any stored secret is deleted when saving. Host key pinning applies unchanged. Errors never contain key material.
- **Jump hosts** (`MAX_JUMPS = 3`): each hop opens the next connection through a `direct-tcpip` channel of the previous one. **Every server has its own pinned host key and its own credentials; nothing is reused between hops**, and an unknown or changed key at any hop fails the whole connection (the error carries the hop index so the dialog asks for trust on the right server; saving requires a fingerprint for every server). Secrets are stored per hop in the system store (`ssh:<id>:jump<n>`), are never written to `profiles.json`, are deleted when a hop is removed, the tunnel is disabled or the profile is deleted or erased, and hops cannot nest. The local listener is still loopback-only and all hop sessions are dropped with the tunnel.
- **Tests**: a temporary local `sshd` (loopback, throwaway keys, removed afterwards) exercised the agent flow with an in-process agent that does not touch the user's real agent (right key, only an unknown key, fingerprint filter, filter that matches nothing, empty agent, changed server key) and the jump chain (end-to-end forwarding with the destination banner, unknown and changed keys at a jump and at the final server, rejected credentials at a jump, credentials not reused, a hop that cannot reach the next one, local port closed on drop). The agent was **not** tested against the real Windows `ssh-agent` service or Pageant (the OpenSSH agent service is disabled on the development machine) nor against `ssh-agent` with confirmation constraints. No new dependencies were added.
- **Residual risks**: a hop that is compromised can see the traffic that passes through it to the next hop (standard for ProxyJump; the inner SSH session is end-to-end encrypted, and the database session is not unless TLS is enabled); an agent that signs without asking lets any local process with access to it authenticate as the user (a property of the agent, not of Hyrax); every database opened on a tunneled profile still opens its own chain of sessions.

## Update (2026-11-11): stages 9 to 11

New surface and how it was bounded. This update is a review of the design and the tests; it does not repeat the dependency audit of S-10.

| Feature | Risk considered | Control |
|---|---|---|
| Open and save scripts, open files to import | The web UI reading or writing arbitrary paths | The dialogs are opened from Rust and the path never comes from the UI. A file is only saved again over paths the user chose in a dialog during the session. Maximum size (8 MB scripts, 64 MB data) and mandatory UTF-8. No permission was added to the window |
| Import | Writing data by accident or leaving the table half-loaded | Requires write mode (and therefore the production confirmation), takes the session's write lock, validates columns against the catalog, uses bound parameters with the type taken from the catalog, and everything happens in one transaction: an error rolls everything back. "Dry run" ends in `ROLLBACK`. Tables only (not views or system tables). At most 200,000 rows per import |
| `:name` parameters | SQL injection through the value | They are substituted as escaped literals (doubled quotes, `E'…'` with backslashes, NUL rejected), with a test that `x'; DROP TABLE t; --` stays inside its literal. The dangerous-statement warning and the read-only filter apply to the final text. The value is typed by the user over their own SQL, so it does not open a new channel |
| Structure, DDL and object search | Excessive writes or load | Read-only catalog queries only, valid in read-only sessions. Cap of 20,000 objects |
| Running the statement at the cursor | Running too much (or too little) | Ctrl+Enter only runs the current statement or the selection, which lowers the risk of launching a whole script by accident; "Run all" is explicit and goes through the same dangerous-statement warning |
| Pinned results | Sensitive data in memory | They live only in the window's memory (maximum 8) and are lost on close; they are not written to disk |

### Dropping tables, views and databases (context menu)

| Risk | Control |
|---|---|
| Dropping something with a wrong click | Action only from the right-click menu, never as a visible button. A dialog shows the exact SQL and requires **typing the full name**. The backend requires it again (`check_confirm`), even if the command is called directly |
| Dropping in a read-only session | The backend rejects it if the session is read-only. For a database it requires write mode enabled on some database of that server. Enabling it from the dialog goes through the same production confirmation (typing the database name) |
| Deleting too much with `CASCADE` | It is a separate checkbox, off by default, and the SQL shown reflects it. Without it, if something depends on the object, it fails and nothing is dropped |
| Leaving a lock hanging | `lock_timeout` of 5 s inside a transaction; if it fails it rolls back |
| Injection through the name | Identifiers with `quote_ident` (with a test of a malicious name). Only a fixed set of object types is accepted; system schemas and template databases are rejected |
| Dropping a database you are connected to | Hyrax closes its own session to that database and drops from a maintenance connection (`postgres`, or `template1` if `postgres` is dropped). If there are other people's connections it fails with a clear message; "Force" (`WITH (FORCE)`, PostgreSQL 13+) disconnects them and is a separate checkbox |

This does **not** replace the account without write permissions: with a read-only account the server rejects all of this anyway. There is also no trash or undo: without a backup, what is dropped does not come back.

New residual risk: the content of an imported CSV/JSON is inserted as is; if it contains data the user should not load, Hyrax does not detect it. The preview and the dry run exist to review it first.

## Update (2026-11-28): MongoDB writing, scripts folder, image export and full table comparison

- **MongoDB writing (M3).** Writes go through one gate in the backend (`mongo_gate`): the session must be in write mode, which expires by itself after 10 minutes (checked on every operation, not only by the interface timer), and on a production connection the database name must be sent again with each operation. Dropping a collection or database always needs its name typed on top of that; `admin`, `local` and `config` cannot be dropped. Edits and single deletes use the original document as the filter, so another person's change is never overwritten. Bulk changes carry the count shown in the preview and are refused if it changed; with no filter the collection name must be typed. Updates accept only operator documents. `$where`, `$function`, `$accumulator`, `$out` and `$merge` are rejected in everything that is written. Imports skip documents whose `_id` exists, have a dry run, and are capped (1,000,000 documents, 64 MB). Limits that remain: MongoDB has no per-session read-only and no transaction on a standalone server, so the real barrier is still a user with the right role (`read` for exploring, `readWrite` only where writing is wanted), and a bulk change can race with a concurrent writer between the count and the write.
- **Scripts folder.** The folder is chosen with the native dialog and remembered by the backend; the web layer can only list, read, write and delete plain `.sql` file names inside it (no separators, no `..`, no drive letters, Windows reserved names refused, 120 characters at most, no overwrite without saying so). Snippets are stored in the webview storage of this machine, in clear, like the query history.
- **Image export.** The backend only writes `svg` or `png` bytes to a path picked with the native save dialog, capped at 32 MB.
- **Full table comparison.** Read only: a read-only transaction with cursors, released with `ROLLBACK` even on failure; it holds the connection's gate while it runs and takes the gates in a fixed order so two comparisons cannot lock each other. It can be cancelled. Values travel as text to the interface (up to 2,000 differing rows). In production the per-statement timeout cap applies.
- **Editing through views.** Only auto-updatable views over a single base table that show the whole primary key are editable; the change is plain `UPDATE`/`INSERT`/`DELETE` on the view with the same parameterization, typed casts and per-row concurrency check as tables, so PostgreSQL decides what is allowed (computed columns are refused).
- **Dependency audit** (`cargo audit`, 2026-11-28): 8 notices, none in the new dependencies (`base64` was already in the tree; the MongoDB driver adds none). Five come from `russh` (RUSTSEC-2026-0492 to -0495, in the SSH client) and `crypto-bigint`, `rsa` (as before); `cookie` (RUSTSEC-2026-0594) and `url` (RUSTSEC-2026-0592, nested `blob:` URLs) come through Tauri. The `russh` ones need the SSH tunnel with a hostile server to matter; the tunnel pins the server host key, so an attacker would need to be that server. They will be fixed by updating `russh` and Tauri when patched versions are available (stage 14 review).

## Update (2026-12-10): Redis through the AI access

Redis was added to the MCP (`scan_keys`, `key_info`, `get_key`, `list_redis_databases`). Design: the AI never sends a command. Each tool builds fixed read commands and takes from the AI only key names, patterns and numbers, so there is no command to filter and nothing like A-13 to bypass.

| ID | Severity | Finding | Status |
|---|---|---|---|
| A-15 | Info | The names of keys can hold a secret (`reset_token:<value>`) and a pattern such as `token:a*` would let the AI deduce one | **Mitigated.** Keys whose name looks like a secret are not listed or opened and patterns naming one are refused. A secret in a key with an innocent name is not caught (same limit as A-06) |
| A-16 | Low | A user without `ACL WHOAMI` / `ACL DRYRUN` (Redis older than 7, or an ACL that forbids them) cannot be checked for write permissions | **By design.** It counts as writable, so in production the second confirmation is asked. The real barrier is an ACL user with `+@read` |

Verified on disposable Redis 7 containers: masking in hashes, JSON strings, streams and lists; keys with embedded `\r\n` and `FLUSHALL` are plain missing names and nothing is deleted; the account check says `lector` (`+@read`) cannot write and `escritor` can; a read-only user without `INFO` still gets the default database counted. Not tested: Redis behind TLS or an SSH tunnel through the AI connection (they use the same opener as the editor).

## Update (2026-12-04): write through the AI access

| ID | Severity | Finding | Status |
|---|---|---|---|
| A-13 | Critical | `sqlscan` read the `$$` inside an unquoted name (`x$$$`) as the start of a dollar string and hid what followed. `run_query` counted one `SELECT`, while PostgreSQL ran `COMMIT; BEGIN READ WRITE; DELETE ...` through the simple protocol. Reproduced on a disposable PostgreSQL 17: a row was deleted on a connection marked production | **Fixed.** Names are read whole (including `$` and non-ASCII characters), and the AI's text is prepared on the server first, which rejects several statements. A superuser also reads with `pg_read_all_data` |
| A-14 | Medium | More ways around masking, reproduced on PostgreSQL 17: `jsonb_each_text(to_jsonb(t))`, columns renamed by a `UNION ALL`, `pg_stats` and conversion error messages | **Partly fixed (2026-12-10).** The AI is now refused the `json(b)_each*`, `json(b)_populate*`, `json(b)_to_record*` and `hstore` families, `to_json`, `to_jsonb` and `row_to_json` together with a key extraction (`->`, `#>`, `jsonb_path*`, `json_extract_path*`, `json(b)_array_elements`, `jsonb_object_keys`; alone they stay allowed because their output is masked), and the catalogs `pg_stats`, `pg_statistic`, `pg_stat_statements`, `pg_stat_activity` and `pg_prepared_*`. Conversion error messages and a whole row cast to text remain (see A-06): the barrier is a database user without access to those columns |

The same scanner backs the editor's refusal of destructive statements on production, so that check benefits from the fix. A database account that cannot write is still the barrier that does not depend on Hyrax: with one, the attack of A-13 was refused by the server.

## Update (2026-12-02): application audit

Scope: a code review centred on the AI access (MCP), the surface added since the last review, data crossing into the webview, the write gates of the backend commands and the dependencies. Method: code reading, unit tests, `cargo audit`, `npm audit` and the SSH tunnel tests against a temporary loopback `sshd`. **It is not the full audit of stage 15**: there was no fuzzing and no hostile servers. Afterwards the fixes were run against disposable PostgreSQL 17 and MongoDB 7 containers (see "Verification against real servers" below).

| ID | Severity | Finding | Status |
|---|---|---|---|
| A-01 | High | The list of functions refused to the AI ignored quoted identifiers: `"set_config"(…)`, `"pg_read_file"(…)` or `"dblink"(…)` passed. With the `dblink` extension installed and a user allowed to use it, that opens another connection that is not read-only | **Fixed.** Quoted names are read too, and identifiers with Unicode escapes (`U&"…"`) are refused |
| A-02 | High | The list was short: `dblink_send_query` and other variants, advisory locks (they outlive the rolled back transaction), replication slot functions, large object writes, and functions that run SQL given as text (`query_to_xml`, `ts_stat`, `crosstab`), which skip every other check | **Fixed.** Whole families are refused by prefix, plus the individual functions |
| A-03 | High | A query that named a secret column in quotes (`SELECT "password" AS x`) was neither refused nor masked. In MongoDB the same happened with JSON escapes in a field name | **Fixed.** Quoted names and decoded JSON strings are checked. `$objectToArray`, which turns field names into values, is refused |
| A-04 | Medium | The AI uses one connection per database and two simultaneous requests could mix their transactions, so a query could run outside its `BEGIN READ ONLY` (the session default stayed read-only) | **Fixed.** One query at a time on that connection |
| A-05 | High | `cargo audit`: 9 vulnerabilities (`russh`, `url`, `cookie`, `crypto-bigint`, `rsa`, `curve25519-dalek`) | **Fixed.** `russh` 0.65, `url` 2.5.9 and updated lock file: 0 vulnerabilities. 7 warnings remain (unmaintained or yanked crates, and `glib`, only compiled on Linux). Server certificates are refused: only a pinned host key is trusted |
| A-06 | Medium | Masking goes by name: a whole row selected as one value (`SELECT u::text FROM users u`), columns renamed in the `FROM` clause, or a database error message that quotes a value can show a secret to the AI | **Open (limit of the design).** The protection is a database user without access to those columns |
| A-07 | Medium | The refused functions are a list: user defined or extension functions with side effects are not recognised | **Open (limit of the design).** Same remedy: a read-only database user |
| A-08 | Low | "Test" and the permission check use the saved password with the host typed in the form, so after changing the host the password goes to the new one | **Fixed (2026-12-10).** If the saved connection has another server, port, user or SSH hop than the form, the saved passwords are not loaded: the user must type them again (`load_form_secrets`) |
| A-09 | Low | CSV export writes cells as they are; a spreadsheet may read one that starts with `=`, `+`, `-` or `@` as a formula | **Open.** Changing it would alter the exported data |
| A-10 | Low | The file with the token of the local MCP channel relies on the permissions of the user folder | **Fixed (2026-12-10).** The file is created with mode 0600 on Unix (and corrected if it existed); on Windows the user folder is enough |

| A-11 | Low | The backend accepted an import into an updatable view, although only tables are documented (the interface disables the button on views) | **Fixed.** Refused in the backend |
| A-12 | Info | MongoDB 7 "creates" a collection that already exists without an error, so the backend reported it as created | **Fixed.** Checked before creating |

**Verification against real servers.** On PostgreSQL 17 it was confirmed that A-01 was real: with `dblink`, a call inside `BEGIN READ ONLY` inserted a row through its second connection. After the fix every bypass of A-01 to A-03 is refused and nothing is written; 25 simultaneous requests each ran inside its own read-only transaction; the MongoDB bypasses of A-03 do return the secret on the server and are refused by Hyrax. The read-only user script written by Hyrax produced a user with no write permissions that reads only the chosen schema. The integration tests passed, SSH tunnel with a loopback `sshd` included; the Redis and the PostgreSQL TLS tests were not run.

Also checked: no `innerHTML`, `dangerouslySetInnerHTML` or `eval` in the interface; the window keeps only the "save file" permission and the strict CSP; the MongoDB writing commands go through `mongo_gate`; `npm audit` reports 0 vulnerabilities.

## Controls that protect production

- New connections open **read-only**. Enabling write mode requires confirmation; on a connection marked as **production** you must type the database name, and the server checks it again.
- Write mode turns itself off after 10 minutes, on the server.
- Data changes are prepared on screen and applied **all together in one transaction** after reviewing the SQL. Each row is checked against its original value: if someone else changed it, nothing is applied. Tables with a primary key only.
- In the SQL editor: a warning before running `DELETE`/`UPDATE` without `WHERE`, `TRUNCATE` or `DROP`, and a "Test (ROLLBACK)" that runs and rolls back to see the effect without saving anything.
- Maximum time per query (60 s by default, 5 min cap in production), cancellation, and reads capped in memory.
- `EXPLAIN ANALYZE` (which runs the query) is only available in read-only mode.
- Minimal window permissions: only the "save file" dialog. No file system or network access from the UI (opening and saving scripts or data goes through Rust commands that open their own dialog).

## Residual risks and limits

1. **Read-only is a guardrail.** It is implemented with Postgres's `default_transaction_read_only` plus a statement filter. A knowledgeable user can find another way around it (for example, server-side functions). Do not use it as the only protection against someone who wants to write.
2. **The production confirmation depends on you marking the connection as production.** Hyrax cannot guess it.
3. **If you use `ssl=require`** (no verification), a man in the middle can impersonate the server.
4. **Query history** stays in plain text on your machine while it is enabled.
5. **Not tested** against a real production cluster, nor on Linux or macOS, nor with a signed installer. The end-to-end test used a disposable Postgres and a build with embedded resources, not an installer.
6. **The migration of an existing connection's password** into the system store was covered by automated tests, but not tried against a real server's credentials. After upgrading from PgDesk, open each saved connection and check that it connects.

## Recommendations for production

Create an account that cannot write; it is the only real barrier:

```sql
CREATE ROLE hyrax_ro LOGIN PASSWORD '...';
GRANT CONNECT ON DATABASE database_name TO hyrax_ro;
GRANT pg_read_all_data TO hyrax_ro;
ALTER ROLE hyrax_ro SET default_transaction_read_only = on;
ALTER ROLE hyrax_ro SET statement_timeout = '60s';
ALTER ROLE hyrax_ro SET idle_in_transaction_session_timeout = '30s';
```

(`pg_read_all_data` requires PostgreSQL 14 or later; on earlier versions grant `SELECT` per schema.)

- Connect with **"Encrypted and verify the certificate"** and, if the CA is your own, give its PEM file.
- Mark the connection as **production**.
- Use a different write account, short-lived, only when editing is needed.
- Prefer reaching the server over a VPN or tunnel; do not expose it to the Internet.

## Publishing the repository

- Reviewed: there are no passwords, server addresses or personal paths in the tracked files.
- Commits carry the name and email configured in git on the author's machine; if the email should not be public, change it before publishing (`git config user.email`, and rewrite history if there are already commits).
- License: MIT.
- `SECURITY.md` explains how to report problems; use the repository's private security advisories.

## How it was verified

- Backend (2026-11-11, after the rename and the tunnel): 44 unit tests and 22 integration tests. 20 of the integration tests were run against a disposable PostgreSQL 17.5 created with `initdb` in a temporary folder (the 2 TLS tests need a certificate), including the SSH tunnel test against a temporary local `sshd`: unknown fingerprint, changed fingerprint, unauthorized user key, unreachable target, successful connection and port closing when the session is dropped. There are also automated tests of the profile and password migration from PgDesk. Dependency scanning with `cargo audit` and `npm audit`.
- UI: 110 tests (with a mocked backend and of the pure logic: statements, parameters, plan, CSV/JSON, comparison, JOIN by FK, connection strings).
- Real application (2026-11-11), with an isolated configuration and WebView profile and the disposable database: Ctrl+N, foreign-key jumps both ways, structure and DDL, virtualized grid (exact, gap-free scrolling with 200 loaded rows), statement under the cursor, parameters, plan with ANALYZE, JOIN suggested by FK, find and replace, row view editing through to applying on the database, comparison, and the import and file commands through the real Tauri bridge (dry run, import, atomic rejection of a duplicate). The native open and save dialogs could not be automated: their path logic is covered by unit tests and the dialog itself was not seen on screen.
- Real application: credential migration, verified TLS connection, editing with real apply and check on the database, production confirmation, server rejection of attempts to bypass it, screenshots of both themes and CSP probes.
