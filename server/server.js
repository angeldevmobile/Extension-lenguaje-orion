// Orion LSP server

const {
	createConnection,
	TextDocuments,
	DiagnosticSeverity,
	ProposedFeatures,
	CompletionItemKind,
	MarkupKind,
	CodeActionKind,
	DiagnosticTag,
	SymbolKind,
} = require("vscode-languageserver/node");

const { TextDocument } = require("vscode-languageserver-textdocument");
const fs   = require("fs");
const path = require("path");
const os   = require("os");
const { execFile } = require("child_process");

// Crear conexión con todas las capacidades
const connection = createConnection(ProposedFeatures.all);
const documents  = new TextDocuments(TextDocument);

documents.listen(connection);

// Ruta al binario orion (se recibe desde extension.js vía initializationOptions)
let orionBin = "orion";

// Diagnósticos por documento: sintácticos (regex) y del compilador real (Rust)
const documentDiagnostics         = new Map(); // regex-based
const documentCompilerDiagnostics = new Map(); // compiler-based (authoritative)
const documentSymbols             = new Map();

// Timers de debounce por documento (no corremos --check-json en cada tecla)
const _checkTimers = new Map();

//   Compilador real → diagnósticos LSP              

function scheduleCompilerCheck(uri, text) {
	if (_checkTimers.has(uri)) clearTimeout(_checkTimers.get(uri));
	_checkTimers.set(uri, setTimeout(() => {
		_checkTimers.delete(uri);
		runCompilerCheck(uri, text);
	}, 600));
}

function runCompilerCheck(uri, text) {
	const tmpFile = path.join(os.tmpdir(), `orion_lsp_${Date.now()}_${Math.random().toString(36).slice(2)}.orx`);
	try {
		fs.writeFileSync(tmpFile, text, "utf8");
	} catch { return; }

	execFile(orionBin, ["--check-json", tmpFile], { timeout: 10000 }, (err, stdout) => {
		fs.unlink(tmpFile, () => {});

		let result;
		try { result = JSON.parse(stdout || ""); } catch { return; }
		if (!result || !Array.isArray(result.diagnostics)) return;

		const compilerDiags = result.diagnostics.map(d => ({
			severity: d.severity === 1 ? DiagnosticSeverity.Error : DiagnosticSeverity.Warning,
			range: {
				start: { line: Math.max(0, (d.line || 1) - 1), character: Math.max(0, (d.col || 1) - 1) },
				end:   { line: Math.max(0, (d.line || 1) - 1), character: Math.max(0, (d.col || 1) - 1) + Math.max(1, d.len || 1) },
			},
			message: d.hint ? `${d.message}\n💡 ${d.hint}` : d.message,
			source: `orion`,
		}));

		documentCompilerDiagnostics.set(uri, compilerDiags);

		// Los diagnósticos del compilador son autoritativos: reemplazan los de regex
		// para las mismas líneas. Conservamos diagnósticos de regex solo si el compilador
		const compilerLines = new Set(compilerDiags.map(d => d.range.start.line));
		const syntaxOnly = (documentDiagnostics.get(uri) || [])
			.filter(d => !compilerLines.has(d.range.start.line));

		connection.sendDiagnostics({ uri, diagnostics: [...compilerDiags, ...syntaxOnly] });
	});
}

//   AST symbols via --symbols-json → documentSymbols autoritativo     

const _symbolTimers = new Map();

function scheduleSymbolsExtraction(uri, text) {
	if (_symbolTimers.has(uri)) clearTimeout(_symbolTimers.get(uri));
	_symbolTimers.set(uri, setTimeout(() => {
		_symbolTimers.delete(uri);
		runSymbolsExtraction(uri, text);
	}, 650));
}

function runSymbolsExtraction(uri, text) {
	const tmpFile = path.join(os.tmpdir(), `orion_sym_${Date.now()}_${Math.random().toString(36).slice(2)}.orx`);
	try { fs.writeFileSync(tmpFile, text, "utf8"); } catch { return; }

	execFile(orionBin, ["--symbols-json", tmpFile], { timeout: 10000 }, (err, stdout) => {
		fs.unlink(tmpFile, () => {});

		let result;
		try { result = JSON.parse(stdout || ""); } catch { return; }
		if (!result || !Array.isArray(result.symbols) || result.symbols.length === 0) return;

		// Los símbolos regex son la base; el AST APORTA (tipos y líneas exactas,
		// docstrings) pero NO pisa lo que solo la pasada regex conoce: preview del
		// valor, ctor/bases/defaults de shapes, mutable/used de variables.
		const existing = documentSymbols.get(uri) || new Map();

		for (const sym of result.symbols) {
			const line0 = Math.max(0, (sym.line || 1) - 1); // 1-indexed → 0-indexed
			const kind = (sym.kind === "fn" || sym.kind === "async_fn") ? "function"
			           : sym.kind === "shape" ? "shape"
			           : "variable";
			const prev = existing.get(sym.name) || {};

			let signature = sym.name;
			if (kind === "function") {
				const paramStr = (sym.params || [])
					.map(p => p.type ? `${p.name}: ${p.type}` : p.name)
					.join(", ");
				const prefix = sym.kind === "async_fn" ? "async fn " : "fn ";
				signature = `${prefix}${sym.name}(${paramStr})`;
				if (sym.ret) signature += ` -> ${sym.ret}`;
			} else if (kind === "shape") {
				// la regex puede haber enriquecido la firma con «using ...»
				signature = prev.type === 'shape' && prev.signature ? prev.signature : `shape ${sym.name}`;
			} else {
				signature = sym.kind === "const" ? `const ${sym.name}` : `let ${sym.name}`;
				if (sym.data_type) signature += `: ${sym.data_type}`;
			}

			// Normalizar fields/acts del AST al formato que consume el hover
			// (fields: [{name, def}], acts: [string]) — solo si la regex no los tiene.
			const astFields = (sym.fields || []).map(f => ({ name: f.name, def: f.type || '' }));
			const astActs = (sym.acts || []).map(a => {
				const ps = (a.params || []).map(p => p.type ? `${p.name}: ${p.type}` : p.name).join(', ');
				return `act ${a.name}(${ps})${a.ret ? ' -> ' + a.ret : ''}`;
			});

			existing.set(sym.name, {
				...prev,
				name: sym.name,
				type: kind,
				signature,
				returnType: sym.ret || prev.returnType,
				line: line0,
				params: (sym.params && sym.params.length)
					? sym.params.map(p => ({ name: p.name, type: p.type || "auto" }))
					: (prev.params || []),
				fields: (Array.isArray(prev.fields) && prev.fields.length) ? prev.fields : astFields,
				acts: (Array.isArray(prev.acts) && prev.acts.length) ? prev.acts : astActs,
				dataType: sym.data_type || prev.dataType,
				documentation: sym.doc || prev.documentation,
			});
		}

		documentSymbols.set(uri, existing);
	});
}

// Carga docs.json al iniciar el servidor
const docsPath = path.join(__dirname, "../docs/docs.json");
let docs = {};
try {
	docs = JSON.parse(fs.readFileSync(docsPath, "utf8"));
} catch { /* docs.json missing — proceed without it */ }

//   Registro de builtins (typeshed de Orion)
// El COMPILADOR es la fuente de verdad: `orion --builtins-json` emite todos los
// keywords, globales, métodos de tipo y funciones de módulo con su doc. Lo
// cargamos al iniciar → hover/autocompletado siempre completos y en sync, sin
// mantener JSON a mano. Agregar un builtin al lenguaje le da hover gratis.
const builtinsByQualified = new Map(); // "gui.field" → entry
const builtinsByName      = new Map(); // "field" → [entries]  (keywords/globales/fallback)
const knownModules        = new Set(); // "gui","state","json"...

function indexBuiltins(entries) {
	builtinsByQualified.clear();
	builtinsByName.clear();
	knownModules.clear();
	for (const e of entries) {
		builtinsByQualified.set(e.qualified, e);
		if (!builtinsByName.has(e.name)) builtinsByName.set(e.name, []);
		builtinsByName.get(e.name).push(e);
		if (e.kind === 'module' && e.owner) knownModules.add(e.owner);
	}
}

function loadBuiltins() {
	execFile(orionBin, ["--builtins-json"], { timeout: 8000 }, (err, stdout) => {
		if (err) return; // si falla, seguimos con docs.json como respaldo
		try { indexBuiltins(JSON.parse(stdout)); } catch { /* JSON inválido — ignorar */ }
	});
}

//   Firmas estilo Pylance
// Divide "a, b: int, {x?, y?}" por comas de nivel superior (respeta (){}[] y strings).
function splitParams(s) {
	const out = [];
	let depth = 0, cur = '', inStr = false;
	for (let i = 0; i < s.length; i++) {
		const ch = s[i];
		if (inStr) { cur += ch; if (ch === '"' && s[i - 1] !== '\\') inStr = false; continue; }
		if (ch === '"') { inStr = true; cur += ch; continue; }
		if ('([{'.includes(ch)) depth++;
		else if (')]}'.includes(ch)) depth--;
		if (ch === ',' && depth === 0) { out.push(cur); cur = ''; continue; }
		cur += ch;
	}
	if (cur.trim()) out.push(cur);
	return out;
}

// Firma larga → multilínea, un parámetro por línea (como el hover de Python):
//   fn crear(
//       titulo: string,
//       filas: list
//   ) -> dict
function formatSignature(sig) {
	const open = sig.indexOf('(');
	const close = sig.lastIndexOf(')');
	if (open < 0 || close < open) return sig;
	const inner = sig.slice(open + 1, close);
	const tail = sig.slice(close + 1);
	// Firmas compuestas ("range(n) | range(ini, fin)") o con llamadas anidadas → tal cual
	if (inner.includes('(') || tail.includes('(')) return sig;
	const params = splitParams(inner);
	if (params.length < 2) return sig;
	if (params.length < 4 && sig.length <= 48) return sig;
	return sig.slice(0, open) + '(\n'
		+ params.map(p => '    ' + p.trim()).join(',\n')
		+ '\n)' + tail;
}

// Pinta la firma a partir de los datos ESTRUCTURADOS que manda el compilador
// (`params` con nombre/tipo/opcional y `returns`), no partiendo la cadena.
//
// La diferencia se nota en las firmas con listas o dicts dentro, como
// `gui.fields([["Etiqueta", "valor"], …], opts?)`: troceando texto por comas
// había que rendirse y enseñarlas de una tirada, porque partirlas las rompía.
// Con los parámetros ya separados por el compilador eso no puede pasar.
//
// Se reparte igual que Pylance: corta cuando hay muchos parámetros o la línea se
// va de largo, y se queda en una sola cuando cabe.
function renderStructuredSignature(entry) {
	const params = entry.params || [];
	const head = entry.signature.slice(0, entry.signature.indexOf('('));
	if (!head || params.length === 0) return formatSignature(entry.signature);

	const partes = params.map(p => {
		const opt = p.optional ? '?' : '';
		return p.type ? `${p.name}${opt}: ${p.type}` : `${p.name}${opt}`;
	});
	const ret = entry.returns ? ` -> ${entry.returns}` : '';
	const unaLinea = `${head}(${partes.join(', ')})${ret}`;

	if (partes.length < 4 && unaLinea.length <= 72) return unaLinea;
	return `${head}(\n    ${partes.join(',\n    ')}\n)${ret}`;
}

