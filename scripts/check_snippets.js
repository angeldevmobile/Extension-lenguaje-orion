#!/usr/bin/env node
// Compila cada snippet y cada ejemplo de docs.json con el compilador de Orion.
//
// Motivo: hasta la 0.8.2 este archivo era una plantilla generica que nunca se
// valido. 54 de 94 snippets no compilaban, y no por erratas: `let`, `//`,
// `struct`, `enum`, `Vec::new()`, `#[test]`, `for (i = 0; i < n; i++)`,
// ternarios... sintaxis de Rust y de JavaScript. Un snippet no se lee, se
// INSERTA: quien escribia `for` + Tab recibia un bucle estilo C que no compila.
//
// Uso:  node scripts/check_snippets.js [ruta/al/orion]
// Sin argumento busca `orion` en el PATH.

const fs   = require('fs');
const path = require('path');
const os   = require('os');
const { spawnSync } = require('child_process');

const ORION = process.argv[2] || (process.platform === 'win32' ? 'orion.exe' : 'orion');
const ROOT  = path.join(__dirname, '..');

// Snippets validos solo dentro de otro bloque (shape, bucle): compilarlos
// sueltos falla por contexto, no por estar mal escritos.
const NEEDS_CONTEXT = new Set(['act', 'actr', 'oncreate', 'break', 'continue']);

function stripPlaceholders(s) {
    return s
        .replace(/\$\{\d+\|([^,|}]*)[^}]*\}/g, '$1')  // ${1|a,b|} -> a
        .replace(/\$\{\d+:([^}]*)\}/g, '$1')          // ${1:name} -> name
        .replace(/\$\{\d+\}/g, 'x')
        .replace(/\$\d+/g, 'x')
        .replace(/\\\$/g, '$');
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orion-snips-'));
let checked = 0;

function compiles(code, tag) {
    const file = path.join(tmp, tag.replace(/[^A-Za-z0-9_]/g, '_').slice(0, 50) + '.orx');
    fs.writeFileSync(file, code, 'utf8');
    const r = spawnSync(ORION, ['check', file], { encoding: 'utf8' });
    if (r.error) {
        console.error(`No se pudo ejecutar '${ORION}': ${r.error.message}`);
        console.error('Pasa la ruta del binario: node scripts/check_snippets.js C:\\ruta\\orion.exe');
        process.exit(2);
    }
    checked++;
    if (r.status === 0) return null;
    const out = ((r.stdout || '') + (r.stderr || '')).replace(/\x1b\[[0-9;]*m/g, '');
    const line = out.split(/\r?\n/).find(l => /rror/.test(l) && !/Verificando/.test(l));
    return (line || 'fallo desconocido').trim();
}

const failures = [];

// ---- snippets ----
const snips = JSON.parse(fs.readFileSync(path.join(ROOT, 'snippets', 'orion.json'), 'utf8'));
for (const [name, s] of Object.entries(snips)) {
    if (NEEDS_CONTEXT.has(s.prefix)) continue;
    const body = Array.isArray(s.body) ? s.body.join('\n') : s.body;
    const err = compiles(stripPlaceholders(body || ''), 'snip_' + name);
    if (err) failures.push(`  snippet [${s.prefix}] ${name}\n      ${err}`);
}

// ---- ejemplos de docs.json ----
const docs = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs', 'docs.json'), 'utf8'));
for (const [name, e] of Object.entries(docs)) {
    if (!e.example || e.example.includes('...') || NEEDS_CONTEXT.has(name)) continue;
    const err = compiles(e.example, 'doc_' + name);
    if (err) failures.push(`  docs.json [${name}]\n      ${err}`);
}

fs.rmSync(tmp, { recursive: true, force: true });

if (failures.length) {
    console.error(`\n${failures.length} de ${checked} fragmentos no compilan:\n`);
    console.error(failures.join('\n'));
    console.error('\nUn snippet roto se inserta en el codigo del usuario. Arreglalo o borralo.');
    process.exit(1);
}
console.log(`OK: ${checked} snippets y ejemplos compilan (${NEEDS_CONTEXT.size} omitidos por requerir contexto).`);
