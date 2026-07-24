# Orion Language

**Full VS Code support for the Orion programming language** — syntax highlighting, IntelliSense, real compiler diagnostics, REPL, watch mode, test runner, shape diagram, and more.

---

## What is Orion?

Orion is a modern programming language that compiles to native code via a Rust VM and Cranelift JIT. It features a clean, expressive syntax with built-in AI capabilities, async/await, and a rich standard library.

```orion
-- Hello World
show "Hello from Orion!"

-- Functions with type hints
fn greet(name: string) -> string {
  return "Hello, " + name + "!"
}

-- OOP with shapes
shape Person {
  name: string
  age: int

  on_create(n, a) {
    self.name = n
    self.age = a
  }

  act greet() {
    show "Hi, I'm " + self.name
  }
}

let p = Person("Angel", 25)
p.greet()

-- Built-in AI
let answer = think "What is the speed of light?"
show answer

-- Async/await
task fn fetchData(url: string) {
  let res = await reach(url)
  return res
}
```

---

## Features

### Syntax Highlighting
Full token-level highlighting for all Orion constructs: keywords, types, operators, string interpolation (`${variable}`), comments (`--`), and AI syntax (`think`, `sense`).

### IntelliSense & Hover
- **Dynamic hover** for all functions, shapes, and variables defined in your code — no manual registration needed
- **Cross-file IntelliSense** — imports via `use "module"` resolve symbols from other `.orx` files automatically
- **Built-in documentation** for all standard functions (`len`, `range`, `sqrt`, `keys`, `reverse`, etc.)

### Real Compiler Diagnostics
Errors from the Rust compiler appear directly in the Problems panel as you save — lexical errors, syntax errors, and type warnings all with precise line numbers.

### REPL
Open an interactive Orion REPL terminal from within VS Code with `Orion: Abrir REPL`.

### Watch Mode
Auto-run your file on every save with `Orion: Iniciar Watch Mode`. Results appear in a dedicated output panel.

### Test Runner
Auto-discovers and runs `test_*.orx` files in the Test Explorer panel.

### Shape Diagram
Visual UML-style diagram of all `shape` definitions and their relationships in your project.

### Route Explorer
Browse and test HTTP routes defined in your Orion server files — includes a mini REST client to send requests directly from VS Code.

### Package Manager UI
Install and remove Orion packages from a visual panel inside VS Code.

### Import Graph
Visualize the dependency graph of `use` imports across your project files.

### Documentation Generator
Auto-generate HTML documentation from your code comments with `Ctrl+Shift+D`.

---

## Requirements

Only one dependency: the **Orion runtime binary** (`orion.exe` on Windows, `orion` on Linux/macOS).

The extension auto-detects it at:
- `<workspace>/orion-vm/target/release/orion.exe`
- `<workspace>/orion.exe`

Or set it manually in settings:
```json
"orion.executablePath": "C:/path/to/orion.exe"
```

No Python required. No other dependencies.

---

## Commands

| Command | Shortcut | Description |
|---|---|---|
| Orion: Ejecutar archivo | `Ctrl+Shift+R` | Run the current `.orx` file |
| Orion: Iniciar Watch Mode | — | Auto-run on save |
| Orion: Detener Watch Mode | — | Stop watch mode |
| Orion: Abrir REPL | — | Open interactive REPL |
| Orion: Verificar archivo | — | Run compiler check with type hints |
| Orion: Shape Diagram | — | Show shape UML diagram |
| Orion: Route Explorer | — | Browse and test HTTP routes |
| Orion: Import Graph | `Ctrl+Shift+G` | Show import dependency graph |
| Orion: Generar Documentación | `Ctrl+Shift+D` | Generate HTML docs |
| Orion: Package Manager | — | Open package manager UI |
| Orion: Ejecutar Selección | `Shift+Enter` | Run selected code interactively |

---

## Extension Settings

| Setting | Default | Description |
|---|---|---|
| `orion.executablePath` | `""` | Path to `orion.exe`. Auto-detected if empty. |
| `orion.enableDiagnostics` | `true` | Enable real-time LSP diagnostics |
| `orion.enableCompilerDiagnostics` | `true` | Show Rust compiler errors on save |
| `orion.enableInlayHints` | `true` | Show inferred type hints inline |
| `orion.maxProblems` | `100` | Max problems reported by the server |

---

## Language Features

- Variables and constants with optional type hints
- All primitives: `int`, `float`, `string`, `bool`, `null`
- Collections: `list`, `dict` with full indexing
- String interpolation: `"Hello ${name}!"`
- Control flow: `if / elsif / else`, `while`, `for..in`, `match`
- Functions, lambdas, closures
- OOP: `shape` + `act` + `on_create` + `using` (composition)
- Error handling: `attempt / handle`
- Async/await with native concurrency
- Built-in AI: `think "prompt"` — calls Claude or OpenAI natively
- Module system: `use "module" as m`
- Comments: `-- single line`

---

## Standard Library Modules

| Module | Description |
|---|---|
| `fs` | File system (read, write, copy, move, mkdir...) |
| `json` | JSON encode/decode, deep merge, diff |
| `net` | HTTP requests (reach, transmit, download, pulse...) |
| `strings` | String utilities |
| `datetime` | Date and time operations |
| `math` | Extended math functions |
| `crypto` | SHA256, AES, HMAC |
| `ai` | LLM APIs (Claude, OpenAI) |
| `vision` | Image analysis with AI |
| `quantum` | Quantum simulation |
| `matrix` | Linear algebra |
| `random` | Random number generation |
| `env` | Environment variables |
| `process` | Process execution |

---

## Orion Theme

Includes a custom dark color theme optimized for Orion syntax. Activate it from `File > Preferences > Color Theme > Orion Theme`.

---

## Release Notes

See [CHANGELOG](CHANGELOG.md) for full release history.

---

## Links

- [Orion Language Repository](https://github.com/AngelZapata/orion-language)
- [Report an Issue](https://github.com/AngelZapata/orion-language/issues)

---

## Project History

This extension was originally created in **2025**. It was first hosted in a previous
GitHub repository, which has since been removed and migrated to this repository.

---

*Built with Rust · Powered by Cranelift JIT · Created in 2025*