// Construye el markdown de hover de una entrada del registro (estilo Python/Pylance):
// la clase del símbolo va como prefijo dentro del bloque de código, p.ej.
// (módulo gui) gui.field(placeholder, {id?, ...estilo})
function renderBuiltinEntry(entry) {
	const tag = entry.kind === 'keyword' ? 'palabra clave'
		: entry.kind === 'builtin' ? 'función incorporada'
		: entry.kind === 'method'  ? `método de ${entry.owner}`
		: entry.owner ? `módulo ${entry.owner}` : '';
	const firma = renderStructuredSignature(entry);
	let md = `\`\`\`orion\n${tag ? `(${tag}) ` : ''}${firma}\n\`\`\`\n\n${entry.description}\n`;

	// Los parámetros con tipo se repiten en una lista bajo la descripción: en la
	// firma se leen de corrido y aquí se ven uno a uno, que es donde se mira
	// cuando la duda es "¿este cuál era?". Solo se muestra si hay tipos; sin
	// ellos la lista sería repetir los nombres sin aportar nada.
	const conTipo = (entry.params || []).filter(p => p.type);
	if (conTipo.length > 0) {
		md += '\n' + conTipo
			.map(p => `- \`${p.name}\`: *${p.type}*${p.optional ? ' — opcional' : ''}`)
			.join('\n') + '\n';
	}
	if (entry.example) md += `\n**Ejemplo:**\n\`\`\`orion\n${entry.example}\n\`\`\`\n`;
	return md;
}

//   Multi-file symbol resolver                         
// Cache: filePath → Map<name, symbolInfo>
const _fileSymbolCache = new Map();

function _loadExternalSymbols(filePath) {
	if (_fileSymbolCache.has(filePath)) return _fileSymbolCache.get(filePath);
	const result = new Map();
	try {
		const text = fs.readFileSync(filePath, 'utf8');
		const lines = text.split(/\r?\n/);
		lines.forEach((line, i) => {
			const t = line.trim();
			const fnM = t.match(/^(?:async\s+)?fn\s+(\w+)\s*\(([^)]*)\)(?:\s*->\s*(\w+))?/);
			if (fnM) {
				result.set(fnM[1], {
					name: fnM[1], type: 'function',
					signature: `fn ${fnM[1]}(${fnM[2]})${fnM[3] ? ' -> ' + fnM[3] : ''}`,
					returnType: fnM[3] || 'auto', line: i,
					documentation: `Importado desde \`${path.basename(filePath)}\``,
					params: fnM[2] ? fnM[2].split(',').map(p => {
						const pm = p.trim().match(/^(\w+)(?:\s*:\s*(\w+))?/);
						return pm ? { name: pm[1], type: pm[2] || 'any' } : { name: p.trim(), type: 'any' };
					}) : [],
				});
			}
			const shM = t.match(/^shape\s+([A-Za-z_]\w*)/);
			if (shM) {
				result.set(shM[1], {
					name: shM[1], type: 'shape',
					signature: `shape ${shM[1]}`,
					documentation: `Shape importado desde \`${path.basename(filePath)}\``,
					line: i, params: [],
				});
			}
			const cM = t.match(/^const\s+(\w+)\s*(?::\s*(\w+))?\s*=\s*(.+)/);
			if (cM) {
				result.set(cM[1], {
					name: cM[1], type: 'variable',
					dataType: cM[2] || 'auto', keyword: 'const',
					documentation: `Constante importada desde \`${path.basename(filePath)}\` — valor: \`${cM[3].trim()}\``,
					line: i, mutable: false,
				});
			}
		});
	} catch { /* file not readable */ }
	_fileSymbolCache.set(filePath, result);
	// Invalidate cache when file changes
	try {
		fs.watch(filePath, { persistent: false }, () => _fileSymbolCache.delete(filePath));
	} catch { /* ok */ }
	return result;
}

