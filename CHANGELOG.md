# Change Log

All notable changes to the "orion-lang" extension will be documented in this file.

## [0.8.3] - 2026-08-15

### Fixed
- **Lambdas were reported as a syntax error.** `f = (a, b) => a * b` produced `Múltiples asignaciones en una línea no permitidas`. The rule counts `=` signs outside strings and excluded `==`, but not the `=>` of a lambda, so every lambda assignment counted two of them. Chained assignment (`a = b = c`), which is what the rule exists to catch, is still reported.

### Changed
- **Hovers are built from structured signature data instead of by splitting text.** The compiler now sends each parameter on its own (name, type, whether it is optional) together with the return type, and the hover is rendered from that. Signatures carrying a list or a dict inside — `gui.fields([["Etiqueta", "valor"], …], opts?)` — had to be shown on a single line, because splitting them on commas tore them apart; they now format correctly. Long signatures wrap one parameter per line, the way Pylance does, and parameters that declare a type are listed under the description.

## [0.8.2] - 2026-07-27

### Fixed
- **The snippets were not Orion.** 54 of 94 did not compile, and not because of typos: they used `let`, `//` comments, `struct`, `enum`, `trait`, `interface`, `Vec::new()`, `Option<T>`, `Result<T,E>`, `#[test]`, `assert_eq!`, `|x|` closures, ternaries, `do while`, `foreach`, C-style `for (i = 0; i < n; i++)` and `import { a } from "b"`. That is Rust and JavaScript, not Orion. A snippet is not read, it is **inserted**: typing `for` and Tab produced a C-style loop that fails to compile. The file was rebuilt from scratch with 42 snippets, every one of them verified against the compiler.
- **`docs/docs.json`** taught `self` for shape fields, which does not exist and fails with `Variable 'self' no definida`. Orion's self-reference is **`me`**, and fields also work with no prefix at all. Also fixed: `match` documented with `=>` arrows (arms are `pattern { block }`), `const` with a type annotation (not supported), `think` shown as an expression (it is a statement), `read`/`write`/`append` shown as function calls (they are statements: `read "path" -> var`, `write "path" with value`), a Python `lambda x:` and named arguments on module functions, which only accept positional ones.
- The `elsif` keyword is gone from the README, the hover docs and the complexity counter. The middle branch is `else if`, two tokens.

### Added
- `npm run check-snippets` compiles every snippet and every `docs.json` example with the real compiler, and fails the build if any breaks. This is what should have existed before shipping a snippet file.

## [0.8.1] - 2026-07-26

### Added
- **The compiler now keeps itself up to date.** Since 0.8.0 the binary is downloaded separately into global storage, but nothing ever looked at it again: whoever downloaded it kept that version forever and received no later fixes. VS Code updates the extension from the Marketplace, but never that file. On activation the extension now compares the binary's version against the latest release and offers to update it (`Update` / `Not now` / `Skip this version`), at most once a day.
- New command **`Orion: Update compiler`** to force the check at any time.
- After an update the language server restarts. Completions are built from the builtins the compiler reports, so without a restart they would keep showing the previous version's surface.

### Changed
- Command titles and settings descriptions are now in English.
- Fixed the code example in the README: it used `let` and `self.`, neither of which exists in Orion, so it failed at runtime.

### Notes
- If you set `orion.executablePath`, or have `orion` on your `PATH`, that compiler is yours and the extension leaves it alone.
- The check never blocks startup and fails silently without a network connection. The manual command does report the outcome.

## [0.8.0] - 2026-07-25

