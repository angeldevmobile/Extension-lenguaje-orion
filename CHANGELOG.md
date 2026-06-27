# Change Log

All notable changes to the "orion-lang" extension will be documented in this file.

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