function resolveImportedSymbols(docUri, text) {
	const imported = new Map();
	const docPath = docUri.startsWith('file:///')
		? decodeURIComponent(docUri.replace(/^file:\/\/\/?/, '').replace(/\//g, path.sep))
		: docUri;
	const docDir = path.dirname(docPath);

	for (const m of text.matchAll(/^use\s+["']?([^"'\s\r\n]+)["']?(?:\s+as\s+(\w+))?/gm)) {
		const raw = m[1].trim();
		const alias = m[2] || null;
		const candidates = [
			path.resolve(docDir, raw + '.orx'),
			path.resolve(docDir, raw),
			path.resolve(docDir, '..', 'packages', raw + '.orx'),
			path.resolve(docDir, '..', raw + '.orx'),
		];
		for (const candidate of candidates) {
			try {
				fs.accessSync(candidate);
				const extSymbols = _loadExternalSymbols(candidate);
				const modLabel = alias || raw.split('/').pop().replace(/\.(orx|or|orion)$/, '');
				// Add all exported symbols under module namespace AND directly
				for (const [name, sym] of extSymbols) {
					imported.set(`${modLabel}.${name}`, { ...sym, documentation: sym.documentation });
					if (!imported.has(name)) imported.set(name, sym);
				}
				break;
			} catch { /* try next */ }
		}
	}
	return imported;
}

// Firmas de todas las funciones builtin reales de Orion (según builtins.rs)
const BUILTIN_SIGNATURES = {
	'len':     { params: ['x'],                     ret: 'int',    doc: 'Longitud de string, list o dict.' },
	'str':     { params: ['val'],                   ret: 'string', doc: 'Convierte `val` a string.' },
	'int':     { params: ['val'],                   ret: 'int',    doc: 'Convierte `val` a entero.' },
	'float':   { params: ['val'],                   ret: 'float',  doc: 'Convierte `val` a flotante.' },
	'bool':    { params: ['val'],                   ret: 'bool',   doc: 'Convierte `val` a booleano.' },
	'type':    { params: ['val'],                   ret: 'string', doc: 'Retorna el nombre del tipo de `val`.' },
	'keys':    { params: ['dict'],                  ret: 'list',   doc: 'Retorna las claves de un dict.' },
	'values':  { params: ['dict'],                  ret: 'list',   doc: 'Retorna los valores de un dict.' },
	'range':   { params: ['start_or_n', 'end?', 'step?'], ret: 'list', doc: 'Genera una lista de enteros.' },
	'list':    { params: ['x'],                     ret: 'list',   doc: 'Convierte `x` a lista.' },
	'abs':     { params: ['x'],                     ret: 'number', doc: 'Valor absoluto de `x`.' },
	'max':     { params: ['...args'],               ret: 'number', doc: 'Valor máximo entre los argumentos.' },
	'min':     { params: ['...args'],               ret: 'number', doc: 'Valor mínimo entre los argumentos.' },
	'sum':     { params: ['...args'],               ret: 'number', doc: 'Suma de los argumentos.' },
	'round':   { params: ['f', 'digits?'],          ret: 'float',  doc: 'Redondea `f` a `digits` decimales.' },
	'floor':   { params: ['x'],                     ret: 'int',    doc: 'Redondea hacia abajo → int.' },
	'ceil':    { params: ['x'],                     ret: 'int',    doc: 'Redondea hacia arriba → int.' },
	'sqrt':    { params: ['x'],                     ret: 'float',  doc: 'Raíz cuadrada de `x`.' },
	'pow':     { params: ['base', 'exp'],           ret: 'float',  doc: 'Potencia: `base` elevado a `exp`.' },
	'upper':   { params: ['str'],                   ret: 'string', doc: 'Convierte string a mayúsculas.' },
	'lower':   { params: ['str'],                   ret: 'string', doc: 'Convierte string a minúsculas.' },
	'strip':   { params: ['str'],                   ret: 'string', doc: 'Elimina espacios al inicio y fin.' },
	'reverse': { params: ['x'],                     ret: 'any',    doc: 'Invierte un string o lista.' },
	'input':   { params: ['prompt?'],               ret: 'string', doc: 'Lee una línea de stdin.' },
	'show':    { params: ['val', '...extra'],       ret: 'null',   doc: 'Imprime `val` en stdout.' },
	'assert':  { params: ['cond', 'msg?'],          ret: 'null',   doc: 'Falla con error si `cond` es falso.' },
};

// Clase para análisis semántico y sintáctico mejorada
class OrionAnalyzer {
	constructor() {
		this.symbols = new Map();
		this.scopes = ["global"];
		this.usedVariables = new Set();
		// Patrones de sintaxis dinámicos
		this.patterns = {
			function: /^fn\s+(\w+)\s*\(([^)]*)\)(\s*->\s*(\w+))?/,
			variable: /^(let|var|const)\s+(\w+)(\s*:\s*(\w+))?\s*=/,
			assignment: /^(\w+)\s*=/,
			call: /(\w+)\s*\(/g,
			usage: /\b(\w+)\b/g,
		};
		// Nuevos patrones para análisis sintáctico
		this.syntaxPatterns = {
			brackets: {
				open: /[\(\[\{]/g,
				close: /[\)\]\}]/g,
			},
			strings: {
				double: /"([^"\\]|\\.)*"/g,
				single: /'([^'\\]|\\.)*'/g,
				unclosedDouble: /"([^"\\]|\\.)*$/,
				unclosedSingle: /'([^'\\]|\\.)*$/,
			},
			controlFlow: {
				if: /^if\s+.+\s*\{?$/,
				else: /^else\s*\{?$/,
				while: /^while\s+.+\s*\{?$/,
				for: /^for\s+.+\s*\{?$/,
			},
			declarations: {
				invalidFunction: /^fn\s+(\w+)?\s*\([^)]*$/,
				invalidVariable: /^(let|var|const)\s*$/,
				invalidAssignment: /^\w+\s*=\s*$/,
			},
		};
	}

	// Análisis completamente dinámico
	analyze(document) {
		this.symbols.clear();
		this.usedVariables.clear();
		const text = document.getText();
		const lines = text.split(/\r?\n/);

		// Fase 1: Detectar declaraciones automáticamente
		this.detectDeclarations(lines);

		// Fase 2: Detectar uso de símbolos
		this.detectUsage(lines);

		// Fase 3: Analizar tipos y scope
		this.analyzeTypes(lines);

		return this.symbols;
	}

	// Parsea "name: type = default" → { name, type }
	_parseParam(raw) {
		const m = raw.trim().match(/^(\w+)(?:\s*:\s*(\w+))?(?:\s*=.*)?$/);
		return m ? { name: m[1], type: m[2] || 'any' } : { name: raw.trim(), type: 'any' };
	}

	// Infiere el tipo de un literal en el lado derecho de una asignación.
	// Devuelve null si no es un literal reconocible (expresión, llamada…).
	_inferLiteralType(rhs) {
		const s = (rhs || '').trim();
		if (!s) return null;
		if (/^-?\d+$/.test(s)) return 'int';
		if (/^-?(?:\d+\.\d*|\.\d+)(?:e-?\d+)?$/i.test(s)) return 'float';
		if (s.startsWith('"')) return 'string';
		if (s === 'yes' || s === 'no') return 'bool';
		if (s === 'null') return 'null';
		if (s.startsWith('[')) return 'list';
		if (s.startsWith('{')) return 'dict';
		if (/^fn\s*\(/.test(s)) return 'fn';
		const inst = s.match(/^([A-Z]\w*)\s*\(/); // Shape(...) → instancia
		if (inst) return inst[1];
		return null;
	}

	// Recorte del valor inicial para mostrarlo en el hover (una sola línea).
	_previewValue(rhs) {
		const s = (rhs || '').trim();
		if (!s) return null;
		return s.length > 40 ? s.slice(0, 37) + '…' : s;
	}

	detectDeclarations(lines) {
		const RESERVED = new Set([
			'if','else','elsif','while','for','in','return','break','continue',
			'fn','const','shape','act','use','attempt','handle','show','think',
			'learn','sense','yes','no','null','match','spawn','await','async',
			'using','true','false','and','or','not','is','error','ask','read',
			'write','append','serve','route','with','choices','take','as',
			'on_create','on_event','on_error','me','adapt','embed','predict','train',
		]);

		let currentShape = null; // rastrear shape activo para asociar acts
		let depth = 0;           // profundidad de llaves (heurística sin strings)

		lines.forEach((line, i) => {
			const trimmed = line.trim();
			if (!trimmed || trimmed.startsWith('--')) return;

			// Profundidad ANTES de esta línea (para saber a qué nivel pertenece)
			const depthBefore = depth;
			const sinStrings = trimmed.replace(/"(?:[^"\\]|\\.)*"/g, '');
			depth += (sinStrings.match(/\{/g) || []).length - (sinStrings.match(/\}/g) || []).length;
			if (depth < 0) depth = 0;
			if (currentShape && depth === 0 && depthBefore > 0) {
				// se cerró el bloque del shape
				const wasShapeLine = trimmed.startsWith('shape ');
				if (!wasShapeLine) currentShape = null;
			}

			// fn [async] nombre(params) [-> tipo] {
			const fnMatch = trimmed.match(/^(?:async\s+)?fn\s+(\w+)\s*\(([^)]*)\)(?:\s*->\s*(\w+))?\s*\{?/);
			if (fnMatch) {
				const name = fnMatch[1];
				const rawParams = fnMatch[2].trim();
				const retType = fnMatch[3] || 'auto';
				const paramList = rawParams ? rawParams.split(',').map(p => this._parseParam(p)) : [];
				const sigStr = `fn ${name}(${rawParams})${retType !== 'auto' ? ' -> ' + retType : ''}`;
				this.symbols.set(name, {
					name, type: 'function',
					signature: sigStr,
					returnType: retType,
					line: i,
					documentation: null,
					params: paramList,
				});
				paramList.forEach(p => {
					if (!RESERVED.has(p.name)) {
						this.symbols.set(p.name, {
							name: p.name, type: 'variable',
							dataType: p.type, keyword: 'param',
							line: i, mutable: false, implicit: false, used: true,
						});
					}
				});
				return;
			}

			// act nombre(params) [-> tipo]  (método de shape)
			const actMatch = trimmed.match(/^act\s+(\w+)\s*\(([^)]*)\)(?:\s*->\s*(\w+))?\s*\{?/);
			if (actMatch) {
				const name = actMatch[1];
				const rawParams = actMatch[2].trim();
				const retType = actMatch[3] || 'auto';
				const paramList = rawParams ? rawParams.split(',').map(p => this._parseParam(p)) : [];
				const sigStr = `act ${name}(${rawParams})${retType !== 'auto' ? ' -> ' + retType : ''}`;
				this.symbols.set(name, {
					name, type: 'function',
					signature: sigStr,
					returnType: retType,
					line: i,
					documentation: currentShape ? `Método de \`${currentShape}\`` : 'Método de shape',
					params: paramList,
					parentShape: currentShape,
				});
				// El shape acumula sus métodos → hover del shape con carta completa
				if (currentShape) {
					const sh = this.symbols.get(currentShape);
					if (sh && Array.isArray(sh.acts)) sh.acts.push(sigStr);
				}
				paramList.forEach(p => {
					if (!RESERVED.has(p.name)) {
						this.symbols.set(p.name, {
							name: p.name, type: 'variable',
							dataType: p.type, keyword: 'param',
							line: i, mutable: false, implicit: false, used: true,
						});
					}
				});
				return;
			}

			// shape NombreShape {
			const shapeMatch = trimmed.match(/^shape\s+([A-Za-z_][A-Za-z0-9_]*)/);
			if (shapeMatch) {
				currentShape = shapeMatch[1];
				this.symbols.set(shapeMatch[1], {
					name: shapeMatch[1], type: 'shape',
					signature: `shape ${shapeMatch[1]}`,
					line: i,
					documentation: null,
					params: [],
					fields: [], acts: [], bases: [], ctor: null,
				});
				return;
			}

			// Dentro del cuerpo de un shape (nivel 1): using / campos / on_create
			if (currentShape && depthBefore === 1) {
				const sh = this.symbols.get(currentShape);
				const um = trimmed.match(/^using\s+([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)/);
				if (um && sh) {
					sh.bases.push(...um[1].split(',').map(s => s.trim()));
					sh.signature = `shape ${currentShape}  «using ${sh.bases.join(', ')}»`;
					return;
				}
				const oc = trimmed.match(/^on_create\s*\(([^)]*)\)/);
				if (oc && sh) { sh.ctor = oc[1].trim(); return; }
				const fm = trimmed.match(/^([a-z_]\w*)\s*:\s*(.+)$/);
				if (fm && sh && !RESERVED.has(fm[1])) {
					sh.fields.push({ name: fm[1], def: fm[2].trim().slice(0, 30) });
					return;
				}
			}

			// const nombre [: tipo] = valor
			const constMatch = trimmed.match(/^const\s+(\w+)\s*(?::\s*(\w+))?\s*=\s*(.*)$/);
			if (constMatch) {
				this.symbols.set(constMatch[1], {
					name: constMatch[1], type: 'variable',
					dataType: constMatch[2] || this._inferLiteralType(constMatch[3]) || 'auto',
					keyword: 'const', preview: this._previewValue(constMatch[3]),
					line: i, mutable: false, implicit: false, used: false,
				});
				return;
			}

			// nombre: tipo = valor  (typed assignment)
			const typedMatch = trimmed.match(/^(\w+)\s*:\s*(\w+)\s*=\s*(.*)$/);
			if (typedMatch && !RESERVED.has(typedMatch[1])) {
				this.symbols.set(typedMatch[1], {
					name: typedMatch[1], type: 'variable',
					dataType: typedMatch[2], keyword: '',
					preview: this._previewValue(typedMatch[3]),
					line: i, mutable: true, implicit: false, used: false,
				});
				return;
			}

			// nombre = valor  (sin tipo, sin +=/-= ni ==)
			const varMatch = trimmed.match(/^(\w+)\s*=(?![=>])\s*(.*)$/);
			if (varMatch && !RESERVED.has(varMatch[1]) && !this.symbols.has(varMatch[1])) {
				this.symbols.set(varMatch[1], {
					name: varMatch[1], type: 'variable',
					dataType: this._inferLiteralType(varMatch[2]) || 'auto', keyword: '',
					preview: this._previewValue(varMatch[2]),
					line: i, mutable: true, implicit: true, used: false,
				});
			}

			// for var [: type] in expr
			const forMatch = trimmed.match(/^for\s+(\w+)(?:\s*:\s*(\w+))?\s+in\s+/);
			if (forMatch && !RESERVED.has(forMatch[1])) {
				this.symbols.set(forMatch[1], {
					name: forMatch[1], type: 'variable',
					dataType: forMatch[2] || 'any', keyword: 'for',
					line: i, mutable: false, implicit: true, used: true,
				});
			}

			// use moduleName [as alias] [take [...]]
			const useMatch = trimmed.match(/^use\s+(?:"[^"]*"|\w+)(?:\s+as\s+(\w+))?/);
			if (useMatch) {
				// nombre del módulo: último segmento del path o el alias
				const moduleName = useMatch[1] || trimmed.replace(/^use\s+(?:"[^"]*"|\w+)/, '').trim().split(/\s+/)[0] ||
					trimmed.match(/use\s+(?:"([^"]+)"|\b(\w+)\b)/)?.[1]?.split('/').pop()?.replace(/\.(orx|or|orion)$/, '') ||
					trimmed.match(/use\s+(\w+)/)?.[1];
				if (moduleName && !RESERVED.has(moduleName)) {
					this.symbols.set(moduleName, {
						name: moduleName, type: 'variable',
						dataType: 'module', keyword: 'use',
						line: i, mutable: false, implicit: false, used: true,
					});
				}
			}
		});
	}

	detectUsage(lines) {
		lines.forEach((line) => {
			const trimmed = line.trim();
			if (!trimmed || trimmed.startsWith('--')) return;
			const words = trimmed.match(/\b\w+\b/g) || [];
			words.forEach((word) => {
				const sym = this.symbols.get(word);
				if (sym) sym.used = true;
			});
		});
	}

	analyzeTypes(lines) {
		// La inferencia de tipos se captura en detectDeclarations
	}

	getCompletions(context, currentLine) {
		const completions = [];
		const added = new Set();
		const block = context.block || 'global';

		//   Member access (obj.): filtrar por campos/métodos del shape
		if (context.type === 'member' && context.object) {
			const objSym = this.symbols.get(context.object);
			const shapeName = objSym?.dataType;
			const shapeSym = shapeName ? this.symbols.get(shapeName) : null;
			if (shapeSym && shapeSym.type === 'shape') {
				if (Array.isArray(shapeSym.fields)) {
					shapeSym.fields.forEach(f => {
						completions.push({
							label: f.name,
							kind: CompletionItemKind.Field,
							detail: `${f.name}: ${f.type || 'auto'}`,
							sortText: '0_' + f.name,
						});
					});
				}
				if (Array.isArray(shapeSym.acts)) {
					shapeSym.acts.forEach(a => {
						completions.push({
							label: a.name,
							kind: CompletionItemKind.Method,
							detail: a.signature || a.name,
							insertText: `${a.name}($1)`,
							insertTextFormat: 2,
							sortText: '1_' + a.name,
						});
					});
				}
				// Si tenemos info del shape, devolvemos solo sus miembros
				if (completions.length > 0) return completions;
			}

			// Módulo conocido (gui., state., json.…) → sus funciones del registro,
			// con firma y doc (igual que Pylance al escribir `os.`).
			if (knownModules.has(context.object)) {
				const fns = [];
				for (const e of builtinsByQualified.values()) {
					if (e.owner === context.object && e.kind === 'module') {
						fns.push({
							label: e.name,
							kind: CompletionItemKind.Method,
							detail: e.signature,
							documentation: { kind: 'markdown', value: renderBuiltinEntry(e) },
							insertText: `${e.name}($1)`,
							insertTextFormat: 2,
							sortText: '0_' + e.name,
						});
					}
				}
				if (fns.length > 0) return fns;
			}
			// Sin info de tipo — caemos al flujo general
		}

		//   Completions específicas por bloque
		if (block === 'shape') {
			// Dentro de shape { }: solo act, on_create y tipos de campo
			[
				{ label: 'act', insertText: 'act ${1:nombre}(${2:params}) {\n    $0\n}', detail: 'Método del shape' },
				{ label: 'on_create', insertText: 'on_create(${1:params}) {\n    $0\n}', detail: 'Constructor del shape' },
			].forEach(item => {
				added.add(item.label);
				completions.push({ ...item, kind: CompletionItemKind.Keyword, insertTextFormat: 2 });
			});
			['int','float','string','bool','list','dict','any','auto'].forEach(t => {
				added.add(t);
				completions.push({ label: t, kind: CompletionItemKind.TypeParameter, detail: `Campo de tipo ${t}` });
			});
			// También incluir símbolos y builtins generales debajo
		}

		if (block === 'attempt') {
			completions.push({
				label: 'handle',
				kind: CompletionItemKind.Keyword,
				insertText: 'handle ${1:error} {\n    $0\n}',
				insertTextFormat: 2,
				detail: 'Capturar error del attempt',
				sortText: '0_handle',
			});
			added.add('handle');
		}

		if (block === 'serve') {
			['GET','POST','PUT','DELETE','PATCH'].forEach(m => {
				const label = `route ${m}`;
				completions.push({
					label,
					kind: CompletionItemKind.Snippet,
					insertText: `route "${m} \${1:/path}" {\n    $0\n}`,
					insertTextFormat: 2,
					detail: `Ruta ${m}`,
					sortText: `0_${m}`,
				});
				added.add(label);
			});
			completions.push({
				label: 'route',
				kind: CompletionItemKind.Keyword,
				insertText: 'route "${1:GET} ${2:/path}" {\n    $0\n}',
				insertTextFormat: 2,
				detail: 'Definir ruta HTTP',
				sortText: '0_route',
			});
			added.add('route');
		}

		//   Símbolos del documento                      
		this.symbols.forEach((symbol, name) => {
			if (added.has(name)) return;
			added.add(name);
			if (symbol.type === 'function' || symbol.type === 'shape') {
				const paramStr = Array.isArray(symbol.params)
					? symbol.params.map(p => `${p.name}: ${p.type}`).join(', ')
					: '';
				completions.push({
					label: name,
					kind: symbol.type === 'shape' ? CompletionItemKind.Class : CompletionItemKind.Function,
					detail: symbol.signature || `${name}(${paramStr})`,
					documentation: { kind: 'markdown', value: symbol.documentation || `Definido en línea ${symbol.line + 1}` },
					insertText: symbol.type === 'shape' ? name : `${name}($1)`,
					insertTextFormat: 2,
				});
			} else {
				completions.push({
					label: name,
					kind: CompletionItemKind.Variable,
					detail: `${name}: ${symbol.dataType || 'auto'}`,
					documentation: `${symbol.keyword || 'let'} ${name} • línea ${symbol.line + 1}`,
				});
			}
		});

		//   Funciones builtin                        
		Object.entries(BUILTIN_SIGNATURES).forEach(([name, sig]) => {
			if (added.has(name)) return;
			added.add(name);
			completions.push({
				label: name,
				kind: CompletionItemKind.Function,
				detail: `${name}(${sig.params.join(', ')}) → ${sig.ret}`,
				documentation: { kind: 'markdown', value: sig.doc },
				insertText: `${name}($1)`,
				insertTextFormat: 2,
			});
		});

		//   Keywords con snippets
		const _KW_SNIPPETS = {
			'fn':      { insertText: 'fn ${1:nombre}(${2:params}) {\n\t$0\n}',                        detail: 'Definir función' },
			'async':   { insertText: 'async fn ${1:nombre}(${2:params}) {\n\t$0\n}',                  detail: 'Función async' },
			'if':      { insertText: 'if ${1:cond} {\n\t$0\n}',                                       detail: 'Condicional' },
			'else':    { insertText: 'else {\n\t$0\n}',                                                detail: 'Rama else' },
			'for':     { insertText: 'for ${1:x} in ${2:lista} {\n\t$0\n}',                           detail: 'Bucle for..in' },
			'while':   { insertText: 'while ${1:cond} {\n\t$0\n}',                                    detail: 'Bucle while' },
			'shape':   { insertText: 'shape ${1:Nombre} {\n\t${2:campo}: ${3:tipo}\n}',               detail: 'Definir shape' },
			'act':     { insertText: 'act ${1:nombre}(${2:params}) {\n\t$0\n}',                       detail: 'Método de shape' },
			'attempt': { insertText: 'attempt {\n\t$1\n} handle ${2:err} {\n\t$0\n}',                detail: 'Bloque try/catch' },
			'match':   { insertText: 'match ${1:expr} {\n\t${2:caso} => $3,\n}',                      detail: 'Match expression' },
			'use':     { insertText: 'use "${1:modulo}"',                                              detail: 'Importar módulo' },
			'serve':   { insertText: 'serve {\n\troute "GET ${1:/path}" {\n\t\t$0\n\t}\n}',           detail: 'Servidor HTTP' },
			'spawn':   { insertText: 'spawn ${1:tarea}',                                               detail: 'Lanzar tarea async' },
			'await':   { insertText: 'await ${1:promesa}',                                             detail: 'Esperar promesa' },
			'return':  { insertText: 'return ${1:valor}',                                              detail: 'Retornar valor' },
			'show':    { insertText: 'show(${1:valor})',                                               detail: 'Imprimir en stdout' },
			'think':   { insertText: 'think "${1:prompt}"',                                            detail: 'Consulta IA' },
		};
		[
			'fn','if','else','for','while','in','return','break','continue',
			'const','shape','act','async','use','attempt','handle','error',
			'show','ask','read','write','append','spawn','await','serve','route',
			'think','learn','sense','match','using','is','on_create','take','as',
			'with','choices','and','or','not','yes','no','null','undefined',
		].forEach(kw => {
			if (added.has(kw)) return;
			added.add(kw);
			const snip = _KW_SNIPPETS[kw];
			if (snip) {
				completions.push({
					label: kw,
					kind: CompletionItemKind.Keyword,
					insertText: snip.insertText,
					insertTextFormat: 2,
					detail: snip.detail,
				});
			} else {
				completions.push({ label: kw, kind: CompletionItemKind.Keyword });
			}
		});

		//   Tipos                              
		['int','float','string','bool','list','dict','any','auto','void','number'].forEach(t => {
			if (added.has(t)) return;
			added.add(t);
			completions.push({ label: t, kind: CompletionItemKind.TypeParameter });
		});

		//   docs.json (complemento)                     
		Object.entries(docs).forEach(([name, entry]) => {
			if (added.has(name) || !/^\w+$/.test(name)) return;
			completions.push({
				label: name,
				kind: CompletionItemKind.Function,
				detail: entry.syntax || name,
				documentation: entry.description || '',
				insertText: `${name}($1)`,
				insertTextFormat: 2,
			});
		});

		return completions;
	}

	// NUEVO: Análisis sintáctico completo
	analyzeSyntax(document) {
		const text = document.getText();
		const lines = text.split(/\r?\n/);
		const diagnostics = [];

		// Pre-pase: enmascara TODO el contenido de strings (incluidos los que
		// abarcan varias líneas: """…""", r"…" y "…" con saltos de línea) y los
		// comentarios --, rastreando el estado entre líneas. Así los checks por
		// línea no analizan SQL/HTML embebido ni cuentan llaves/comillas que
		// viven dentro de un string. Un string abierto que nunca cierra queda en
		// `unterminated` para reportarlo una sola vez.
		const { maskedLines, unterminated } = this.maskStrings(lines);

		// Stack para rastrear paréntesis/corchetes/llaves
		const bracketStack = [];
		const bracketMap = { "(": ")", "[": "]", "{": "}" };
		const openBrackets = ["(", "[", "{"];
		const closeBrackets = [")", "]", "}"];

		lines.forEach((rawLine, lineIndex) => {
			const line = maskedLines[lineIndex];
			const trimmed = line.trim();
			if (!trimmed) return;

			// Línea "de completitud": igual que la enmascarada pero los strings y
			// comentarios (que maskStrings borra con espacios) se ven como un
			// token no-vacío. Los checks de "incompleto" la usan para no marcar
			// `x = "texto"` ni expresiones que terminan en string como si les
			// faltara el operando/valor (los strings SÍ son operandos válidos).
			const completeLine = this.buildCompletenessLine(rawLine, line);

			// 1. Verificar paréntesis/corchetes/llaves balanceados
			this.checkBracketBalance(line, lineIndex, bracketStack, diagnostics);

			// 2. Verificar strings sin cerrar
			this.checkUnclosedStrings(line, lineIndex, diagnostics);

			// 3. Verificar declaraciones malformadas
			this.checkMalformedDeclarations(line, lineIndex, diagnostics, completeLine);

			// 4. Verificar estructuras de control
			this.checkControlStructures(line, lineIndex, lines, diagnostics);

			// 5. Verificar sintaxis de funciones
			this.checkFunctionSyntax(line, lineIndex, diagnostics);

			// 6. Verificar operadores y expresiones
			this.checkOperatorsAndExpressions(line, lineIndex, diagnostics, completeLine);

			// 7. Verificar palabras clave inválidas
			this.checkInvalidKeywords(line, lineIndex, diagnostics);
		});

		// Verificar brackets no cerrados al final del documento
		bracketStack.forEach((bracket) => {
			diagnostics.push({
				severity: DiagnosticSeverity.Error,
				range: {
					start: { line: bracket.line, character: bracket.character },
					end: { line: bracket.line, character: bracket.character + 1 },
				},
				message: `"${bracket.char}" no fue cerrado`,
				code: "unclosed-bracket",
				source: "orion-syntax",
			});
		});

		// String abierto que no cerró antes del fin del documento (una sola vez).
		if (unterminated) {
			diagnostics.push({
				severity: DiagnosticSeverity.Error,
				range: {
					start: { line: unterminated.line, character: unterminated.character },
					end: { line: unterminated.line, character: (lines[unterminated.line] || "").length },
				},
				message: "String sin cerrar - falta la comilla de cierre",
				code: "unclosed-string",
				source: "orion-syntax",
			});
		}

		return diagnostics;
	}

	// Enmascara el contenido de strings (de una o varias líneas) y comentarios,
	// preservando la longitud de cada línea para no desplazar posiciones. Estados:
	// code | dq ("…") | sq ('…') | triple ("""…""") | raw (r"…"). Devuelve las
	// líneas enmascaradas y, si quedó un string abierto, dónde abrió.
	maskStrings(lines) {
		const maskedLines = [];
		let state = "code";
		let openPos = null;
		const isIdent = (ch) => ch !== undefined && /[A-Za-z0-9_]/.test(ch);

		for (let li = 0; li < lines.length; li++) {
			const src = lines[li];
			const out = src.split("");
			let i = 0;
			while (i < src.length) {
				const c = src[i];
				if (state === "code") {
					if (c === "-" && src[i + 1] === "-") {
						for (let j = i; j < src.length; j++) out[j] = " ";
						break;
					}
					if (c === '"' && src[i + 1] === '"' && src[i + 2] === '"') {
						state = "triple"; openPos = { line: li, character: i };
						out[i] = out[i + 1] = out[i + 2] = " "; i += 3; continue;
					}
					if (c === "r" && src[i + 1] === '"' && !isIdent(src[i - 1])) {
						state = "raw"; openPos = { line: li, character: i };
						out[i] = out[i + 1] = " "; i += 2; continue;
					}
					if (c === '"') { state = "dq"; openPos = { line: li, character: i }; out[i] = " "; i++; continue; }
					if (c === "'") { state = "sq"; openPos = { line: li, character: i }; out[i] = " "; i++; continue; }
					i++; continue;
				}
				if (state === "dq" || state === "sq") {
					const q = state === "dq" ? '"' : "'";
					if (c === "\\") { out[i] = " "; if (i + 1 < src.length) out[i + 1] = " "; i += 2; continue; }
					if (c === q) { out[i] = " "; state = "code"; i++; continue; }
					out[i] = " "; i++; continue;
				}
				if (state === "triple") {
					if (c === '"' && src[i + 1] === '"' && src[i + 2] === '"') {
						out[i] = out[i + 1] = out[i + 2] = " "; state = "code"; i += 3; continue;
					}
					out[i] = " "; i++; continue;
				}
				if (state === "raw") {
					if (c === '"') { out[i] = " "; state = "code"; i++; continue; }
					out[i] = " "; i++; continue;
				}
			}
			maskedLines.push(out.join(""));
		}
		return { maskedLines, unterminated: state !== "code" ? openPos : null };
	}

	// Verificar balance de paréntesis/corchetes/llaves
	checkBracketBalance(line, lineIndex, bracketStack, diagnostics) {
		const bracketMap = { "(": ")", "[": "]", "{": "}" };
		const openBrackets = ["(", "[", "{"];
		const closeBrackets = [")", "]", "}"];

		// Strip string content so brackets inside strings are not counted
		const stripped = line.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, (m) => ' '.repeat(m.length));

		for (let i = 0; i < stripped.length; i++) {
			const char = stripped[i];
			if (openBrackets.includes(char)) {
				bracketStack.push({
					char: char,
					line: lineIndex,
					character: i,
					expected: bracketMap[char],
				});
			} else if (closeBrackets.includes(char)) {
				if (bracketStack.length === 0) {
					diagnostics.push({
						severity: DiagnosticSeverity.Error,
						range: {
							start: { line: lineIndex, character: i },
							end: { line: lineIndex, character: i + 1 },
						},
						message: `"${char}" inesperado - no hay "${this.getMatchingOpen(
							char
						)}" correspondiente`,
						code: "unmatched-bracket",
						source: "orion-syntax",
					});
				} else {
					const lastOpen = bracketStack.pop();
					if (lastOpen.expected !== char) {
						diagnostics.push({
							severity: DiagnosticSeverity.Error,
							range: {
								start: { line: lineIndex, character: i },
								end: { line: lineIndex, character: i + 1 },
							},
							message: `Se esperaba "${lastOpen.expected}" pero se encontró "${char}"`,
							code: "mismatched-bracket",
							source: "orion-syntax",
						});
					}
				}
			}
		}
	}

	// Verificar strings sin cerrar.
	// Se ENMASCARAN (misma longitud, índices intactos) los strings completos de
	// ambos tipos — con soporte de escapes \" \' \\ — y el comentario inline --,
	// para que un apóstrofe dentro de "it's" o una comilla en un comentario no
	// den falsos positivos.
	checkUnclosedStrings(line, lineIndex, diagnostics) {
		const mask = (src, re) => src.replace(re, (m) => " ".repeat(m.length));
		let masked = mask(line, /"(?:[^"\\]|\\.)*"/g);
		masked = mask(masked, /'(?:[^'\\]|\\.)*'/g);
		// comentario inline: lo que sigue a -- fuera de strings no se analiza
		const commentIdx = masked.indexOf("--");
		if (commentIdx !== -1) masked = masked.slice(0, commentIdx);

		if (masked.includes('"')) {
			const startPos = masked.indexOf('"');
			diagnostics.push({
				severity: DiagnosticSeverity.Error,
				range: {
					start: { line: lineIndex, character: startPos },
					end: { line: lineIndex, character: line.length },
				},
				message: "String sin cerrar - falta comilla doble de cierre",
				code: "unclosed-string",
				source: "orion-syntax",
			});
		}

		if (masked.includes("'")) {
			const startPos = masked.indexOf("'");
			diagnostics.push({
				severity: DiagnosticSeverity.Error,
				range: {
					start: { line: lineIndex, character: startPos },
					end: { line: lineIndex, character: line.length },
				},
				message: "String sin cerrar - falta comilla simple de cierre",
				code: "unclosed-string",
				source: "orion-syntax",
			});
		}
	}

	// Construye la línea "de completitud": a partir de la línea enmascarada
	// (strings y comentarios → espacios), restituye como un token no-vacío ("0")
	// cada carácter que era string o comentario en el original. Así los checks de
	// operador/asignación incompletos ven los strings como operandos presentes y
	// no como huecos. Las líneas de solo-comentario ya se saltan antes (quedan
	// vacías tras enmascarar), así que aquí solo llegan líneas con código real.
	buildCompletenessLine(rawLine, maskedLine) {
		let out = "";
		for (let k = 0; k < rawLine.length; k++) {
			const rc = rawLine[k];
			const mc = maskedLine[k];
			// Enmascarado (era string/comentario) y no un espacio real → token.
			out += (mc === " " && rc !== " ") ? "0" : mc;
		}
		return out;
	}

	// Verificar declaraciones malformadas
	checkMalformedDeclarations(line, lineIndex, diagnostics, completeLine) {
		const trimmed = line.trim();
		// Para "asignación incompleta" usamos la línea de completitud: `x = "y"`
		// NO es incompleta (el string es el valor), pero enmascarado sería `x =`.
		const trimmedComplete = (completeLine ?? line).trim();
		if (this.syntaxPatterns.declarations.invalidFunction.test(trimmed)) {
			diagnostics.push({
				severity: DiagnosticSeverity.Error,
				range: {
					start: { line: lineIndex, character: 0 },
					end: { line: lineIndex, character: line.length },
				},
				message:
					"Declaración de función incompleta - faltan paréntesis de cierre",
				code: "incomplete-function",
				source: "orion-syntax",
			});
		}
		if (this.syntaxPatterns.declarations.invalidVariable.test(trimmed)) {
			diagnostics.push({
				severity: DiagnosticSeverity.Error,
				range: {
					start: { line: lineIndex, character: 0 },
					end: { line: lineIndex, character: line.length },
				},
				message:
					"Declaración de variable incompleta - falta nombre de variable",
				code: "incomplete-variable",
				source: "orion-syntax",
			});
		}
		if (this.syntaxPatterns.declarations.invalidAssignment.test(trimmedComplete)) {
			diagnostics.push({
				severity: DiagnosticSeverity.Error,
				range: {
					start: { line: lineIndex, character: 0 },
					end: { line: lineIndex, character: line.length },
				},
				message: "Asignación incompleta - falta valor",
				code: "incomplete-assignment",
				source: "orion-syntax",
			});
		}
	}

	// Verificar estructuras de control
	checkControlStructures(line, lineIndex, lines, diagnostics) {
		const trimmed = line.trim();
		if (trimmed === "if" || trimmed === "if {") {
			diagnostics.push({
				severity: DiagnosticSeverity.Error,
				range: {
					start: { line: lineIndex, character: 0 },
					end: { line: lineIndex, character: line.length },
				},
				message: "Estructura if incompleta - falta condición",
				code: "incomplete-if",
				source: "orion-syntax",
			});
		}
		if (trimmed === "while" || trimmed === "while {") {
			diagnostics.push({
				severity: DiagnosticSeverity.Error,
				range: {
					start: { line: lineIndex, character: 0 },
					end: { line: lineIndex, character: line.length },
				},
				message: "Estructura while incompleta - falta condición",
				code: "incomplete-while",
				source: "orion-syntax",
			});
		}
	}

	// Verificar sintaxis de funciones
	checkFunctionSyntax(line, lineIndex, diagnostics) {
		const trimmed = line.trim();
		if (trimmed.match(/^fn\s*\(/)) {
			diagnostics.push({
				severity: DiagnosticSeverity.Error,
				range: {
					start: { line: lineIndex, character: 0 },
					end: { line: lineIndex, character: line.length },
				},
				message:
					"Función sin nombre - las funciones deben tener un identificador",
				code: "unnamed-function",
				source: "orion-syntax",
			});
		}
	}

	// Verificar operadores y expresiones
	checkOperatorsAndExpressions(line, lineIndex, diagnostics, completeLine) {
		const trimmed = line.trim();
		// La línea de completitud evita el falso positivo de expresiones que
		// terminan en un string (p.ej. `show a + " texto"`), donde el string
		// enmascarado dejaría un operador colgante aparente.
		const trimmedComplete = (completeLine ?? line).trim();
		if (trimmedComplete.match(/[+\-*\/=<>!&|]+$/)) {
			diagnostics.push({
				severity: DiagnosticSeverity.Error,
				range: {
					start: { line: lineIndex, character: line.length - 1 },
					end: { line: lineIndex, character: line.length },
				},
				message: "Operador incompleto - falta operando",
				code: "incomplete-operator",
				source: "orion-syntax",
			});
		}
		// Count = signs outside strings and function-call arguments (keyword args use = too)
		const lineNoStrings = trimmed.replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '');
		const isInsideFnCall = /\w+\s*\(/.test(lineNoStrings);
		const eqCount = (lineNoStrings.match(/(?<![=!<>])=(?![=>])/g) || []).length;
		if (eqCount > 1 && !lineNoStrings.includes("==") && !lineNoStrings.includes("!=") && !isInsideFnCall) {
			diagnostics.push({
				severity: DiagnosticSeverity.Error,
				range: {
					start: { line: lineIndex, character: 0 },
					end: { line: lineIndex, character: line.length },
				},
				message: "Múltiples asignaciones en una línea no permitidas",
				code: "multiple-assignment",
				source: "orion-syntax",
			});
		}
	}

	// Verificar palabras clave inválidas
	checkInvalidKeywords(line, lineIndex, diagnostics) {
		const invalidKeywords = [
			"#",
			"//",
			";",
			// NOTE: "%" is a valid modulo operator in Orion — do NOT include it here
			"print(",
			"console.log",
			"cout",
			"printf",
		];
		const trimmed = line.trim();
		// Strip string literals so keywords inside strings (e.g. "https://...") are ignored
		const lineNoStrings = line
			.replace(/"(?:[^"\\]|\\.)*"/g, m => ' '.repeat(m.length))
			.replace(/'(?:[^'\\]|\\.)*'/g, m => ' '.repeat(m.length));
		// Strip inline comments so -- comment content is ignored
		const lineClean = lineNoStrings.replace(/\s--\s.*$/, '');
		invalidKeywords.forEach((invalid) => {
			if (lineClean.includes(invalid)) {
				let suggestion = "";
				switch (invalid) {
					case "#":
					case "//":
					case ";":
						suggestion = "Usa -- para comentarios";
						break;
					case "print(":
					case "console.log":
					case "cout":
					case "printf":
						suggestion = "Usa show() en Orion";
						break;
				}
				const charIdx = lineClean.indexOf(invalid);
				diagnostics.push({
					severity: DiagnosticSeverity.Warning,
					range: {
						start: { line: lineIndex, character: charIdx },
						end: {
							line: lineIndex,
							character: charIdx + invalid.length,
						},
					},
					message: `"${invalid}" no es válido en Orion. ${suggestion}`,
					code: "invalid-syntax",
					source: "orion-syntax",
				});
			}
		});
	}

	// Función auxiliar para obtener paréntesis de apertura correspondiente
	getMatchingOpen(closeBracket) {
		const map = { ")": "(", "]": "[", "}": "{" };
		return map[closeBracket] || "";
	}

	// Métodos para generar hover dinámico (estilo Pylance: la clase del símbolo
	// va como prefijo dentro del bloque de código — "(shape)", "(función)", …)
	generateDynamicHover(symbol) {
		let md = '';

		if (symbol.type === 'shape') {
			md += `\`\`\`orion\n(shape) ${symbol.signature}\n\`\`\`\n`;
			if (symbol.documentation) md += `\n${symbol.documentation}\n`;
			if (symbol.ctor) {
				md += `\n**Constructor:** \`on_create(${symbol.ctor})\`\n`;
			}
			if (Array.isArray(symbol.fields) && symbol.fields.length > 0) {
				md += `\n**Campos (${symbol.fields.length}):**\n`;
				symbol.fields.forEach(f => { md += `- \`${f.name}${f.def ? ': ' + f.def : ''}\`\n`; });
			}
			if (Array.isArray(symbol.acts) && symbol.acts.length > 0) {
				md += `\n**Métodos (${symbol.acts.length}):**\n`;
				symbol.acts.forEach(a => { md += `- \`${a}\`\n`; });
			}
			if (Array.isArray(symbol.bases) && symbol.bases.length > 0) {
				md += `\n**Compone (using):** ${symbol.bases.map(b => '`' + b + '`').join(', ')}\n`;
			}
			md += `\n Definido en línea ${symbol.line + 1}`;
		} else if (symbol.type === 'function') {
			const tag = symbol.parentShape ? `act de ${symbol.parentShape}`
				: (symbol.signature || '').startsWith('act') ? 'act' : 'función';
			md += `\`\`\`orion\n(${tag}) ${formatSignature(symbol.signature)}\n\`\`\`\n`;
			if (symbol.documentation) md += `\n${symbol.documentation}\n`;
			if (Array.isArray(symbol.params) && symbol.params.length > 0) {
				md += `\n**Parámetros:**\n`;
				symbol.params.forEach(p => { md += `- \`${p.name}: ${p.type}\`\n`; });
			}
			if (symbol.returnType && symbol.returnType !== 'auto') {
				md += `\n**Retorna:** \`${symbol.returnType}\`\n`;
			}
			md += `\n Definida en línea ${symbol.line + 1}`;
		} else if (symbol.keyword === 'use') {
			// Un import no es una variable: mismo trato que Pylance da a "(module) os".
			md += `\`\`\`orion\n(módulo) ${symbol.name}\n\`\`\`\n`;
			if (symbol.documentation) md += `\n${symbol.documentation}\n`;
			if (knownModules.has(symbol.name)) {
				const fns = [];
				for (const e of builtinsByQualified.values()) {
					if (e.owner === symbol.name && e.kind === 'module') fns.push(e.name);
				}
				if (fns.length > 0) {
					const shown = fns.slice(0, 8).map(f => '`' + f + '`').join(', ');
					md += `\n**Funciones (${fns.length}):** ${shown}${fns.length > 8 ? ', …' : ''}\n`;
				}
			}
			md += `\n Importado en línea ${symbol.line + 1}`;
		} else {
			const tag = symbol.keyword === 'const' ? 'constante'
				: symbol.keyword === 'param' ? 'parámetro' : 'variable';
			const val = symbol.preview ? ` = ${symbol.preview}` : '';
			md += `\`\`\`orion\n(${tag}) ${symbol.name}: ${symbol.dataType || 'auto'}${val}\n\`\`\`\n`;
			if (symbol.documentation) md += `\n${symbol.documentation}\n`;
			if (symbol.keyword !== 'const') md += `Variable ${symbol.mutable ? 'mutable' : 'inmutable'}`;
			if (symbol.implicit) md += ' (tipo inferido)';
			md += `\n\n Definida en línea ${symbol.line + 1}`;
			if (!symbol.used) md += `\n\n  No utilizada`;
		}

		return md;
	}

	// AJUSTADO PARA TU ESTRUCTURA DE docs.json
	generateBuiltinHover(word, entry) {
		let md = `**${word}**\n\n`;

		if (entry.syntax) {
			md += `\`\`\`orion\n${entry.syntax}\n\`\`\`\n\n`;
		}

		if (entry.description) {
			md += `${entry.description}\n\n`;
		}

		// Manejar parámetros si existen
		if (entry.params) {
			md += `**Parámetros:**\n`;
			if (typeof entry.params === "object") {
				Object.entries(entry.params).forEach(([param, desc]) => {
					md += `- \`${param}\`: ${desc}\n`;
				});
			} else if (Array.isArray(entry.params)) {
				entry.params.forEach((param) => {
					md += `- \`${param}\`\n`;
				});
			}
			md += `\n`;
		}

		if (entry.returns) {
			md += `**Retorna:** ${entry.returns}\n\n`;
		}

		if (entry.example) {
			md += `**Ejemplo:**\n\`\`\`orion\n${entry.example}\n\`\`\`\n`;
		}

		return md;
	}
}

