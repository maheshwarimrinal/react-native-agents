/**
 * Identifier guards that read the complete export surfaces in
 * scripts/data/rn-lib-versions.json (`export_surfaces`).
 *
 * Pure functions over `{ name, text }` documents, so scripts/test.mjs can run
 * them over the real corpus AND over a planted mistake — a guard that has never
 * been seen to fail has not been shown to work.
 */

import { resolveExports } from './triggers.mjs';

const CODE_BLOCK = /```(?:tsx|jsx|ts|js)\n([\s\S]*?)```/g;
const IMPORT =
  /import\s+(type\s+)?(?:([\w$]+)\s*(?:,\s*)?)?(?:\{([^}]*)\})?\s*from\s*['"]([^'"]+)['"]/g;

/** Curated lists omit types on purpose; this is how their imports were judged. */
const TYPE_SHAPED = /^[A-Z][A-Za-z]*(Props|Config|Value|Type|Info|Options)$/;

/**
 * @returns {Map<string, {values: Set<string>, typeOnly: Set<string>|null, generated: boolean, version: string}>}
 */
export function loadSurfaces(libVersions) {
  const out = new Map();
  for (const [pkg, s] of Object.entries(libVersions.export_surfaces ?? {})) {
    const names = resolveExports(s, libVersions);
    if (!names) continue;
    out.set(pkg, {
      values: new Set([...names, ...(s.extra ?? [])]),
      typeOnly: Array.isArray(s.type_only_exports) ? new Set(s.type_only_exports) : null,
      generated: Boolean(s.generated),
      version: s.version_checked,
    });
  }
  return out;
}

function* imports(docs) {
  for (const { name, text } of docs) {
    for (const block of text.matchAll(CODE_BLOCK)) {
      for (const m of block[1].matchAll(IMPORT)) {
        yield { doc: name, typeOnlyImport: Boolean(m[1]), def: m[2] ?? null, named: m[3] ?? null, pkg: m[4] };
      }
    }
  }
}

/**
 * Named imports must exist. For a generated surface the answer is exact:
 * a value, or a type the package exports. For a curated one (values only),
 * type-shaped names are skipped as before.
 */
export function inventedNamedImports(docs, surfaces) {
  const offenders = [];
  for (const imp of imports(docs)) {
    const s = surfaces.get(imp.pkg);
    if (!s || !imp.named) continue;
    for (const raw of imp.named.split(',')) {
      const name = raw.trim().split(/\s+as\s+/)[0].replace(/^type\s+/, '').trim();
      if (!name || s.values.has(name)) continue;
      if (s.typeOnly ? s.typeOnly.has(name) : TYPE_SHAPED.test(name)) continue;
      offenders.push(`${imp.doc}: ${imp.pkg}@${s.version} has no export "${name}"`);
    }
  }
  return offenders;
}

/**
 * `import x from 'pkg'` needs a default export. Only judged against generated
 * surfaces, which record `default` when it exists; curated ones may not.
 *
 * Exists because @react-native-firebase/messaging dropped its default export
 * (the namespaced `messaging()` module) in 26.0.0, and every snippet in the push
 * agent still opened with `import messaging from '@react-native-firebase/messaging'`.
 */
export function missingDefaultImports(docs, surfaces) {
  const offenders = [];
  for (const imp of imports(docs)) {
    const s = surfaces.get(imp.pkg);
    if (!s?.generated || !imp.def || imp.typeOnlyImport) continue;
    if (!s.values.has('default')) {
      offenders.push(`${imp.doc}: ${imp.pkg}@${s.version} has no default export (imported as "${imp.def}")`);
    }
  }
  return offenders;
}

/**
 * `new X(` where every surface that knows X knows it only as a type.
 *
 * Exists because react-native-mmkv 4 turned `MMKV` into an interface —
 * instances come from `createMMKV()` — while the security agent still told
 * people to write `new MMKV({ encryptionKey })`. No import is needed to make
 * that claim, so this looks at the construction itself.
 */
export function constructedTypes(docs, surfaces) {
  const typeOnly = new Map();
  const anyValue = new Set();
  for (const [pkg, s] of surfaces) {
    for (const v of s.values) anyValue.add(v);
    for (const t of s.typeOnly ?? []) typeOnly.set(t, `${pkg}@${s.version}`);
  }
  const offenders = [];
  for (const { name, text } of docs) {
    // A snippet's own class, or a name imported from a package without a
    // surface, is not a claim about the surfaced package: `Theme` and `Route`
    // are type-only in React Navigation and ordinary class names elsewhere.
    const ownNames = new Set();
    for (const block of text.matchAll(CODE_BLOCK)) {
      for (const m of block[1].matchAll(/\b(?:class|function)\s+([A-Z][\w$]*)/g)) ownNames.add(m[1]);
    }
    for (const imp of imports(docs.filter((d) => d.name === name))) {
      if (surfaces.has(imp.pkg)) continue;
      if (imp.def) ownNames.add(imp.def);
      for (const raw of (imp.named ?? '').split(',')) {
        const local = raw.trim().replace(/^type\s+/, '').split(/\s+as\s+/).pop().trim();
        if (local) ownNames.add(local);
      }
    }
    for (const block of text.matchAll(CODE_BLOCK)) {
      for (const m of block[1].matchAll(/\bnew\s+([A-Z][\w$]*)\s*\(/g)) {
        const where = typeOnly.get(m[1]);
        if (where && !anyValue.has(m[1]) && !ownNames.has(m[1])) {
          offenders.push(`${name}: "new ${m[1]}(" — ${where} exports ${m[1]} only as a type`);
        }
      }
    }
  }
  return offenders;
}
