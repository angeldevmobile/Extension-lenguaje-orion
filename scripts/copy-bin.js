#!/usr/bin/env node
// Copia el binario compilado localmente al directorio bin/ para empaquetado.
// Uso: node scripts/copy-bin.js
const fs   = require('fs');
const path = require('path');

const platform = process.platform;
const arch     = process.arch;
const ext      = platform === 'win32' ? '.exe' : '';

const src = path.resolve(__dirname, '..', '..', '..', 'orion-vm', 'target', 'release', `orion${ext}`);
const dst = path.resolve(__dirname, '..', 'bin', `${platform}-${arch}`, `orion${ext}`);

if (!fs.existsSync(src)) {
    console.error(`No encontrado: ${src}`);
    console.error('Compila primero con: cargo build --release');
    process.exit(1);
}

fs.mkdirSync(path.dirname(dst), { recursive: true });
fs.copyFileSync(src, dst);
if (platform !== 'win32') fs.chmodSync(dst, 0o755);

console.log(`Copiado: ${src}`);
console.log(`     →   ${dst}`);