const analyzer = new OrionAnalyzer();

// Función auxiliar para obtener la palabra bajo el cursor
function getWordAtPosition(document, position) {
	const line = document.getText({
		start: { line: position.line, character: 0 },
		end: { line: position.line + 1, character: 0 },
	});

	const beforeCursor = line.substring(0, position.character);
	const afterCursor = line.substring(position.character);

	const beforeMatch = beforeCursor.match(/[\w]+$/);
	const afterMatch = afterCursor.match(/^[\w]*/);

	const before = beforeMatch ? beforeMatch[0] : "";
	const after = afterMatch ? afterMatch[0] : "";

	return before + after;
}

// Si el cursor está sobre `objeto.miembro`, devuelve { object, member }. Si no, null.
function getMemberAtPosition(document, position) {
	const line = document.getText({
		start: { line: position.line, character: 0 },
		end: { line: position.line + 1, character: 0 },
	});
	const beforeCursor = line.substring(0, position.character);
	const afterCursor = line.substring(position.character);
	// objeto. + parte-antes-del-cursor del miembro
	const om = beforeCursor.match(/(\w+)\.(\w*)$/);
	if (!om) return null;
	const after = (afterCursor.match(/^\w*/) || [""])[0];
	return { object: om[1], member: om[2] + after };
}