### Changed
- **Extensión ~30× más ligera** (de ~63 MB a ~2 MB): el compilador de Orion ya **no se empaqueta** en el `.vsix`. Ahora se **descarga automáticamente on-demand** desde el [GitHub Release](https://github.com/angeldevmobile/Orion/releases) la primera vez que abres un archivo Orion, guardándose en el almacenamiento global de la extensión.
- El identificador de la extensión pasó a `oriondev` (el nombre visible sigue siendo "Orion Language").

### Added
- Descarga automática del binario correcto según plataforma/arquitectura (Windows x64, Linux x64, macOS arm64), con barra de progreso.
- En macOS se elimina el atributo de cuarentena tras la descarga para evitar bloqueos de Gatekeeper; en Unix se marca ejecutable (`chmod +x`).
- Red de seguridad: si la descarga falla o no hay binario para la plataforma, se muestra un aviso con acceso directo a descargar el CLI o a configurar `orion.executablePath`. La extensión nunca queda bloqueada.

## [0.7.7] - 2026-07-21

### Changed
- **Binario de Orion actualizado** al build con todo el stack de bases de datos: Postgres real (con TLS por `sslmode`), MySQL, pool de N conexiones (`db.pool`), carga masiva `db.copiar` (COPY ~478k filas/s) y streaming con RAM constante `db.copiar_archivo` (1M filas desde CSV con ~13 MB de RAM). Ejecutar `.orx` desde la extensión ya usa estas funciones.

## [0.7.6] - 2026-07-21

### Fixed
- **Strings multilínea ya no dan falso positivo.** El chequeo de "string sin cerrar" era por línea y marcaba en rojo cualquier `"..."` que abarcara varias líneas (SQL, HTML, plantillas), aunque el runtime de Orion sí los acepta. Ahora un pre-pase (`maskStrings`) enmascara el contenido de strings —de una o varias líneas, incluidos `"""..."""` y `r"..."`— y de los comentarios, rastreando el estado entre líneas. Un string realmente sin cerrar se reporta una sola vez, en su posición de apertura.

## [0.6.0] - 2026-07-12

### Added
- **Hover estilo Pylance.** La clase del símbolo va como prefijo dentro del bloque de código — `(función)`, `(shape)`, `(act de Punto)`, `(constante)`, `(variable)`, `(método de list)`, `(módulo gui)`, `(palabra clave)` — y las firmas largas se muestran multilínea, un parámetro por línea, como el hover de Python.
- **Carta completa al hacer hover sobre un shape**: constructor `on_create(...)`, campos, métodos con firma y retorno, y composición `«using Base»` (la herencia real de Orion, declarada dentro del cuerpo).
- **Preview e inferencia en variables**: `(variable) contador: int = 42` — tipo inferido del literal (int/float/string/bool/list/dict/fn/Instancia) y valor inicial recortado.
- **Shape Diagram jerárquico**: las bases arriba y quien las compone debajo, con zoom (rueda), pan (arrastre) y toolbar.
- **Route Explorer rediseñado**: detección del puerto (`serve en NNNN`), filtro en vivo, params `:id` resaltados, salto a línea, REST client con headers editables, copiar como `curl`, y respuesta estructurada (status con color, tiempo, headers colapsables, JSON embellecido).

### Fixed
- **Los símbolos del AST (`--symbols-json`) ya no pisan a los del análisis rápido**: antes, ~650 ms después de editar, el hover de shapes se rompía (`default undefined`, `[object Object]`) y las variables perdían el preview y el tipo inferido. Ahora ambas fuentes se combinan: el AST aporta líneas exactas, tipos y docstrings; el análisis rápido conserva constructor, `using`, defaults y preview.
- Formato: `orion fmt --check` para CI y lint de indentación engañosa en `orion check` (binario incluido actualizado).

## [0.5.0] - 2026-06-27

### Added
- **IntelliSense desde el compilador (como typeshed/Pylance).** El compilador es ahora la fuente de verdad de la documentación de builtins: `orion --builtins-json` expone todos los keywords, funciones globales, métodos de tipo (list/string/dict) y funciones de módulo (gui, state, json, fs, net, datetime) con firma, descripción y ejemplo. El LSP lo carga al arrancar → hover y autocompletado **siempre completos y en sync**, sin mantener JSON a mano. Agregar un builtin al lenguaje le da hover gratis.
- **Hover sobre `objeto.metodo`.** Al pasar el mouse por `gui.field`, `state.persist`, `lista.map`, `texto.split`, etc. aparece una caja rica (firma + descripción + ejemplo), como en Python. Antes no salía nada.
- **Autocompletado de métodos de módulo.** Al escribir `gui.`, `state.`, `json.`… se ofrecen sus funciones con firma y doc.

### Changed
- El hover de funciones/shapes del usuario sigue leyendo su doc-comment (`--`) — modelo docstring.

### Removed
- **Warnings de falsos positivos** (`'x' puede no estar definido`). Eliminado el heurístico regex frágil que obligaba a "añadir palabras a mano"; las variables indefinidas las reporta ahora el compilador real (`orion --check`), que conoce todo el scoping, builtins y módulos.

## [0.3.0] - 2026-05-01

### Changed
- **Migración completa a Rust**: eliminada toda dependencia de Python. El binario `orion.exe` maneja ahora el pipeline completo (lexer → parser → codegen → VM → JIT).
- Comando "Ejecutar archivo" ahora llama directamente `orion archivo.orx` sin pasar por `bytecode_compiler.py`.
- Panel interactivo (Jupyter) ahora usa el binario Rust directamente en lugar de compilar con Python primero.
- Package Manager ahora usa `orion --add / --remove` en lugar de `pkg.py`.
- Eliminada la configuración `orion.compilerPath` (ya no necesaria).

### Removed
- Dependencia de `bytecode_compiler.py` y `orion/pkg.py` (Python).

## [0.2.0]

- LSP completo con IntelliSense, diagnósticos y hover
- Test Explorer, Route Explorer, Shape Diagram
- Watch mode, benchmarks, REPL integrado
- Panel interactivo estilo Jupyter
- Generador de documentación y grafo de imports

## [0.1.0]

- Initial release: syntax highlighting y snippets básicos
