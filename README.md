<div align="center">

<img src="images/cli-orion.png" alt="Orion Language Runtime" width="760">

**Orion Language for Visual Studio Code**

Syntax highlighting, IntelliSense, real compiler diagnostics, REPL, watch mode, test runner, and more.

![Version](https://img.shields.io/visual-studio-marketplace/v/AngelZapata.oriondev?label=Marketplace&color=2563eb)
![Installs](https://img.shields.io/visual-studio-marketplace/i/AngelZapata.oriondev?color=06b6d4)
![Rating](https://img.shields.io/visual-studio-marketplace/r/AngelZapata.oriondev?color=f59e0b)
![License](https://img.shields.io/badge/license-MIT-22c55e)

</div>

## Welcome to Orion

The complete Orion experience, right inside your editor. Write with smart completions, catch errors the moment you save, run files with a single shortcut, and explore your project with visual tools. No toolchain to assemble and no config files to write. Install it, open a `.orx` file, and you are already coding.

<table>
<tr>
<td width="33%" valign="top">

### Instant start
The compiler downloads itself on first use. Nothing to install by hand.

</td>
<td width="33%" valign="top">

### Smart editing
IntelliSense, hover docs, and inlay type hints across every file.

</td>
<td width="33%" valign="top">

### Live diagnostics
Real Rust compiler errors in the Problems panel as you save.

</td>
</tr>
<tr>
<td width="33%" valign="top">

### One key run
Run the current file with `Ctrl+Shift+R` or watch on every save.

</td>
<td width="33%" valign="top">

### Test explorer
Auto discovers and runs your `test_*.orx` suites.

</td>
<td width="33%" valign="top">

### Visual tools
Shape diagrams, route explorer, and import graphs.

</td>
</tr>
</table>

## Zero setup

Just install and open a `.orx` file. The extension downloads the Orion compiler automatically the first time you use it, so there is nothing to configure and no separate install to run. Everything else (highlighting, IntelliSense, diagnostics) works out of the box.

## What is Orion?

Orion is a modern programming language that compiles to native code through a Rust VM and a Cranelift JIT. It has a clean, expressive syntax with async/await, native concurrency, built-in AI, and a rich standard library.

```orion
-- Hello World
show "Hello from Orion!"

-- Functions with type hints
fn greet(name: string) -> string {
  return "Hello, " + name + "!"
}

-- OOP with shapes. Fields are accessed directly inside the shape,
-- with no `self.` prefix.
shape Person {
  name: string = ""
  age:  int    = 0

  on_create(n, a) {
    name = n
    age  = a
  }

  act say_hi() {
    show "Hi, I'm " + name
  }
}

-- Orion has no `let`: assignment declares the variable.
p = Person("Angel", 25)
p.say_hi()

-- Async / await
use "net"

async fn fetch_data(url: string) {
  res = net.get(url)
  return res.body
}
```

## Features

**Syntax highlighting.** Full token level highlighting for every Orion construct: keywords, types, operators, string interpolation (`${variable}`), comments (`--`), and AI syntax (`think`, `sense`).

**IntelliSense and hover.** Dynamic hover for all functions, shapes, and variables defined in your code, with no manual registration. Cross file IntelliSense resolves symbols from other `.orx` files through `use "module"`. Built in documentation for standard functions (`len`, `range`, `sqrt`, `keys`, `reverse`, and more).

**Real compiler diagnostics.** Errors from the Rust compiler appear in the Problems panel as you save: lexical errors, syntax errors, and type warnings, all with precise line numbers.

**REPL.** Open an interactive Orion REPL terminal inside VS Code with `Orion: Open REPL`.

**Watch mode.** Auto run your file on every save with `Orion: Start watch mode`. Output goes to a dedicated panel.

**Test runner.** Auto discovers and runs `test_*.orx` files in the Test Explorer.

**Shape diagram.** Visual UML style diagram of every `shape` definition and its relationships.

**Route explorer.** Browse and test HTTP routes defined in your Orion server files, with a mini REST client to send requests from VS Code.

**Package manager UI.** Install and remove Orion packages from a visual panel.

**Import graph.** Visualize the dependency graph of `use` imports across your project.

**Documentation generator.** Generate HTML documentation from your code comments with `Ctrl+Shift+D`.

## Editor toolbar

Open any `.orx` file and a row of one click actions appears in the editor title bar, so every tool is a click away while you code.

| Button | Shortcut | What it does |
|---|---|---|
| Run | `Ctrl+Shift+R` | Run the current file |
| Watch | | Re run the file automatically on every save |
| Route Explorer | | Browse HTTP routes and send requests with the built in REST client |
| Shape Diagram | | Render a UML style diagram of your shapes and their relationships |
| Package Manager | | Install and remove Orion packages from a visual panel |
| Generate Docs | `Ctrl+Shift+D` | Build HTML documentation from your code comments |
| Import Graph | `Ctrl+Shift+G` | Visualize the dependency graph of your `use` imports |

## Commands

| Command | Shortcut | Description |
|---|---|---|
| Orion: Run file | `Ctrl+Shift+R` | Run the current `.orx` file |
| Orion: Start watch mode | | Auto run on save |
| Orion: Stop watch mode | | Stop watch mode |
| Orion: Open REPL | | Open interactive REPL |
| Orion: Check file (compiler) | | Run compiler check with type hints |
| Orion: Shape Diagram | | Show shape UML diagram |
| Orion: Route Explorer | | Browse and test HTTP routes |
| Orion: Import Graph | `Ctrl+Shift+G` | Show import dependency graph |
| Orion: Generate documentation | `Ctrl+Shift+D` | Generate HTML docs |
| Orion: Package Manager | | Open package manager UI |
| Orion: Run selection (interactive) | `Shift+Enter` | Run selected code interactively |
| Orion: Update compiler | | Check for and install a newer compiler |

## Settings

| Setting | Default | Description |
|---|---|---|
| `orion.executablePath` | `""` | Path to the Orion binary. Leave empty to auto download and auto detect. |
| `orion.enableDiagnostics` | `true` | Enable real time LSP diagnostics |
| `orion.enableCompilerDiagnostics` | `true` | Show Rust compiler errors on save |
| `orion.enableInlayHints` | `true` | Show inferred type hints inline |
| `orion.maxProblems` | `100` | Max problems reported by the server |

> Advanced: if you already have the Orion CLI installed, set `orion.executablePath` and the extension will use it instead of downloading.

## Language features

* Variables and constants with optional type hints
* Primitives: `int`, `float`, `string`, `bool`, `null`
* Collections: `list`, `dict` with full indexing
* String interpolation: `"Hello ${name}!"`
* Control flow: `if / else if / else`, `while`, `for..in`, `match`
* Functions, lambdas, closures
* OOP: `shape` + `act` + `on_create` + `using` (composition)
* Error handling: `attempt / handle`
* Async and await with native concurrency
* Built in AI: `think "prompt"` calls Claude or OpenAI natively
* Module system: `use "module" as m`
* Comments: `-- single line`

## Standard library

| Module | Description |
|---|---|
| `fs` | File system (read, write, copy, move, mkdir) |
| `json` | JSON encode and decode, deep merge, diff |
| `net` | HTTP requests (reach, transmit, download, pulse) |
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

## Theme

Includes a custom dark color theme tuned for Orion syntax. Activate it from `File > Preferences > Color Theme > Orion Theme`.

## Links

* [Orion language repository](https://github.com/angeldevmobile/Orion)
* [Extension repository](https://github.com/angeldevmobile/Extension-lenguaje-orion)
* [Report an issue](https://github.com/angeldevmobile/Extension-lenguaje-orion/issues)
* [Changelog](CHANGELOG.md)

<div align="center">

Built with Rust · Powered by Cranelift JIT · Created in 2025

</div>