// Busca la doc de un acceso a miembro `obj.member` en el registro de builtins.
// Si `obj` es un módulo conocido → "obj.member". Si no, prueba métodos de tipo
// (list/string/dict) que tengan ese nombre y los combina.
function lookupMember(object, member) {
	const exact = builtinsByQualified.get(`${object}.${member}`);
	if (exact) return [exact];
	if (knownModules.has(object)) return []; // módulo conocido pero método inexistente
	const hits = [];
	for (const owner of ["list", "string", "dict"]) {
		const e = builtinsByQualified.get(`${owner}.${member}`);
		if (e) hits.push(e);
	}
	return hits;
}

// Función para detectar el bloque actual escaneando hacia atrás desde el offset
function detectBlockContext(text, offset) {
	let depth = 0;
	for (let i = offset - 1; i >= 0; i--) {
		const ch = text[i];
		if (ch === '}') { depth++; continue; }
		if (ch !== '{') continue;
		if (depth > 0) { depth--; continue; }
		// Encontramos la llave de apertura del bloque actual
		const lineStart = text.lastIndexOf('\n', i) + 1;
		const blockLine = text.substring(lineStart, i).trim();
		if (/^shape\s+/.test(blockLine)) return 'shape';
		if (/^attempt\b/.test(blockLine)) return 'attempt';
		if (/^handle\b/.test(blockLine)) return 'handle';
		if (/^serve\b/.test(blockLine)) return 'serve';
		if (/^(?:async\s+)?fn\s+/.test(blockLine)) return 'function';
		if (/^act\s+/.test(blockLine)) return 'act';
		return 'block';
	}
	return 'global';
}

