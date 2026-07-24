# Publicar Orion en el VS Code Marketplace

Guía paso a paso para publicar la extensión **orion-lang**. Como la extensión trae
un binario nativo por plataforma, se publica **un VSIX por target** (Windows, macOS
Intel, macOS ARM, Linux). Hay dos caminos: **manual** (tú desde tu máquina) o
**automático** (el CI en GitHub Actions publica al hacer push de un tag `vX.Y.Z`).

---

## 0. Requisitos previos (una sola vez)

- **Node 18+** y la CLI de vsce:
  ```bash
  npm install -g @vscode/vsce
  ```
- Una cuenta de **Microsoft / Azure DevOps** (gratis): https://dev.azure.com

---

## 1. Crear el *publisher* (una sola vez)

El `publisher` de `package.json` es **`AngelZapata`**. Ese publisher debe existir en el
Marketplace y pertenecerte.

1. Ve a https://marketplace.visualstudio.com/manage
2. Inicia sesión con tu cuenta Microsoft.
3. **Create publisher**:
   - **ID**: `AngelZapata`  ← debe coincidir EXACTO con `"publisher"` en `package.json`.
   - **Name**: el nombre visible (p.ej. "Angel Zapata").
4. Guarda.

> Si cambias el ID del publisher, actualiza también `"publisher"` en `package.json`.

---

## 2. Crear el Personal Access Token (PAT)

vsce publica autenticándose con un PAT de Azure DevOps.

1. Entra a https://dev.azure.com  → icono de usuario → **Personal Access Tokens**.
2. **New Token**:
   - **Name**: `vsce-orion`
   - **Organization**: **All accessible organizations** (importante).
   - **Expiration**: a tu gusto (p.ej. 90 días o 1 año).
   - **Scopes**: **Custom defined** → busca **Marketplace** → marca **Manage**.
3. **Create** y **copia el token** (solo se muestra una vez).

---

## 3A. Publicar MANUALMENTE (desde tu máquina)

Autentícate una vez con el PAT:
```bash
vsce login AngelZapata
# pega el PAT cuando lo pida
```

Compila el binario de tu plataforma y empaqueta+publica ese target. En Windows:
```bash
# desde el repo del lenguaje:
cd ../ORION-LANGUAGE && cargo build --release --manifest-path orion-vm/Cargo.toml
# copia el binario al bundle de la extensión:
cp orion-vm/target/release/orion.exe ../orion-extension/bin/win32-x64/orion.exe

# desde el repo de la extensión:
cd ../orion-extension
vsce publish --target win32-x64
```

> ⚠️ **Solo publicas el target que compilaste.** Para cubrir macOS y Linux desde
> Windows necesitas compilar en esos SO — por eso existe el CI (opción 3B), que es
> el camino recomendado para cubrir todas las plataformas.

Para subir la versión de parche a la vez: `vsce publish patch --target win32-x64`.

---

## 3B. Publicar con el CI (recomendado — cubre TODAS las plataformas)

El workflow [`.github/workflows/release.yml`](.github/workflows/release.yml) compila
el binario en Windows, macOS Intel, macOS ARM y Linux, y publica un VSIX por target.

**Configuración (una sola vez):**
1. En GitHub, repo de la extensión → **Settings → Secrets and variables → Actions**.
2. **New repository secret**:
   - **Name**: `VSCE_PAT`
   - **Value**: el PAT del paso 2.
3. (Si el repo del lenguaje `angeldevmobile/Orion` es **privado**, crea también el
   secret `ORION_REPO_TOKEN` con un PAT de GitHub de solo lectura y descomenta la
   línea `token:` en el workflow.)

**Publicar una versión:**
```bash
# en el repo de la extensión, sube la versión en package.json (p.ej. a 0.8.0),
# commitea, y crea+empuja un tag:
git commit -am "release: v0.8.0"
git tag v0.8.0
git push origin master --tags
```
El push del tag dispara el workflow → compila los 4 binarios → empaqueta 4 VSIX →
`vsce publish --target ...` cada uno. En unos minutos aparecen en el Marketplace.

> Para solo generar los VSIX sin publicar (probar), usa **Actions → Run workflow**
> (disparo `workflow_dispatch`): construye y sube los `.vsix` como *artefactos*, sin
> tocar el Marketplace.

---

## 4. Verificar el listado

- Panel del publisher: https://marketplace.visualstudio.com/manage/publishers/AngelZapata
- Página pública: `https://marketplace.visualstudio.com/items?itemName=AngelZapata.orion-lang`
- En VS Code: busca "Orion" en Extensions.

---

## 5. Checklist de `package.json` antes de publicar

- [ ] `publisher` == ID del publisher del Marketplace (`AngelZapata`).
- [ ] `name`, `displayName`, `description` claros.
- [ ] `version` incrementada respecto a la publicada.
- [ ] `engines.vscode` correcto (actual: `^1.85.0`).
- [ ] `repository`, `license`, `icon`, `categories`, `keywords`.
- [ ] `README.md` bien formateado (es la página del Marketplace).
- [ ] `CHANGELOG.md` actualizado.

---

## Notas

- **VSIX por plataforma**: publicar con `--target` hace que cada usuario descargue
  solo el binario de SU sistema. Sin `--target`, el VSIX es "universal" pero solo
  llevaría un binario → roto en las demás plataformas. Por eso SIEMPRE `--target`.
- **Targets soportados** por este proyecto: `win32-x64`, `darwin-x64`, `darwin-arm64`,
  `linux-x64`. Añadir `win32-arm64` / `linux-arm64` es trivial (otra fila en la matriz).
- **Open VSX** (para editores no-Microsoft como VSCodium/Cursor): opcional, se publica
  aparte con `ovsx publish --target ...` y un token de https://open-vsx.org.
