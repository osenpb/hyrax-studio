// Los mensajes de error del backend (Rust) están escritos en español. En inglés se traducen aquí, con reglas
// que reconocen la plantilla del mensaje y conservan los datos variables (nombres, números, errores del servidor).
// `{}` marca un dato variable en la plantilla en español; `{1}`, `{2}`… lo recuperan en la traducción.
//
// Hay una prueba (backend.test.ts) que lee los fuentes de Rust y falla si aparece un mensaje sin traducción.

import { getLang } from "./index";

const RULES: [string, string][] = [
  // --- sesiones y conexiones ---
  ["La conexión se cerró. Vuelve a conectarte.", "The connection was closed. Connect again."],
  ["La conexión no está abierta.", "The connection is not open."],
  ["Solo se puede comparar entre conexiones del mismo motor.", "Comparisons only work between connections of the same engine."],
  ["La conexión de MongoDB no está abierta. Vuelve a conectarte.", "The MongoDB connection is not open. Connect again."],
  ["La conexión no es de MongoDB.", "The connection is not a MongoDB one."],
  ["Conexión no encontrada", "Connection not found"],
  ["profiles.json inválido: {}", "Invalid profiles.json: {1}"],
  [
    "No se pudo verificar que la contraseña quedó guardada en el almacén del sistema; el archivo de conexiones no se modificó.",
    "Could not verify that the password was saved in the system credential store; the connections file was not modified.",
  ],
  ["Para borrar todo hay que escribir BORRAR (o ERASE).", "To erase everything you must type ERASE (or BORRAR)."],
  [
    "No se borró todo; se conservaron las conexiones para poder reintentar. {}",
    "Not everything was erased; the connections were kept so you can retry. {1}",
  ],
  ["No se pudo borrar la copia antigua de PgDesk ({}): {}", "Could not delete the old PgDesk copy ({1}): {2}"],
  [
    "El explorador de MongoDB llega en la fase M1. Por ahora puedes crear la conexión y probarla.",
    "The MongoDB explorer arrives in phase M1. For now you can create the connection and test it.",
  ],
  [
    "Para eliminar una base de datos hay que habilitar antes la escritura en este servidor (botón de modo de cualquiera de sus bases).",
    "To drop a database you must first enable writing on this server (the mode button of any of its databases).",
  ],
  // --- Redis ---
  ["La conexión de Redis se abre con su propio explorador de claves.", "A Redis connection is opened with its own key browser."],
  ["La conexión de Redis no está abierta. Vuelve a conectarte.", "The Redis connection is not open. Connect again."],
  ["La conexión no es de Redis.", "The connection is not a Redis one."],
  [
    "En producción hay que escribir la dirección del servidor ({}) para habilitar la escritura.",
    "In production you must type the server address ({1}) to enable writing.",
  ],
  ["Tipo de clave no válido.", "Invalid key type."],
  ["El cursor no es válido.", "The cursor is not valid."],
  ["El patrón es demasiado largo (máximo {} caracteres).", "The pattern is too long (at most {1} characters)."],
  ["La clave ya no existe o no tenía caducidad.", "The key no longer exists or had no expiry."],
  ["La clave ya no existe.", "The key no longer exists."],
  ["La posición no es válida.", "The position is not valid."],
  ["El id del stream no es válido.", "The stream id is not valid."],
  ["El número de base no es válido.", "The database number is not valid."],
  ["Redis rechazó el usuario o la contraseña.", "Redis rejected the user or password."],
  ["Redis no permite esta operación a este usuario (ACL): {}", "Redis does not allow this operation to this user (ACL): {1}"],
  ["Redis tardó demasiado en responder.", "Redis took too long to answer."],
  [
    "No se pudo conectar con Redis: conexión rechazada. Revisa el host y el puerto.",
    "Could not connect to Redis: connection refused. Check the host and the port.",
  ],
  ["No se pudo hablar con Redis: {}", "Could not talk to Redis: {1}"],
  ["Error de Redis: {}", "Redis error: {1}"],
  ["El JSON no es válido: {}", "The JSON is not valid: {1}"],
  ["El valor debe ser un número finito.", "The value must be a finite number."],
  ["La marca de tiempo no puede ser negativa.", "The timestamp cannot be negative."],
  ["La clave no es de tipo {} (es {}).", "The key is not of type {1} (it is {2})."],
  ["La consulta debe tener entre 1 y {} caracteres.", "The query must be between 1 and {1} characters."],
  ["Indica entre 1 y {} miembros.", "Give between 1 and {1} members."],
  [
    "El cliente ya no está conectado.",
    "The client is no longer connected.",
  ],
  [
    "Ese cliente es Hyrax Studio: no se cierra desde aquí.",
    "That client is Hyrax Studio: it cannot be closed from here.",
  ],
  [
    "Escribe un patrón (por ejemplo user:*).",
    "Type a pattern (for example user:*).",
  ],
  [
    "El patrón debe incluir al menos un carácter fijo: con solo comodines borraría toda la base.",
    "The pattern must include at least one fixed character: with wildcards only it would delete the whole database.",
  ],
  [
    "No hay claves que borrar.",
    "There are no keys to delete.",
  ],
  [
    "Son demasiadas claves: se borran como mucho {} por confirmación. Afina el patrón.",
    "Too many keys: at most {1} are deleted per confirmation. Narrow the pattern.",
  ],
  [
    "En producción hay que escribir «{}» para borrar.",
    "In production you must type “{1}” to delete.",
  ],
  [
    "Las claves que coinciden cambiaron desde la vista previa: vuelve a mirarla antes de borrar.",
    "The matching keys changed since the preview: look at it again before deleting.",
  ],
  [
    "Redis no tiene ayuda para «{}».",
    "Redis has no help for “{1}”.",
  ],
  [
    "se llegó al tope de mensajes",
    "the message limit was reached",
  ],
  [
    "se llegó al tope de contenido",
    "the content limit was reached",
  ],
  [
    "Un nombre de canal o patrón es demasiado largo (máximo {} caracteres).",
    "A channel or pattern name is too long (at most {1} characters).",
  ],
  [
    "Demasiados canales o patrones (máximo {}).",
    "Too many channels or patterns (at most {1}).",
  ],
  [
    "Indica al menos un canal o un patrón.",
    "Give at least one channel or pattern.",
  ],
  [
    "Ya hay {} suscripciones activas: detén alguna.",
    "There are already {1} active subscriptions: stop one.",
  ],
  [
    "Redis cerró la conexión",
    "Redis closed the connection",
  ],
  [
    "se acabó el tiempo de la suscripción",
    "the subscription time ran out",
  ],
  [
    "La suscripción ya no existe.",
    "The subscription no longer exists.",
  ],
  [
    "El nombre del canal no es válido.",
    "The channel name is not valid.",
  ],
  [
    "El mensaje es demasiado grande (máximo {} KB).",
    "The message is too large (at most {1} KB).",
  ],
  [
    "detenida",
    "stopped",
  ],
  [
    "la puntuación no es válida",
    "the score is not valid",
  ],
  [
    "El tipo «{}» no se puede exportar.",
    "The type “{1}” cannot be exported.",
  ],
  [
    "tiene {} elementos (máximo {})",
    "it has {1} elements (at most {2})",
  ],
  [
    "el archivo llegó al tope de tamaño",
    "the file reached the size limit",
  ],
  [
    "El archivo es demasiado grande (máximo 64 MB).",
    "The file is too large (at most 64 MB).",
  ],
  [
    "El archivo no es una exportación de Hyrax: {}",
    "The file is not a Hyrax export: {1}",
  ],
  [
    "El archivo no es una exportación de claves de Redis de Hyrax.",
    "The file is not a Hyrax Redis key export.",
  ],
  [
    "La versión {} del formato no está soportada (se esperaba la {}).",
    "Format version {1} is not supported (version {2} was expected).",
  ],
  [
    "El archivo tiene {} claves; se importan como mucho {} de una vez.",
    "The file has {1} keys; at most {2} are imported at once.",
  ],
  [
    "el nombre de la clave está vacío",
    "the key name is empty",
  ],
  [
    "el nombre de la clave es demasiado largo",
    "the key name is too long",
  ],
  [
    "la caducidad no es válida (debe ser mayor que 0)",
    "the expiry is not valid (it must be greater than 0)",
  ],
  [
    "la colección está vacía (Redis no guarda colecciones vacías)",
    "the collection is empty (Redis does not keep empty collections)",
  ],
  [
    "el id de entrada «{}» no es válido",
    "the entry id “{1}” is not valid",
  ],
  [
    "la entrada {} no tiene campos",
    "entry {1} has no fields",
  ],
  [
    "No hay claves válidas que importar.",
    "There are no valid keys to import.",
  ],
  [
    "En producción hay que escribir «{}» para importar.",
    "In production you must type “{1}” to import.",
  ],
  [
    "El nombre del grupo debe tener entre 1 y 256 caracteres.",
    "The group name must be between 1 and 256 characters.",
  ],
  [
    "Indica entre 1 y {} ids para confirmar.",
    "Give between 1 and {1} ids to acknowledge.",
  ],
  [
    "Esta conexión usa un túnel SSH: se abre al conectar.",
    "This connection uses an SSH tunnel: it is opened when connecting.",
  ],
  [
    "Con un túnel SSH no se puede verificar el certificado TLS del servidor (se conecta a un puerto local). El túnel ya cifra y autentica el trayecto: elige «Desactivado» o «Cifrado sin verificar».",
    "With an SSH tunnel the server TLS certificate cannot be verified (it connects to a local port). The tunnel already encrypts and authenticates the path: choose “Disabled” or “Encrypted without verifying”.",
  ],
  [
    "Para TLS mutuo hacen falta el certificado y la clave del cliente (los dos).",
    "Mutual TLS needs both the client certificate and the client key.",
  ],
  [
    "No se pudo leer el certificado del cliente ({}).",
    "Could not read the client certificate ({1}).",
  ],
  [
    "No se pudo leer la clave del cliente ({}).",
    "Could not read the client key ({1}).",
  ],
  [
    "El certificado de la CA no es un archivo PEM válido ({}).",
    "The CA certificate is not a valid PEM file ({1}).",
  ],
  [
    "El certificado del cliente no es un archivo PEM válido ({}).",
    "The client certificate is not a valid PEM file ({1}).",
  ],
  [
    "La clave del cliente no es un archivo PEM válido ({}).",
    "The client key is not a valid PEM file ({1}).",
  ],
  [
    "El servidor exige un certificado de cliente (TLS mutuo): indica el certificado y la clave del cliente.",
    "The server requires a client certificate (mutual TLS): give the client certificate and key.",
  ],
  [
    "El servidor rechazó el certificado del cliente. ({})",
    "The server rejected the client certificate. ({1})",
  ],
  [
    "El certificado TLS del servidor no es de confianza: la CA que lo firmó no es de confianza: indica el certificado de la CA, o usa «Cifrado sin verificar» si es una red de confianza. ({})",
    "The server TLS certificate is not trusted: the CA that signed it is not trusted: give the CA certificate, or use “Encrypted without verifying” on a trusted network. ({1})",
  ],
  [
    "El certificado TLS del servidor no es de confianza: no es válido para el nombre con el que te conectas (usa el nombre que figura en el certificado). ({})",
    "The server TLS certificate is not trusted: it is not valid for the name you connect with (use the name in the certificate). ({1})",
  ],
  [
    "El certificado TLS del servidor no es de confianza: está caducado. ({})",
    "The server TLS certificate is not trusted: it has expired. ({1})",
  ],
  [
    "El certificado TLS del servidor no es de confianza: todavía no es válido (revisa la fecha del equipo). ({})",
    "The server TLS certificate is not trusted: it is not valid yet (check the computer date). ({1})",
  ],
  [
    "El certificado TLS del servidor no es de confianza: no se pudo verificar. ({})",
    "The server TLS certificate is not trusted: it could not be verified. ({1})",
  ],
  ["Error de Redis", "Redis error"],
  ["El túnel SSH para Redis todavía no está disponible.", "The SSH tunnel for Redis is not available yet."],
  ["El host de Redis no es válido.", "The Redis host is not valid."],
  ["El puerto de Redis no es válido.", "The Redis port is not valid."],
  ["Falta el nombre de la clave.", "The key name is missing."],
  ["El nombre de la clave es demasiado largo (máximo {} bytes).", "The key name is too long (at most {1} bytes)."],
  ["El valor es demasiado grande (máximo {} KB).", "The value is too big (at most {1} KB)."],
  ["El id de la entrada no es válido.", "The entry id is not valid."],
  ["Una caducidad de 0 segundos borraría la clave: usa Eliminar.", "An expiry of 0 seconds would delete the key: use Delete."],
  ["La caducidad es demasiado larga.", "The expiry is too long."],
  ["La puntuación debe ser un número finito.", "The score must be a finite number."],
  ["Una entrada necesita al menos un campo.", "An entry needs at least one field."],
  ["Demasiados campos (máximo {}).", "Too many fields (at most {1})."],
  [
    "La clave ya existe y es de tipo {}: elimínala antes de crearla como texto.",
    "The key already exists and is of type {1}: delete it before creating it as text.",
  ],
  ["El nombre nuevo es igual al actual.", "The new name is the same as the current one."],
  ["Falta el nombre del campo o del miembro.", "The field or member name is missing."],
  ["La puntuación debe ser un número.", "The score must be a number."],
  ["La clave ya existe: elige otro nombre.", "The key already exists: choose another name."],
  ["Ya existe una clave con ese nombre.", "A key with that name already exists."],
  ["El hexadecimal debe tener un número par de dígitos.", "The hexadecimal must have an even number of digits."],
  ["«{}» no es hexadecimal.", "“{1}” is not hexadecimal."],
  // consola de Redis
  ["Hay unas comillas sin cerrar.", "There are quotes that are not closed."],
  ["Después de unas comillas tiene que haber un espacio.", "After a quote there must be a space."],
  ["Demasiados argumentos (máximo {}).", "Too many arguments (at most {1})."],
  ["Escribe una orden.", "Type a command."],
  ["El nombre de la orden no es válido.", "The command name is not valid."],
  ["… ({} más)", "… ({1} more)"],
  ["{} no se puede ejecutar desde la consola: ", "{1} cannot be run from the console: "],
  [
    "{} no es una orden de lectura: la sesión está en modo solo lectura. Habilita la escritura para ejecutarla.",
    "{1} is not a read command: the session is read-only. Enable writing to run it.",
  ],
  ["la orden está vacía", "the command is empty"],
  ["borra todas las bases", "it deletes every database"],
  ["borra toda la base", "it deletes the whole database"],
  ["apaga el servidor", "it shuts the server down"],
  ["es una orden de depuración del servidor", "it is a server debugging command"],
  ["cambia o lee la configuración del servidor", "it changes or reads the server configuration"],
  ["recorre todo el espacio de claves y bloquea el servidor; usa SCAN", "it walks the whole keyspace and blocks the server; use SCAN"],
  ["bloquea el servidor mientras escribe en disco", "it blocks the server while it writes to disk"],
  ["escribe en el disco del servidor", "it writes to the server's disk"],
  ["cambia la replicación", "it changes replication"],
  ["ejecuta código en el servidor", "it runs code on the server"],
  ["gestiona código del servidor", "it manages server code"],
  ["carga código nativo en el servidor", "it loads native code into the server"],
  ["cambia los usuarios del servidor", "it changes the server users"],
  ["administra el clúster", "it administers the cluster"],
  ["deja la conexión en un modo continuo", "it leaves the connection in a continuous mode"],
  ["cambia la base de la conexión: elige la base en el árbol", "it changes the connection's database: choose the database in the tree"],
  ["mueve la clave a otra base", "it moves the key to another database"],
  ["puede escribir en otra base", "it can write to another database"],
  ["las transacciones no se pueden mantener entre órdenes de la consola", "transactions cannot be kept between console commands"],
  ["la sesión ya está autenticada", "the session is already authenticated"],
  ["cambia el protocolo de la conexión", "it changes the connection protocol"],
  ["reinicia la conexión", "it resets the connection"],
  ["cierra la conexión", "it closes the connection"],
  ["deja la conexión esperando mensajes", "it leaves the connection waiting for messages"],
  ["bloquea la conexión esperando datos", "it blocks the connection waiting for data"],
  ["bloquea la conexión esperando réplicas", "it blocks the connection waiting for replicas"],
  ["BLOCK deja la conexión esperando datos", "BLOCK leaves the connection waiting for data"],
  ["inicia una replicación", "it starts a replication"],
  ["es una orden de diagnóstico del servidor", "it is a server diagnostics command"],
  // --- SQLite ---
  ["Esta herramienta todavía no está disponible para SQLite.", "This tool is not available for SQLite yet."],
  ["La sesión está en modo solo lectura. Habilita la escritura para hacer cambios.", "The session is read-only. Enable writing to make changes."],
  [
    "SQLite: esta sentencia no está permitida en Hyrax (ATTACH, DETACH o cambiar el modo de solo lectura).",
    "SQLite: this statement is not allowed in Hyrax (ATTACH, DETACH or changing the read-only mode).",
  ],
  ["El archivo no es una base de datos SQLite válida (o está cifrado).", "The file is not a valid SQLite database (or it is encrypted)."],
  ["Error de SQLite: {}", "SQLite error: {1}"],
  ["Elige el archivo de la base de datos SQLite.", "Choose the SQLite database file."],
  ["La ruta contiene un carácter no válido.", "The path contains an invalid character."],
  ["La ruta del archivo SQLite debe ser absoluta.", "The SQLite file path must be absolute."],
  ["La ruta es una carpeta, no un archivo SQLite.", "The path is a folder, not a SQLite file."],
  ["El archivo SQLite no existe. Hyrax no crea bases de datos nuevas.", "The SQLite file does not exist. Hyrax does not create new databases."],
  ["La tarea de SQLite terminó de forma inesperada: {}", "The SQLite task ended unexpectedly: {1}"],
  [
    "El archivo es de solo lectura en el disco: no se puede habilitar la escritura.",
    "The file is read-only on disk: writing cannot be enabled.",
  ],
  ["VACUUM INTO escribe un archivo nuevo y no está permitido en Hyrax. Usa Exportar.", "VACUUM INTO writes a new file and is not allowed in Hyrax. Use Export."],
  ['SQLite solo tiene el esquema "{}".', 'SQLite only has the "{1}" schema.'],
  ["Este objeto no tiene definición propia (lo crea SQLite automáticamente).", "This object has no definition of its own (SQLite creates it automatically)."],
  ["El objeto no existe.", "The object does not exist."],
  ["No se importó ninguna fila.", "No rows were imported."],
  ["Solo se pueden editar tablas, no vistas.", "Only tables can be edited, not views."],
  ['La columna "{}" es BLOB: Hyrax no edita contenido binario.', 'The column "{1}" is a BLOB: Hyrax does not edit binary content.'],
  // --- saltos SSH ---
  ["Se admiten como máximo {} saltos SSH.", "At most {1} SSH jumps are allowed."],
  ["Salto SSH {}: ", "SSH jump {1}: "],
  [
    "El servidor SSH anterior no pudo reenviar hacia {}:{}: {}. Revisa el host y el puerto, y que AllowTcpForwarding esté permitido.",
    "The previous SSH server could not forward to {1}:{2}: {3}. Check the host and port, and that AllowTcpForwarding is allowed.",
  ],
  [
    "Tiempo agotado al pedir al servidor SSH anterior el reenvío hacia {}:{}.",
    "Timed out asking the previous SSH server to forward to {1}:{2}.",
  ],
  // --- agente SSH ---
  [
    "No se encontró un agente SSH en ejecución (ni el servicio ssh-agent de OpenSSH ni Pageant). Inicia uno y carga tu clave con ssh-add.",
    "No running SSH agent was found (neither the OpenSSH ssh-agent service nor Pageant). Start one and load your key with ssh-add.",
  ],
  ["El agente SSH no respondió a la lista de identidades.", "The SSH agent did not answer the identity list."],
  ["El agente SSH no tiene claves cargadas. Cárgala con ssh-add.", "The SSH agent has no keys loaded. Load one with ssh-add."],
  ["El agente SSH solo tiene certificados, que Hyrax todavía no admite.", "The SSH agent only has certificates, which Hyrax does not support yet."],
  [
    "El agente SSH no tiene ninguna identidad con la huella o el comentario «{}».",
    "The SSH agent has no identity with the fingerprint or comment “{1}”.",
  ],
  ["Error SSH al autenticar con el agente: {}", "SSH error while authenticating with the agent: {1}"],
  // --- importar conexiones ---
  ["El archivo no es un JSON válido.", "The file is not valid JSON."],
  [
    "El archivo no es una exportación de DBeaver (data-sources.json) ni de pgAdmin (servers.json).",
    "The file is not an export from DBeaver (data-sources.json) or pgAdmin (servers.json).",
  ],
  // --- guardado de imágenes ---
  ["Formato de imagen no válido.", "Invalid image format."],
  ["La imagen no es válida.", "The image is not valid."],
  ["La imagen es demasiado grande para guardarla.", "The image is too large to save."],
  // --- carpeta de scripts ---
  ["El nombre del script no es válido.", "The script name is not valid."],
  ["Ya existe un script con ese nombre.", "A script with that name already exists."],
  ["El script no existe.", "The script does not exist."],
  ["El script pesa {} MB y el máximo es {} MB.", "The script weighs {1} MB and the maximum is {2} MB."],
  ["Todavía no hay una carpeta de scripts. Elige una.", "There is no scripts folder yet. Choose one."],
  ["No se pudo guardar la carpeta de scripts: {}", "Could not save the scripts folder: {1}"],
  ["No se pudo leer la carpeta de scripts: {}", "Could not read the scripts folder: {1}"],
  ["No se pudo borrar el script: {}", "Could not delete the script: {1}"],
  // --- comparación de tablas ---
  ["La tabla {}.{} no existe o no tiene columnas visibles.", "Table {1}.{2} does not exist or has no visible columns."],
  ["Elige al menos una columna clave para emparejar las filas.", "Choose at least one key column to match the rows."],
  ["La columna clave «{}» no existe en las dos tablas.", "The key column “{1}” does not exist in both tables."],
  ["Una columna clave tiene valores NULL: no sirve para emparejar filas.", "A key column has NULL values: it cannot be used to match rows."],
  ["Las filas no llegaron ordenadas por la clave; no se puede comparar.", "The rows did not arrive ordered by the key; they cannot be compared."],
  // --- MongoDB: escritura ---
  ["La conexión de MongoDB está en solo lectura. Habilita la escritura para cambiar datos.", "The MongoDB connection is read-only. Enable writing to change data."],
  ["Sin filtro se borra toda la colección: escribe su nombre para confirmar.", "Without a filter the whole collection is deleted: type its name to confirm."],
  ["Sin filtro se modifica toda la colección: escribe su nombre para confirmar.", "Without a filter the whole collection is modified: type its name to confirm."],
  ["Escribe el nombre de la colección para confirmar.", "Type the collection name to confirm."],
  ["Escribe el nombre de la base de datos para confirmar.", "Type the database name to confirm."],
  ["{} está vacío.", "{1} is empty."],
  ["No hay documentos que insertar.", "There are no documents to insert."],
  ["Se pueden insertar como máximo {} documentos a la vez.", "At most {1} documents can be inserted at once."],
  ["El documento original no tiene _id.", "The original document has no _id."],
  ["No se puede cambiar el _id de un documento.", "A document's _id cannot be changed."],
  ["El documento cambió o ya no existe (otra persona lo modificó). Actualiza la lista y repite el cambio.", "The document changed or no longer exists (someone else modified it). Refresh the list and repeat the change."],
  ["El documento no tiene cambios.", "The document has no changes."],
  ["El documento cambió o ya no existe. Actualiza la lista.", "The document changed or no longer exists. Refresh the list."],
  ["Ahora coinciden {} documentos y la vista previa mostraba {}. Vuelve a previsualizar.", "{1} documents match now and the preview showed {2}. Preview again."],
  ["La actualización está vacía. Usa operadores como {}", "The update is empty. Use operators such as {1}"],
  ["La actualización debe usar solo operadores ($set, $inc…); «{}» no lo es.", "The update must use only operators ($set, $inc…); “{1}” is not one."],
  ["La base «{}» es del sistema y no se puede eliminar desde Hyrax.", "The database “{1}” is a system one and cannot be dropped from Hyrax."],
  ["El índice necesita al menos un campo.", "The index needs at least one field."],
  ["El campo «{}» debe ser 1, -1, \"text\", \"2dsphere\", \"2d\" o \"hashed\".", "The field “{1}” must be 1, -1, \"text\", \"2dsphere\", \"2d\" or \"hashed\"."],
  ["El tiempo de vida (TTL) no puede ser negativo.", "The time to live (TTL) cannot be negative."],
  ["El nombre del índice no es válido.", "The index name is not valid."],
  ["El índice _id no se puede eliminar.", "The _id index cannot be dropped."],
  ["El CSV tiene unas comillas sin cerrar.", "The CSV has an unclosed quote."],
  ["La línea {}", "Line {1}"],
  ["El archivo tiene más de {} documentos.", "The file has more than {1} documents."],
  ["El JSON debe ser un objeto o un arreglo de objetos.", "The JSON must be an object or an array of objects."],
  ["El elemento {} no es un objeto.", "Element {1} is not an object."],
  ["El CSV está vacío.", "The CSV is empty."],
  ["El encabezado «{}» no es un nombre de campo válido.", "The header “{1}” is not a valid field name."],
  ["El encabezado «{}» está repetido.", "The header “{1}” is repeated."],
  ["El registro {} tiene {} columnas y el encabezado {}.", "Record {1} has {2} columns and the header {3}."],
  ["El archivo no tiene documentos.", "The file has no documents."],
  ["El documento {}", "Document {1}"],
  ["El elemento {}", "Element {1}"],
  ["El documento original", "The original document"],
  ["El documento nuevo", "The new document"],
  ["La actualización", "The update"],
  ["Las claves del índice", "The index keys"],
  // --- almacén de credenciales ---
  ["No se pudo acceder al almacén de credenciales del sistema: {}", "Could not access the system credential store: {1}"],
  ["No se pudo guardar la contraseña en el almacén del sistema: {}", "Could not save the password in the system store: {1}"],
  ["No se pudo leer la contraseña del almacén del sistema: {}", "Could not read the password from the system store: {1}"],
  ["No se pudo borrar una contraseña antigua del almacén del sistema: {}", "Could not delete an old password from the system store: {1}"],
  ["No se pudo borrar la contraseña del almacén del sistema: {}", "Could not delete the password from the system store: {1}"],
  // --- consultas, sesión y modo ---
  ["Tiempo de espera agotado: la consulta superó el límite configurado.", "Timeout: the query exceeded the configured limit."],
  ["Consulta cancelada.", "Query cancelled."],
  [
    "\nHyrax: esta sesión está en modo solo lectura. Desactívalo desde la barra del editor SQL para escribir.",
    "\nHyrax: this session is in read-only mode. Turn it off from the SQL editor bar to write.",
  ],
  ["El filtro contiene un carácter no válido.", "The filter contains an invalid character."],
  ["No se pudo leer el certificado de la CA ({}): {}", "Could not read the CA certificate ({1}): {2}"],
  ["No se pudo leer el certificado de la CA ({}).", "Could not read the CA certificate ({1})."],
  ["El certificado de la CA no es un PEM válido: {}", "The CA certificate is not a valid PEM: {1}"],
  [
    "Esta es una conexión de producción: para habilitar la escritura hay que confirmar escribiendo el nombre de la base de datos ({}).",
    "This is a production connection: to enable writing you must confirm by typing the database name ({1}).",
  ],
  [
    "La sesión está en modo solo lectura: no se permite cambiar el modo de transacción desde SQL. Usa el botón de modo del editor.",
    "The session is read-only: changing the transaction mode from SQL is not allowed. Use the editor's mode button.",
  ],
  [
    "El ensayo con ROLLBACK no admite sentencias de control de transacción ({}). Quítalas o ejecuta la consulta normalmente.",
    "The ROLLBACK dry run does not accept transaction control statements ({1}). Remove them or run the query normally.",
  ],
  // --- transacción manual ---
  [
    "La transacción se cerró (por inactividad o por perder la conexión): no se guardó nada.",
    "The transaction was closed (inactivity or a lost connection): nothing was saved.",
  ],
  [
    "La transacción tenía un error y no se pudo confirmar: se revirtió y no se guardó nada.",
    "The transaction had an error and could not be committed: it was rolled back and nothing was saved.",
  ],
  [
    "En una transacción manual no se escriben sentencias de control ({}): usa los botones Confirmar cambios o Revertir.",
    "Control statements are not typed inside a manual transaction ({1}): use the Commit or Roll back buttons.",
  ],
  [
    "La sesión está en solo lectura: habilita la escritura para usar la transacción, o revierte.",
    "The session is read-only: enable writing to use the transaction, or roll back.",
  ],
  ["La transacción ya no está abierta: no se confirmó nada.", "The transaction is no longer open: nothing was committed."],
  // --- eliminar ---
  ["Para eliminarlo hay que escribir su nombre exacto ({}).", "To drop it you must type its exact name ({1})."],
  // --- acceso para IA (MCP) ---
  ["No se pudo escribir la auditoría: {}", "Could not write the audit log: {1}"],
  ["Petición no válida.", "Invalid request."],
  ["Token no válido.", "Invalid token."],
  ["Demasiadas peticiones por minuto. Espera un momento.", "Too many requests per minute. Wait a moment."],
  [
    "La respuesta supera el límite de tamaño. Pide menos filas o menos columnas.",
    "The answer is over the size limit. Ask for fewer rows or fewer columns.",
  ],
  ["La petición es demasiado grande.", "The request is too large."],
  ["No se pudo crear el token: {}", "Could not create the token: {1}"],
  ["No se pudo abrir el canal local: {}", "Could not open the local channel: {1}"],
  ["No se pudo escribir el archivo del canal: {}", "Could not write the channel file: {1}"],
  [
    "Esta conexión es de un motor que todavía no admite acceso para la IA (por ahora PostgreSQL, MongoDB y Redis).",
    "This connection uses an engine that does not support AI access yet (for now PostgreSQL, MongoDB and Redis only).",
  ],
  ["La consulta está vacía.", "The query is empty."],
  ["Solo se admite una sentencia por consulta.", "Only one statement per query is allowed."],
  [
    "Solo se admiten consultas de lectura (SELECT, WITH, VALUES, TABLE, SHOW o EXPLAIN).",
    "Only read queries are allowed (SELECT, WITH, VALUES, TABLE, SHOW or EXPLAIN).",
  ],
  ["La función {} no está permitida en las consultas de la IA.", "The function {1} is not allowed in AI queries."],
  [
    "La función {} no está permitida junto a to_json, to_jsonb o row_to_json en las consultas de la IA.",
    "The function {1} is not allowed together with to_json, to_jsonb or row_to_json in AI queries.",
  ],
  [
    "Los operadores -> y #> no están permitidos junto a to_json, to_jsonb o row_to_json en las consultas de la IA.",
    "The operators -> and #> are not allowed together with to_json, to_jsonb or row_to_json in AI queries.",
  ],
  ["El número de base debe estar entre 0 y {}.", "The database number must be between 0 and {1}."],
  [
    "La cuenta no puede leer INFO: solo se cuenta la base por omisión. Pide una base con el argumento database.",
    "The account cannot read INFO: only the default database is counted. Ask for another one with the database argument.",
  ],
  [
    "Cambiaste el servidor, el puerto o el usuario: por seguridad la contraseña guardada no se envía al destino nuevo. Escríbela de nuevo (y la del túnel SSH, si usas uno) o guarda primero la conexión.",
    "You changed the server, port or user: for safety the saved password is not sent to the new target. Type it again (and the SSH tunnel one, if you use a tunnel) or save the connection first.",
  ],
  ["Los identificadores con escapes Unicode (prefijo U&) no están permitidos en las consultas de la IA.", "Identifiers with Unicode escapes (U& prefix) are not allowed in AI queries."],
  ["$objectToArray no está permitido en las consultas de la IA: esconde los nombres de los campos que se enmascaran.", "$objectToArray is not allowed in AI queries: it hides the names of the fields that are masked."],
  ["No se pudo abrir la conexión de la IA con esa base de datos.", "Could not open the AI connection to that database."],
  ["Falta el argumento «{}».", "The argument \"{1}\" is missing."],
  ["Esa herramienta no es para el motor de esa conexión.", "That tool is not for the engine of that connection."],
  [
    "La consulta menciona «{}», que parece un dato sensible: la IA no puede consultarlo.",
    "The query mentions \"{1}\", which looks like sensitive data: the AI cannot query it.",
  ],
  [
    "EXPLAIN ANALYZE ejecuta la consulta: no está permitido. Usa explain sin ANALYZE.",
    "EXPLAIN ANALYZE runs the query: it is not allowed. Use explain without ANALYZE.",
  ],
  ["Herramienta desconocida.", "Unknown tool."],
  [
    "El alias debe tener entre 1 y {} caracteres y ningún carácter de control.",
    "The alias must be 1 to {1} characters long with no control characters.",
  ],
  ["La duración del acceso debe ser de 30 minutos, 1 hora o 4 horas.", "The access must last 30 minutes, 1 hour or 4 hours."],
  [
    "Esta es una conexión de producción: para dar acceso a la IA hay que escribir el nombre de la conexión ({}).",
    "This is a production connection: to give the AI access you must type the connection name ({1}).",
  ],
  ["Ya hay otra conexión con acceso que usa ese alias. Elige otro.", "Another connection with access already uses that alias. Pick another."],
  ["Esa conexión no tiene acceso para la IA activo.", "That connection has no active AI access."],
  ["En producción no se pueden mostrar datos sensibles a la IA.", "Sensitive data cannot be shown to the AI in production."],
  ["Para mostrar datos sensibles hace falta acceso a los datos.", "Showing sensitive data requires access to the data."],
  [
    "Esta cuenta puede escribir en producción: para dar acceso a los datos a la IA hay que confirmarlo.",
    "This account can write in production: giving the AI access to the data has to be confirmed.",
  ],
  ["No se pudieron comprobar los permisos del usuario de la base.", "The permissions of the database user could not be checked."],
  ["Esa conexión solo permite ver la estructura, no los datos.", "That connection only allows viewing the structure, not the data."],
  [
    "Demasiadas consultas por minuto en esa conexión. Espera un momento.",
    "Too many queries per minute on that connection. Wait a moment.",
  ],
  [
    "Esta conexión está marcada como producción: el editor no ejecuta sentencias destructivas ({}). Hazlo desde una conexión que no sea de producción.",
    "This connection is marked as production: the editor does not run destructive statements ({1}). Do it from a connection that is not production.",
  ],
  [
    "Esta conexión está marcada como producción: aquí no se pueden eliminar objetos ni borrar datos en bloque. Hazlo desde una conexión que no sea de producción.",
    "This connection is marked as production: objects cannot be dropped and data cannot be deleted in bulk here. Do it from a connection that is not production.",
  ],
  ["Falta el nombre del objeto.", "The object name is missing."],
  ["Los objetos del sistema no se pueden eliminar.", "System objects cannot be dropped."],
  ["Tipo de objeto no válido.", "Invalid object type."],
  ["Falta el nombre de la base de datos.", "The database name is missing."],
  [
    "El nombre de la base de datos debe tener entre 1 y 63 bytes y no puede contener caracteres nulos.",
    "The database name must be between 1 and 63 bytes and cannot contain null characters.",
  ],
  [
    "Para crear una base de datos hay que habilitar antes la escritura en este servidor (botón de modo de cualquiera de sus bases).",
    "To create a database you must first enable writing on this server (the mode button of any of its databases).",
  ],
  ["Las bases plantilla no se pueden eliminar.", "Template databases cannot be dropped."],
  ["La sesión está en modo solo lectura. Habilita la escritura para eliminar.", "The session is read-only. Enable writing to drop."],
  [
    "\nHyrax: otra sesión tiene bloqueado el objeto; inténtalo de nuevo cuando termine.",
    "\nHyrax: another session has the object locked; try again when it finishes.",
  ],
  ["No se pudo confirmar la transacción: {}", "Could not commit the transaction: {1}"],
  [
    "\nHyrax: hay otras conexiones abiertas a esa base (de otras aplicaciones o personas). Ciérralas o marca «Forzar» para desconectarlas.",
    "\nHyrax: there are other open connections to that database (from other applications or people). Close them or check “Force” to disconnect them.",
  ],
  // --- edición de datos ---
  ["Un valor contiene un carácter nulo (NUL), que la base de datos no admite.", "A value contains a null character (NUL), which the database does not support."],
  ['La columna "{}" no existe en la tabla.', 'The column "{1}" does not exist in the table.'],
  ["La clave primaria de la fila no coincide con la de la tabla.", "The row's primary key does not match the table's."],
  ["Demasiados cambios a la vez ({}); el máximo es {}.", "Too many changes at once ({1}); the maximum is {2}."],
  ["La tabla no tiene clave primaria: no se puede editar de forma segura.", "The table has no primary key: it cannot be edited safely."],
  ["Una actualización no cambia ninguna columna.", "An update changes no column."],
  ['No se puede modificar la columna de clave primaria "{}".', 'The primary key column "{1}" cannot be modified.'],
  ['Falta el valor original de "{}" para comprobar cambios concurrentes.', 'The original value of "{1}" is missing to check for concurrent changes.'],
  [
    "La fila ya no existe o cambió desde que se cargó (otra persona la modificó). Actualiza la tabla y repite el cambio.",
    "The row no longer exists or changed since it was loaded (someone else modified it). Refresh the table and repeat the change.",
  ],
  ["La fila ya no existe. Actualiza la tabla.", "The row no longer exists. Refresh the table."],
  ["Las tablas del sistema no se pueden editar.", "System tables cannot be edited."],
  ["La tabla no existe.", "The table does not exist."],
  ["Solo se pueden editar tablas y vistas actualizables, no tablas foráneas ni otros objetos.", "Only tables and updatable views can be edited, not foreign tables or other objects."],
  [
    "La vista no se puede editar: debe ser actualizable de forma automática (una sola tabla, sin agrupar) y mostrar la clave primaria de su tabla base.",
    "The view cannot be edited: it must be automatically updatable (a single table, no grouping) and show the primary key of its base table.",
  ],
  ["La sesión está en modo solo lectura. Habilita la escritura para aplicar cambios.", "The session is read-only. Enable writing to apply changes."],
  ["Cambio {} de {}: {} No se aplicó ningún cambio.", "Change {1} of {2}: {3} No change was applied."],
  ["Cambio {} de {}: {}\nNo se aplicó ningún cambio.", "Change {1} of {2}: {3}\nNo change was applied."],
  // --- exportar ---
  ["No se pudo escribir el archivo: {}", "Could not write the file: {1}"],
  ["La ruta de exportación debe ser absoluta.", "The export path must be absolute."],
  ["El archivo de destino debe terminar en .{}.", "The destination file must end in .{1}."],
  ["La ruta de destino es una carpeta, no un archivo.", "The destination path is a folder, not a file."],
  ["La carpeta de destino no existe.", "The destination folder does not exist."],
  ["La sentencia no devuelve filas, no hay nada que exportar.", "The statement returns no rows, there is nothing to export."],
  ["No se pudo crear el archivo: {}", "Could not create the file: {1}"],
  // --- archivos ---
  ["Tipo de archivo no válido.", "Invalid file type."],
  [
    "El archivo no está en UTF-8. Guárdalo como UTF-8 (por ejemplo, 'CSV UTF-8' en Excel) e inténtalo de nuevo.",
    "The file is not UTF-8. Save it as UTF-8 (for example, 'CSV UTF-8' in Excel) and try again.",
  ],
  ["No se pudo leer el archivo: {}", "Could not read the file: {1}"],
  ["El archivo pesa {} MB y el máximo es {} MB.", "The file weighs {1} MB and the maximum is {2} MB."],
  ["El contenido es demasiado grande para guardarlo.", "The content is too large to save."],
  ["No se pudo guardar el archivo: {}", "Could not save the file: {1}"],
  // --- importar ---
  ['La columna "{}" está asignada más de una vez.', 'The column "{1}" is assigned more than once.'],
  ['La tabla no tiene la columna "{}".', 'The table has no column "{1}".'],
  [
    "Demasiadas filas para una sola importación ({}); el máximo es {}. Divide el archivo.",
    "Too many rows for a single import ({1}); the maximum is {2}. Split the file.",
  ],
  ["La fila {} tiene {} valores y se esperaban {}.", "Row {1} has {2} values and {3} were expected."],
  ["La fila {} contiene un carácter nulo (NUL), que la base de datos no admite.", "Row {1} contains a null character (NUL), which the database does not support."],
  ["La sesión está en modo solo lectura. Habilita la escritura para importar.", "The session is read-only. Enable writing to import."],
  [
    "Fila {}: se esperaba insertar 1 fila y se insertaron {}. No se importó nada.",
    "Row {1}: 1 row was expected to be inserted and {2} were. Nothing was imported.",
  ],
  ["Fila {}: {}\nNo se importó nada.", "Row {1}: {2}\nNothing was imported."],
  // --- esquema ---
  ["El objeto {}.{} no existe.", "The object {1}.{2} does not exist."],
  ["Las secuencias no tienen estructura de tabla.", "Sequences have no table structure."],
  ["Falta el identificador de la función.", "The function identifier is missing."],
  ["La función ya no existe.", "The function no longer exists."],
  ["Falta el identificador del objeto.", "The object identifier is missing."],
  ["La vista de operaciones no existe.", "The operations view does not exist."],
  ["El esquema tiene demasiadas tablas para compararlo (el máximo es 1000).", "The schema has too many tables to compare (the maximum is 1000)."],
  ["La tabla no existe o no es una tabla.", "The table does not exist or is not a table."],
  ["No se puede cancelar ni terminar la sesión propia de Hyrax.", "Hyrax's own session cannot be cancelled or terminated."],
  ["PostgreSQL no pudo enviar la señal: la sesión ya terminó o no tienes permiso.", "PostgreSQL could not send the signal: the session already ended or you lack permission."],
  ["El objeto ya no existe.", "The object no longer exists."],
  ["Este tipo no tiene una definición que mostrar.", "This type has no definition to show."],
  // --- MongoDB ---
  ["El túnel SSH para MongoDB todavía no está disponible.", "The SSH tunnel for MongoDB is not available yet."],
  ["La dirección de MongoDB no es válida: {}", "The MongoDB address is not valid: {1}"],
  ["No se pudo crear el cliente de MongoDB: {}", "Could not create the MongoDB client: {1}"],
  ["No se pudo conectar con MongoDB: {}", "Could not connect to MongoDB: {1}"],
  ["El orden de «{}» debe ser 1 (ascendente) o -1 (descendente).", "The sort of “{1}” must be 1 (ascending) or -1 (descending)."],
  ["El nombre de la base de datos no es válido.", "The database name is not valid."],
  ["El nombre de la colección no es válido.", "The collection name is not valid."],
  ["La conexión no es de MongoDB.", "The connection is not a MongoDB one."],
  [
    "El nombre del conjunto de réplicas solo admite letras, números, punto, guion y guion bajo.",
    "The replica set name only allows letters, numbers, dot, hyphen and underscore.",
  ],
  ["Falta el puerto.", "The port is missing."],
  ["El host no es válido.", "The host is not valid."],
  ["El nodo «{}» no es válido (usa host o host:puerto).", "The node “{1}” is not valid (use host or host:port)."],
  ["Escribe el host sin puerto; el puerto va en su propio campo.", "Type the host without a port; the port goes in its own field."],
  // --- túnel SSH ---
  ["No se pudo leer el archivo de la clave privada SSH ({}): {}.", "Could not read the SSH private key file ({1}): {2}."],
  ["No se pudo usar la clave privada SSH ({}): {}. Si tiene frase de contraseña, indícala.", "Could not use the SSH private key ({1}): {2}. If it has a passphrase, enter it."],
  ["Falta el host del servidor SSH.", "The SSH server host is missing."],
  ["Falta el usuario del servidor SSH.", "The SSH server user is missing."],
  ["Tiempo agotado al conectar con el servidor SSH {}:{}.", "Timed out connecting to the SSH server {1}:{2}."],
  ["No se pudo conectar con el servidor SSH {}:{}: {}", "Could not connect to the SSH server {1}:{2}: {3}"],
  [
    "Tiempo agotado al autenticar en el servidor SSH (si el agente pide confirmación, acéptala).",
    "Timed out authenticating on the SSH server (if the agent asks for confirmation, accept it).",
  ],
  ["El servidor SSH rechazó las credenciales.", "The SSH server rejected the credentials."],
  ["Tiempo agotado al pedir al servidor SSH el reenvío hacia {}:{}.", "Timed out asking the SSH server to forward to {1}:{2}."],
  [
    "El servidor SSH no pudo reenviar hacia {}:{}: {}. Revisa el host y el puerto de Postgres (vistos desde el servidor SSH) y que AllowTcpForwarding esté permitido.",
    "The SSH server could not forward to {1}:{2}: {3}. Check the Postgres host and port (as seen from the SSH server) and that AllowTcpForwarding is allowed.",
  ],
  [
    "El servidor SSH abrió el reenvío hacia {}:{} pero lo cerró de inmediato: el destino no responde o el reenvío está restringido. Revisa el host y el puerto de Postgres (vistos desde el servidor SSH).",
    "The SSH server opened the forwarding to {1}:{2} but closed it immediately: the target does not respond or forwarding is restricted. Check the Postgres host and port (as seen from the SSH server).",
  ],
  ["No se pudo abrir el puerto local del túnel: {}", "Could not open the tunnel's local port: {1}"],
  ["Error SSH al autenticar: {}", "SSH error while authenticating: {1}"],
  ["Error SSH: {}", "SSH error: {1}"],
  // --- más mensajes ---
  ["No hay cambios que aplicar.", "There are no changes to apply."],
  ["Se esperaba afectar 1 fila y se afectaron {}.", "1 row was expected to be affected and {1} were."],
  ["No hay columnas asignadas: elige al menos una columna de destino.", "No columns are mapped: choose at least one target column."],
  ["No hay filas que importar.", "There are no rows to import."],
  ["{} es demasiado largo.", "{1} is too long."],
  ['{} debe ser un objeto JSON, por ejemplo { "campo": "valor" }.', '{1} must be a JSON object, for example { "field": "value" }.'],
  ["{} debe ser un objeto JSON.", "{1} must be a JSON object."],
  ["{} usa {}, que Hyrax no permite: ejecuta JavaScript en el servidor o escribe datos.", "{1} uses {2}, which Hyrax does not allow: it runs JavaScript on the server or writes data."],
  [
    "{} Si tu usuario solo tiene permisos sobre una base, indícala en «Base de datos» de la conexión.",
    "{1} If your user only has permissions on one database, enter it in “Database” in the connection.",
  ],
  ["{} no es JSON válido: {}", "{1} is not valid JSON: {2}"],
  ["{} tiene un tipo no válido: {}", "{1} has an invalid type: {2}"],
  ["El pipeline está vacío. Escribe un arreglo con al menos una etapa.", "The pipeline is empty. Write an array with at least one stage."],
  ["El pipeline debe ser un arreglo de etapas entre corchetes.", "The pipeline must be an array of stages in square brackets."],
  ["El pipeline no tiene etapas.", "The pipeline has no stages."],
  ["El pipeline tiene más de {} etapas.", "The pipeline has more than {1} stages."],
  ["El pipeline es demasiado largo.", "The pipeline is too long."],
  ["El pipeline no es JSON válido: {}", "The pipeline is not valid JSON: {1}"],
  ["El pipeline usa {}, que Hyrax no permite: ejecuta JavaScript en el servidor o escribe datos.", "The pipeline uses {1}, which Hyrax does not allow: it runs JavaScript on the server or writes data."],
  ["La etapa {} debe ser un objeto con un solo operador que empiece por $, como $match.", "Stage {1} must be an object with a single operator starting with $, such as $match."],
  ["La etapa {} ({}) no está disponible en la consola.", "Stage {1} ({2}) is not available in the console."],
  ["La etapa {} tiene un tipo no válido: {}", "Stage {1} has an invalid type: {2}"],
  ["La etapa {} debe ser un objeto.", "Stage {1} must be an object."],
  ["El nombre de la colección no puede empezar ni terminar con espacios.", "The collection name cannot start or end with spaces."],
  ["El prefijo «system.» está reservado para MongoDB.", "The “system.” prefix is reserved for MongoDB."],
  ["Los permisos del usuario solo se comprueban en PostgreSQL.", "User permissions are only checked on PostgreSQL."],
  ["No se puede importar en vistas: elige la tabla.", "Importing into views is not possible: choose the table."],
  ["Ya existe una colección con ese nombre.", "A collection with that name already exists."],
  ["En producción hay que escribir el nombre de la base de datos para confirmar.", "In production you must type the database name to confirm."],
  ["En producción Hyrax no borra filas: quita las filas marcadas para eliminar.", "In production Hyrax does not delete rows: remove the rows marked for deletion."],
  // --- shell de MongoDB ---
  ["Se esperaba «{}» en la posición {}.", "Expected “{1}” at position {2}."],
  ["Se esperaba un texto entre comillas en la posición {}.", "Expected a quoted text at position {1}."],
  ["Texto sin cerrar: falta la comilla de cierre.", "Unterminated text: the closing quote is missing."],
  ["Escapada \\u no válida en la posición {}.", "Invalid \\u escape at position {1}."],
  ["Número no válido: {}", "Invalid number: {1}"],
  ["Expresión regular sin cerrar: falta la barra final.", "Unterminated regular expression: the closing slash is missing."],
  ["El valor está demasiado anidado.", "The value is nested too deeply."],
  ["Se esperaba un valor en la posición {}.", "Expected a value at position {1}."],
  ["Se esperaba el nombre de un campo en la posición {}.", "Expected a field name at position {1}."],
  ["Se esperaba un nombre en la posición {}.", "Expected a name at position {1}."],
  ["Valor no admitido: {}. El shell no ejecuta JavaScript.", "Unsupported value: {1}. The shell does not run JavaScript."],
  ["ObjectId() necesita el identificador como texto de 24 caracteres hexadecimales.", "ObjectId() needs the identifier as a text of 24 hexadecimal characters."],
  ["{}() necesita un número entero o un texto con el número.", "{1}() needs an integer or a text with the number."],
  ["{}() necesita un entero de 32 bits.", "{1}() needs a 32-bit integer."],
  ["{}() necesita el número como texto, por ejemplo {}(\"1.5\").", "{1}() needs the number as text, for example {2}(\"1.5\")."],
  ["UUID() necesita el identificador como texto.", "UUID() needs the identifier as text."],
  ["{}() no reconoce la fecha «{}». Usa un formato como 2026-03-01 o 2026-03-01T10:00:00Z.", "{1}() does not recognize the date “{2}”. Use a format such as 2026-03-01 or 2026-03-01T10:00:00Z."],
  ["{}() necesita una fecha como texto, por ejemplo {}(\"2026-03-01\").", "{1}() needs a date as text, for example {2}(\"2026-03-01\")."],
  ["El argumento {} de {}() debe ser un objeto.", "Argument {1} of {2}() must be an object."],
  ["El argumento de {}() debe ser un número entero.", "The argument of {1}() must be an integer."],
  ["{}() necesita un solo argumento: un número entero.", "{1}() needs a single argument: an integer."],
  ["{}() acepta como máximo {} argumentos.", "{1}() accepts at most {2} arguments."],
  ["Falta la operación, por ejemplo db.coleccion.find().", "The operation is missing, for example db.collection.find()."],
  ["Falta la operación, por ejemplo db.{}.find().", "The operation is missing, for example db.{1}.find()."],
  ["db.{}() no admite argumentos ni más llamadas encadenadas.", "db.{1}() takes no arguments and cannot be chained."],
  ["db.getCollection() necesita el nombre de la colección como texto.", "db.getCollection() needs the collection name as text."],
  ["db.{}() no está disponible en el shell de solo lectura.", "db.{1}() is not available in the read-only shell."],
  ["{} necesita paréntesis, por ejemplo {}().", "{1} needs parentheses, for example {2}()."],
  ["Después de {}() no se puede encadenar {}().", "{2}() cannot be chained after {1}()."],
  ["sort() necesita un objeto, por ejemplo sort({}).", "sort() needs an object, for example sort({1})."],
  ["limit() debe estar entre 1 y {}.", "limit() must be between 1 and {1}."],
  ["skip() debe estar entre 0 y {}.", "skip() must be between 0 and {1}."],
  ["aggregate() necesita un solo argumento: un arreglo de etapas entre corchetes.", "aggregate() needs a single argument: an array of stages in square brackets."],
  ["distinct() necesita el nombre del campo como texto.", "distinct() needs the field name as text."],
  ["El shell de Hyrax es de solo lectura: {}() escribe datos.", "The Hyrax shell is read-only: {1}() writes data."],
  ["El método {}() no está disponible. Admite find, findOne, aggregate, countDocuments, estimatedDocumentCount y distinct.", "The method {1}() is not available. Supported: find, findOne, aggregate, countDocuments, estimatedDocumentCount and distinct."],
  ["Escribe un comando, por ejemplo db.coleccion.find().", "Type a command, for example db.collection.find()."],
  ["Solo se admiten show dbs y show collections.", "Only show dbs and show collections are supported."],
  ["use necesita el nombre de la base de datos, por ejemplo use mibase.", "use needs the database name, for example use mydb."],
  ["El comando debe empezar por db, por ejemplo db.coleccion.find().", "The command must start with db, for example db.collection.find()."],
  ["Sobra texto después del comando, desde la posición {}.", "There is extra text after the command, from position {1}."],
  ["El comando es demasiado largo.", "The command is too long."],
  ["MongoDB no devolvió la lista de índices.", "MongoDB did not return the list of indexes."],
  ["El nivel de detalle de explain debe ser queryPlanner, executionStats o allPlansExecution.", "The explain verbosity must be queryPlanner, executionStats or allPlansExecution."],
  ["explain() acepta como máximo el nivel de detalle, escrito como texto.", "explain() accepts at most the verbosity level, written as text."],
  // --- genéricas: van al final para no tapar a las específicas ---
  ["No se pudo borrar {}: {}", "Could not delete {1}: {2}"],
  // Genérica: va al final para que las reglas más largas que también empiezan por «Fila N: » se apliquen antes.
  ["Fila {}: ", "Row {1}: "],
];

// Nombres que el backend antepone a otros mensajes («El filtro no es JSON válido…»).
const LABELS: [string, string][] = [
  ["El filtro", "The filter"],
  ["El orden", "The sort"],
  ["La proyección", "The projection"],
];

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function compile([es, en]: [string, string]): { re: RegExp; to: string } {
  const parts = es.split("{}");
  let source = "";
  parts.forEach((part, i) => {
    source += escapeRe(part);
    if (i < parts.length - 1) {
      // el último dato variable de una plantilla se lleva todo lo que quede
      const last = i === parts.length - 2 && parts[i + 1] === "";
      source += last ? "([\\s\\S]*)" : "([\\s\\S]+?)";
    }
  });
  const to = en.replace(/\$/g, "$$$$").replace(/\{(\d)\}/g, (_m, d: string) => "$" + d);
  return { re: new RegExp(source, "g"), to };
}

const COMPILED = RULES.map(compile);

/** Traduce un mensaje de error del backend al idioma actual (en español se devuelve tal cual). */
export function translateBackend(text: string): string {
  if (getLang() !== "en") return text;
  let out = text;
  for (const { re, to } of COMPILED) out = out.replace(re, to);
  for (const [es, en] of LABELS) out = out.split(es).join(en);
  return out;
}