// Función para obtener contexto de completado
function getCompletionContext(document, position) {
	const text = document.getText();
	const offset = document.offsetAt(position);
	const blockCtx = detectBlockContext(text, offset);

	const line = document.getText({
		start: { line: position.line, character: 0 },
		end: { line: position.line, character: position.character },
	});

	const fullLine = document.getText({
		start: { line: position.line, character: 0 },
		end: { line: position.line + 1, character: 0 },
	});

	// Detectar si estamos después de un punto (acceso a miembro)
	if (line.match(/\w+\.\w*$/)) {
		return { type: "member", object: line.match(/(\w+)\.\w*$/)[1], block: blockCtx };
	}

	// Detectar si estamos en parámetros de función
	if (line.match(/\w+\([^)]*$/)) {
		return { type: "function_params", block: blockCtx };
	}

	return { type: "general", block: blockCtx, line: fullLine };
}

// Inicialización del servidor
connection.onInitialize((params) => {
	if (params.initializationOptions?.orionPath) {
		orionBin = params.initializationOptions.orionPath;
	}
	loadBuiltins(); // carga la typeshed del compilador (hover/autocompletado)
	return {
		capabilities: {
			textDocumentSync: 1,
			completionProvider: {
				resolveProvider: true,
				triggerCharacters: [".", "(", ",", " "],
			},
			signatureHelpProvider: {
				triggerCharacters: ["(", ","],
				retriggerCharacters: [",", " "],
			},
			hoverProvider: true,
			definitionProvider: true,
			referencesProvider: true,
			renameProvider: true,
			documentSymbolProvider: true,
			codeActionProvider: true,
			inlayHintProvider: true,
			documentFormattingProvider: true,
		},
	};
});

// Análisis cuando el documento cambia - EXPANDIDO
documents.onDidChangeContent((change) => {
	const text = change.document.getText();

	// Análisis semántico
	const symbols = analyzer.analyze(change.document);
	documentSymbols.set(change.document.uri, symbols);

	// NUEVO: Análisis sintáctico completo
	const syntaxDiagnostics = analyzer.analyzeSyntax(change.document);

	// Diagnósticos existentes + nuevos sintácticos
	const diagnostics = [...syntaxDiagnostics];
	const lines = text.split(/\r?\n/);

	// Comentarios inválidos (# // ;) → solo se permite `--`.
	// NOTA: las variables indefinidas las reporta el COMPILADOR real (orion --check),
	// que conoce todos los builtins, módulos, métodos y scoping. Antes había aquí un
	// heurístico regex ('x puede no estar definido') que daba falsos positivos y
	// obligaba a "añadir palabras a mano" — eliminado a favor de la verdad del compilador.
	lines.forEach((line, i) => {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith('--')) return; // skip empty lines and comments

		if (trimmed.match(/^(#|\/\/|;)/)) {
			diagnostics.push({
				severity: DiagnosticSeverity.Error,
				range: {
					start: { line: i, character: 0 },
					end: { line: i, character: trimmed.length },
				},
				message: `Solo se permite '--' para comentarios en Orion. Usa: -- ${trimmed.replace(
					/^[#\/;]+\s*/,
					""
				)}`,
				code: "invalid-comment",
				source: "orion-lsp",
				tags: [DiagnosticTag.Unnecessary],
			});
		}
	});

	// Guardamos diagnósticos de regex (análisis sintáctico rápido)
	documentDiagnostics.set(change.document.uri, diagnostics);

	// Emitimos los de regex inmediatamente para feedback rápido mientras el
	// compilador real aún no ha terminado
	const existingCompiler = documentCompilerDiagnostics.get(change.document.uri) || [];
	const compilerLines = new Set(existingCompiler.map(d => d.range.start.line));
	const syntaxOnly = diagnostics.filter(d => !compilerLines.has(d.range.start.line));
	connection.sendDiagnostics({
		uri: change.document.uri,
		diagnostics: [...existingCompiler, ...syntaxOnly],
	});

	// Lanzamos el check real del compilador con debounce (600 ms)
	scheduleCompilerCheck(change.document.uri, text);
	// Actualizamos símbolos desde el AST real (hover/definition precisos)
	scheduleSymbolsExtraction(change.document.uri, text);
});

// Poblar símbolos al abrir un archivo (sin necesidad de editar)
documents.onDidOpen((event) => {
	const text = event.document.getText();
	const symbols = analyzer.analyze(event.document);
	documentSymbols.set(event.document.uri, symbols);
	scheduleSymbolsExtraction(event.document.uri, text);
});

// Completado automático
connection.onCompletion((params) => {
	const document = documents.get(params.textDocument.uri);
	if (!document) return [];

	const context = getCompletionContext(document, params.position);
	const completions = analyzer.getCompletions(context, context.line || "");

	//   Multi-file: inject imported symbols                
	const imported = resolveImportedSymbols(params.textDocument.uri, document.getText());
	const added = new Set(completions.map(c => c.label));
	for (const [name, sym] of imported) {
		if (added.has(name)) continue;
		added.add(name);
		if (sym.type === 'function' || sym.type === 'shape') {
			const paramStr = Array.isArray(sym.params)
				? sym.params.map(p => `${p.name}: ${p.type}`).join(', ')
				: '';
			completions.push({
				label: name,
				kind: sym.type === 'shape' ? CompletionItemKind.Class : CompletionItemKind.Function,
				detail: sym.signature || `${name}(${paramStr})`,
				documentation: { kind: 'markdown', value: sym.documentation || '' },
				insertText: sym.type === 'shape' ? name : `${name}($1)`,
				insertTextFormat: 2,
				sortText: '5_' + name,
			});
		} else {
			completions.push({
				label: name,
				kind: CompletionItemKind.Variable,
				detail: `${name}: ${sym.dataType || 'auto'}`,
				documentation: { kind: 'markdown', value: sym.documentation || '' },
				sortText: '5_' + name,
			});
		}
	}

	return completions;
});

// Resolución de items de completion (requerido porque resolveProvider: true)
connection.onCompletionResolve((item) => item);

connection.onHover((params) => {
	const document = documents.get(params.textDocument.uri);
	if (!document) return null;

	const hoverMd = (value) => ({ contents: { kind: MarkupKind.Markdown, value } });

	// 0. Acceso a miembro `objeto.metodo` → registro del compilador (gui.field,
	//    state.persist, lista.map…). Es lo primero porque es lo más específico.
	const mem = getMemberAtPosition(document, params.position);
	if (mem && mem.member) {
		const hits = lookupMember(mem.object, mem.member);
		if (hits.length > 0) {
			return hoverMd(hits.map(renderBuiltinEntry).join('\n\n---\n\n'));
		}
	}

	const word = getWordAtPosition(document, params.position);
	if (!word) return null;

	// 1. Símbolos del documento (funciones/shapes/vars del usuario → su doc-comment)
	const symbols = documentSymbols.get(params.textDocument.uri) || new Map();
	if (symbols.has(word)) {
		return hoverMd(analyzer.generateDynamicHover(symbols.get(word)));
	}

	// 1b. Símbolos importados de otros archivos
	const importedSyms = resolveImportedSymbols(params.textDocument.uri, document.getText());
	if (importedSyms.has(word)) {
		return hoverMd(analyzer.generateDynamicHover(importedSyms.get(word)));
	}

	// 2. Registro de builtins: keywords y globales (la typeshed del compilador).
	//    Preferimos keyword/builtin/global sobre method para la palabra suelta.
	const named = builtinsByName.get(word);
	if (named && named.length > 0) {
		const best = named.find(e => e.kind === 'keyword' || e.kind === 'builtin')
			|| named.find(e => e.owner === '') || named[0];
		return hoverMd(renderBuiltinEntry(best));
	}

	// 3. Fallbacks legacy (por si el binario no expuso --builtins-json)
	if (BUILTIN_SIGNATURES[word]) {
		const sig = BUILTIN_SIGNATURES[word];
		return hoverMd(`\`\`\`orion\n(función incorporada) ${formatSignature(`${word}(${sig.params.join(', ')}) → ${sig.ret}`)}\n\`\`\`\n\n${sig.doc}`);
	}
	if (docs[word]) {
		return hoverMd(analyzer.generateBuiltinHover(word, docs[word]));
	}

	return null;
});

connection.onCodeAction((params) => {
	const document = documents.get(params.textDocument.uri);
	if (!document) return [];

	const actions = [];

	for (const diag of params.context.diagnostics) {
		const msg = diag.message;

		// Variable no utilizada → prefijo con _
		const unusedMatch = msg.match(/['"``](\w+)['"``].*no utilizada|variable\s+(\w+)\s+(?:no utilizada|unused)/i);
		if (unusedMatch) {
			const varName = unusedMatch[1] || unusedMatch[2];
			if (varName) {
				actions.push({
					title: `Ignorar: renombrar a _${varName}`,
					kind: CodeActionKind.QuickFix,
					diagnostics: [diag],
					isPreferred: true,
					edit: {
						changes: {
							[params.textDocument.uri]: [{
								range: diag.range,
								newText: `_${varName}`,
							}],
						},
					},
				});
			}
		}

		// Variable no declarada → insertar `let nombre = ...` antes de la línea
		const undeclaredMatch = msg.match(/variable\s+['"``](\w+)['"``]\s+(?:no declarada|not declared|undefined)/i);
		if (undeclaredMatch) {
			const varName = undeclaredMatch[1];
			const insertLine = diag.range.start.line;
			const lineText = document.getText({
				start: { line: insertLine, character: 0 },
				end: { line: insertLine + 1, character: 0 },
			});
			const indent = lineText.match(/^(\s*)/)?.[1] ?? '';
			actions.push({
				title: `Declarar: let ${varName} = ...`,
				kind: CodeActionKind.QuickFix,
				diagnostics: [diag],
				edit: {
					changes: {
						[params.textDocument.uri]: [{
							range: { start: { line: insertLine, character: 0 }, end: { line: insertLine, character: 0 } },
							newText: `${indent}let ${varName} = \n`,
						}],
					},
				},
			});
		}

		// Tipo faltante → añadir anotación
		const missingTypeMatch = msg.match(/se esperaba\s+tipo|expected\s+type/i);
		if (missingTypeMatch) {
			actions.push({
				title: 'Añadir anotación de tipo',
				kind: CodeActionKind.QuickFix,
				diagnostics: [diag],
				edit: {
					changes: {
						[params.textDocument.uri]: [{
							range: { start: diag.range.end, end: diag.range.end },
							newText: ': auto',
						}],
					},
				},
			});
		}

		// Paréntesis / llave sin cerrar → sugerir insertar al final de línea
		const unclosedMatch = msg.match(/sin cerrar|unclosed|bracket/i);
		if (unclosedMatch) {
			const closingMap = { '(': ')', '[': ']', '{': '}' };
			const openChar = msg.match(/[(\[{]/)?.[0];
			if (openChar) {
				const closeChar = closingMap[openChar];
				const lineEnd = diag.range.end;
				actions.push({
					title: `Insertar '${closeChar}' al final de la línea`,
					kind: CodeActionKind.QuickFix,
					diagnostics: [diag],
					edit: {
						changes: {
							[params.textDocument.uri]: [{
								range: { start: lineEnd, end: lineEnd },
								newText: closeChar,
							}],
						},
					},
				});
			}
		}
	}

	return actions;
});

connection.onDocumentSymbol((params) => {
	const symbols = documentSymbols.get(params.textDocument.uri) || new Map();
	const documentSymbols_result = [];

	symbols.forEach((symbol, name) => {
		documentSymbols_result.push({
			name: name,
			kind: symbol.type === "function" ? SymbolKind.Function
			    : symbol.type === "shape"    ? SymbolKind.Class
			    : SymbolKind.Variable,
			range: {
				start: { line: symbol.line, character: 0 },
				end: { line: symbol.line, character: name.length },
			},
			selectionRange: {
				start: { line: symbol.line, character: 0 },
				end: { line: symbol.line, character: name.length },
			},
			detail:
				(symbol.type === 'function' || symbol.type === 'shape')
					? (Array.isArray(symbol.params) ? symbol.params.map(p => `${p.name}: ${p.type}`).join(', ') : '') +
					  (symbol.returnType && symbol.returnType !== 'auto' ? ` -> ${symbol.returnType}` : '')
					: (symbol.dataType || 'auto'),
		});
	});

	return documentSymbols_result;
});

// ---------------------------------------------------------------------------
// Signature Help — muestra firma con parámetro activo al escribir func(
// ---------------------------------------------------------------------------
connection.onSignatureHelp((params) => {
	const document = documents.get(params.textDocument.uri);
	if (!document) return null;

	const pos = params.position;
	const lineText = document.getText({
		start: { line: pos.line, character: 0 },
		end: pos,
	});

	// Encontrar el último '(' sin cerrar para saber si estamos en un call
	let depth = 0;
	let callStart = -1;
	for (let i = lineText.length - 1; i >= 0; i--) {
		if (lineText[i] === ')') depth++;
		else if (lineText[i] === '(') {
			if (depth === 0) { callStart = i; break; }
			depth--;
		}
	}
	if (callStart < 0) return null;

	// Nombre de función antes del '('
	const beforeParen = lineText.substring(0, callStart);
	const fnNameMatch = beforeParen.match(/([a-zA-Z_]\w*)(?:\s*\.\s*([a-zA-Z_]\w*))?$/);
	if (!fnNameMatch) return null;
	const fnName = fnNameMatch[2] || fnNameMatch[1];

	// Contar comas para saber qué parámetro está activo
	const afterParen = lineText.substring(callStart + 1);
	let pd = 0, activeParam = 0;
	for (const ch of afterParen) {
		if ('([{'.includes(ch)) pd++;
		else if (')]}'.includes(ch)) pd--;
		else if (ch === ',' && pd === 0) activeParam++;
	}

	// Buscar en builtins primero, luego en símbolos del documento
	const builtin = BUILTIN_SIGNATURES[fnName];
	const symbols = documentSymbols.get(params.textDocument.uri) || new Map();
	const userSym = symbols.get(fnName);

	let label, paramLabels, docStr;

	if (builtin) {
		label = `${fnName}(${builtin.params.join(', ')}) → ${builtin.ret}`;
		paramLabels = builtin.params;
		docStr = builtin.doc;
	} else if (userSym && (userSym.type === 'function' || userSym.type === 'shape')) {
		label = userSym.signature || fnName + '()';
		paramLabels = Array.isArray(userSym.params)
			? userSym.params.map(p => `${p.name}: ${p.type}`)
			: [];
		docStr = userSym.documentation || '';
	} else {
		return null;
	}

	return {
		signatures: [{
			label,
			documentation: docStr ? { kind: 'markdown', value: docStr } : undefined,
			parameters: paramLabels.map(p => ({ label: p })),
		}],
		activeSignature: 0,
		activeParameter: Math.min(activeParam, Math.max(0, paramLabels.length - 1)),
	};
});

// ---------------------------------------------------------------------------
// Go to Definition — navega a la línea donde se definió el símbolo
// ---------------------------------------------------------------------------
connection.onDefinition((params) => {
	const document = documents.get(params.textDocument.uri);
	if (!document) return null;

	const word = getWordAtPosition(document, params.position);
	if (!word) return null;

	const symbols = documentSymbols.get(params.textDocument.uri) || new Map();
	const sym = symbols.get(word);
	if (!sym) return null;

	const lineText = document.getText({
		start: { line: sym.line, character: 0 },
		end: { line: sym.line + 1, character: 0 },
	});
	const col = lineText.indexOf(word);

	return {
		uri: params.textDocument.uri,
		range: {
			start: { line: sym.line, character: Math.max(0, col) },
			end:   { line: sym.line, character: Math.max(0, col) + word.length },
		},
	};
});

// ---------------------------------------------------------------------------
// Helper: devuelve true si `index` dentro de `line` cae en string o comentario
// ---------------------------------------------------------------------------
function isInStringOrComment(line, index) {
	let inStr = false, strChar = null;
	for (let i = 0; i < line.length; i++) {
		if (!inStr) {
			// Comentario Orion: -- (fuera de string)
			if (line[i] === '-' && line[i + 1] === '-') return index >= i;
			if (line[i] === '"' || line[i] === "'") { inStr = true; strChar = line[i]; }
		} else {
			if (line[i] === strChar && line[i - 1] !== '\\') {
				if (i >= index) return true; // index cae dentro de este string
				inStr = false;
			}
		}
	}
	// Si salimos con inStr=true el string nunca se cerró; index estaba dentro
	return inStr && index > 0;
}

// ---------------------------------------------------------------------------
// Find References — encuentra todos los usos de un símbolo
// ---------------------------------------------------------------------------
connection.onReferences((params) => {
	const document = documents.get(params.textDocument.uri);
	if (!document) return [];

	const word = getWordAtPosition(document, params.position);
	if (!word || word.length < 2) return [];

	const text = document.getText();
	const lines = text.split(/\r?\n/);
	const refs = [];
	const re = new RegExp(`\\b${word}\\b`, 'g');

	lines.forEach((line, i) => {
		let m;
		while ((m = re.exec(line)) !== null) {
			if (isInStringOrComment(line, m.index)) continue;
			refs.push({
				uri: params.textDocument.uri,
				range: {
					start: { line: i, character: m.index },
					end:   { line: i, character: m.index + word.length },
				},
			});
		}
	});
	return refs;
});

// ---------------------------------------------------------------------------
// Rename Symbol — renombra un símbolo en todo el documento
// ---------------------------------------------------------------------------
connection.onRenameRequest((params) => {
	const document = documents.get(params.textDocument.uri);
	if (!document) return null;

	const word = getWordAtPosition(document, params.position);
	if (!word) return null;

	const text = document.getText();
	const lines = text.split(/\r?\n/);
	const edits = [];
	const re = new RegExp(`\\b${word}\\b`, 'g');

	lines.forEach((line, i) => {
		let m;
		while ((m = re.exec(line)) !== null) {
			if (isInStringOrComment(line, m.index)) continue;
			edits.push({
				range: {
					start: { line: i, character: m.index },
					end:   { line: i, character: m.index + word.length },
				},
				newText: params.newName,
			});
		}
	});

	return { changes: { [params.textDocument.uri]: edits } };
});

// ---------------------------------------------------------------------------
// Inlay Hints — muestra tipos inferidos inline: x: int, result: string
// ---------------------------------------------------------------------------

function inferLiteralType(expr) {
	const e = expr.trim();
	if (/^-?\d+$/.test(e)) return 'int';
	if (/^-?\d+\.\d+$/.test(e)) return 'float';
	if (/^"[^"]*"$/.test(e) || /^'[^']*'$/.test(e)) return 'string';
	if (/^(yes|no|true|false)$/.test(e)) return 'bool';
	if (e.startsWith('[')) return 'list';
	if (e.startsWith('{')) return 'dict';
	return null;
}

connection.languages.inlayHint.on((params) => {
	const document = documents.get(params.textDocument.uri);
	if (!document) return [];

	const hints = [];
	const text = document.getText();
	const lines = text.split(/\r?\n/);
	const symbols = documentSymbols.get(params.textDocument.uri) || new Map();

	const startLine = params.range.start.line;
	const endLine = params.range.end.line;

	for (let i = startLine; i <= Math.min(endLine, lines.length - 1); i++) {
		const raw = lines[i];
		const trimmed = raw.trim();
		if (!trimmed || trimmed.startsWith('--')) continue;

		// Asignación implícita: x = expr  (sin tipo explícito ya declarado)
		const implicitM = trimmed.match(/^(\w+)\s*=(?![=>])\s*(.+)/);
		if (implicitM) {
			const name = implicitM[1];
			const rhs = implicitM[2].trim();
			const RESERVED = new Set(['if','else','while','for','fn','shape','act','return']);
			if (!RESERVED.has(name)) {
				// Preferir tipo del símbolo si ya lo sabemos; fallback a inferencia literal
				const sym = symbols.get(name);
				const t = (sym && sym.dataType && sym.dataType !== 'auto')
					? sym.dataType
					: inferLiteralType(rhs);
				if (t) {
					const col = raw.indexOf(name) + name.length;
					hints.push({
						position: { line: i, character: col },
						label: `: ${t}`,
						kind: 1, // Type
						paddingLeft: false,
						paddingRight: true,
						tooltip: `Tipo inferido: ${t}`,
					});
				}
			}
		}

		// Typed assignment: x: type = expr  → validar y mostrar hint confirmatorio
		const typedM = trimmed.match(/^(\w+)\s*:\s*(\w+)\s*=/);
		if (typedM) {
			// El tipo ya está escrito explícitamente — no añadir hint redundante
			continue;
		}

		// for var in expr → hint del tipo de iteración
		const forM = trimmed.match(/^for\s+(\w+)\s+in\s+(.+)/);
		if (forM) {
			const col = raw.indexOf(forM[1]) + forM[1].length;
			hints.push({
				position: { line: i, character: col },
				label: ': any',
				kind: 1,
				paddingLeft: false,
				paddingRight: true,
				tooltip: 'Variable de iteración',
			});
		}
	}

	return hints;
});

//   Formatter AST-based via orion --format             

connection.onDocumentFormatting((params) => {
	return new Promise((resolve) => {
		const document = documents.get(params.textDocument.uri);
		if (!document) { resolve([]); return; }

		const text = document.getText();
		const tmpFile = path.join(
			os.tmpdir(),
			`orion_fmt_${Date.now()}_${Math.random().toString(36).slice(2)}.orx`
		);

		try {
			fs.writeFileSync(tmpFile, text, 'utf8');
		} catch {
			resolve([]);
			return;
		}

		execFile(orionBin, ['--format', tmpFile], { timeout: 8000 }, (err, stdout) => {
			fs.unlink(tmpFile, () => {});

			if (err || !stdout) {
				console.log('[format] error:', err?.message ?? 'sin salida');
				resolve([]);
				return;
			}

			// Reemplaza el documento completo con el código formateado
			const lines = text.split('\n');
			const endLine = lines.length - 1;
			const endChar = lines[endLine].length;

			resolve([{
				range: {
					start: { line: 0, character: 0 },
					end:   { line: endLine, character: endChar },
				},
				newText: stdout,
			}]);
		});
	});
});

connection.listen();
