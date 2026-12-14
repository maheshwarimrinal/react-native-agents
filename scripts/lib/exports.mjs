/**
 * Read a published package's export surface from its registry tarball.
 *
 * Used by scripts/refresh-api-snapshot.mjs. Split out so the parsing can be
 * tested offline in scripts/test.mjs — the refresh itself needs the network.
 *
 * Why the tarball and not a CDN: the first version read individual `.d.ts`
 * files from unpkg. That is one request per file, it silently returned nothing
 * wherever unpkg was unreachable (every library reported "no readable type
 * entry" and the run still exited 0), and it could not follow a re-export into
 * another package. The tarball is the artefact `npm install` actually unpacks,
 * comes from the same registry the version checks already trust, and holds
 * every file at once.
 *
 * Deliberately not a TypeScript compiler. It reads export statements, follows
 * `export *` through local files and into dependencies, and reports
 * `complete: false` whenever it meets something it cannot see through — so a
 * caller can refuse to treat absence as evidence.
 */

import zlib from 'node:zlib';
import path from 'node:path';

/* ------------------------------------------------------------------ *
 * Source normalisation
 * ------------------------------------------------------------------ */

/**
 * Strip comments before reading exports. A JSDoc `{@link x}` inside an
 * `export { … }` list once closed the capture early and dropped every name
 * after it — see the test that pins this.
 */
export function stripCommentsForExports(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, ' ');
}

/** A re-export whose source is another package, not a local path. */
export function hasOffshoreReexport(src) {
  return /export\s+(?:\*|\{[^}]*\})\s+from\s+['"][^.'"]/.test(stripCommentsForExports(src));
}

/**
 * `msw/native` and `@hookform/resolvers/zod` are subpaths, not packages — the
 * registry 404s on them. One leading segment, or two when scoped.
 */
export function rootPackage(specifier) {
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

/* ------------------------------------------------------------------ *
 * Tarball
 * ------------------------------------------------------------------ */

/**
 * Unpack a gzipped ustar archive into `Map<path, text>`, keeping only type
 * declaration files. The leading directory (`package/` for almost everything,
 * but not guaranteed) is dropped.
 */
export function untarDeclarations(gz) {
  const buf = zlib.gunzipSync(gz);
  const files = new Map();
  let longName = null;
  for (let off = 0; off + 512 <= buf.length; ) {
    const header = buf.subarray(off, off + 512);
    if (header.every((b) => b === 0)) break;
    const field = (start, len) => header.subarray(start, start + len).toString('utf8').replace(/\0.*$/s, '');
    const size = parseInt(field(124, 12).trim() || '0', 8);
    const type = field(156, 1);
    const prefix = field(345, 155);
    let name = longName ?? (prefix ? `${prefix}/${field(0, 100)}` : field(0, 100));
    longName = null;
    const body = buf.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;

    if (type === 'x') {
      // pax extended header: a long path for the next entry.
      const m = body.toString('utf8').match(/\d+ path=([^\n]+)\n/);
      if (m) longName = m[1];
      continue;
    }
    if (type === 'L') {
      longName = body.toString('utf8').replace(/\0.*$/s, '');
      continue;
    }
    if (type !== '0' && type !== '' && type !== '\0') continue;
    name = name.split('/').slice(1).join('/');
    if (name === 'package.json' || /\.d\.(?:m|c)?ts$/.test(name)) files.set(name, body.toString('utf8'));
  }
  return files;
}

/* ------------------------------------------------------------------ *
 * Version ranges — the minimum needed to follow a dependency
 * ------------------------------------------------------------------ */

const parse = (v) => {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([\w.]+))?$/.exec(v);
  return m ? { major: +m[1], minor: +m[2], patch: +m[3], pre: m[4] ?? null } : null;
};
const cmp = (a, b) => a.major - b.major || a.minor - b.minor || a.patch - b.patch;

/**
 * Highest published, non-prerelease version satisfying `range`. Handles exact
 * versions, `^`, `~`, `*` and `>=` — what dependency fields in practice use.
 * Anything else returns null, and the caller marks the surface incomplete
 * rather than guessing a version.
 */
export function maxSatisfying(versions, range) {
  const r = String(range).trim();
  const candidates = versions.map((v) => [v, parse(v)]).filter(([, p]) => p && !p.pre);
  let test;
  if (r === '*' || r === '' || r === 'latest') test = () => true;
  else {
    const m = /^(\^|~|>=)?\s*v?(\d+\.\d+\.\d+)$/.exec(r);
    if (!m) return null;
    const base = parse(m[2]);
    if (!m[1]) test = (p) => cmp(p, base) === 0;
    else if (m[1] === '>=') test = (p) => cmp(p, base) >= 0;
    else if (m[1] === '~') test = (p) => p.major === base.major && p.minor === base.minor && cmp(p, base) >= 0;
    else if (base.major > 0) test = (p) => p.major === base.major && cmp(p, base) >= 0;
    else test = (p) => p.major === 0 && p.minor === base.minor && cmp(p, base) >= 0;
  }
  const ok = candidates.filter(([, p]) => test(p)).sort((a, b) => cmp(a[1], b[1]));
  return ok.length ? ok[ok.length - 1][0] : null;
}

/* ------------------------------------------------------------------ *
 * Export statements
 * ------------------------------------------------------------------ */

/**
 * Read one declaration file's export statements.
 *
 * Returns what it can name directly (`values`, `types`) and what it has to
 * follow (`local` and `offshore` star re-exports). `opaque` is set for forms it
 * cannot see through — `export =` — which make the whole surface incomplete.
 */
export function readExportStatements(raw) {
  const src = stripCommentsForExports(raw);
  const values = new Set();
  const types = new Set();
  const local = [];
  const offshore = [];
  let opaque = false;

  // Local declarations, so a bare `export { X }` can be classified.
  // A name declared as both (`declare const X` + `type X`) is a value.
  const localTypes = new Set();
  for (const m of src.matchAll(/(?:^|[\s;])(?:declare\s+)?(?:interface|type)\s+([\w$]+)/g)) localTypes.add(m[1]);
  for (const m of src.matchAll(
    /(?:^|[\s;])(?:declare\s+)?(?:(?:const\s+)?enum|const|let|var|function|(?:abstract\s+)?class|namespace)\s+([\w$]+)/g,
  )) {
    localTypes.delete(m[1]);
  }

  for (const m of src.matchAll(
    // `const enum` before `const`, or `export declare const enum Foo` reads as a const named "enum".
    /export\s+(?:declare\s+)?(?:(?:const\s+)?enum|const|let|var|function\*?|(?:abstract\s+)?class|namespace)\s+([\w$]+)/g,
  )) {
    values.add(m[1]);
  }
  for (const m of src.matchAll(/export\s+(?:declare\s+)?(?:interface|type)\s+([\w$]+)/g)) types.add(m[1]);
  if (/export\s+default\b/.test(src)) values.add('default');
  if (/export\s*=/.test(src)) opaque = true;

  for (const m of src.matchAll(/export\s+(type\s+)?\{([^}]*)\}(?:\s*from\s*['"]([^'"]+)['"])?/g)) {
    const allTypes = Boolean(m[1]);
    const fromLocal = !m[3];
    for (const piece of m[2].split(',')) {
      const p = piece.trim();
      if (!p) continue;
      const isType = allTypes || /^type\s/.test(p);
      const bare = p.replace(/^type\s+/, '');
      const [orig, alias] = bare.split(/\s+as\s+/).map((s) => s.trim());
      const name = alias ?? orig;
      if (isType || (fromLocal && localTypes.has(orig))) types.add(name);
      else values.add(name);
    }
  }

  for (const m of src.matchAll(/export\s+\*\s+as\s+([\w$]+)\s+from/g)) values.add(m[1]);
  for (const m of src.matchAll(/export\s+(type\s+)?\*\s+from\s*['"]([^'"]+)['"]/g)) {
    const spec = m[2];
    const typeOnly = Boolean(m[1]);
    (spec.startsWith('.') ? local : offshore).push({ spec, typeOnly });
  }
  return { values, types, local, offshore, opaque };
}

/** Resolve `./x.js` / `./x` / `./dir` against the importing declaration file. */
export function resolveLocal(files, from, spec) {
  const base = path.posix.join(path.posix.dirname(from), spec);
  const stem = base.replace(/\.(?:m|c)?js$/, '');
  for (const c of [`${stem}.d.ts`, `${stem}.d.mts`, `${stem}.d.cts`, `${base}`, `${stem}/index.d.ts`]) {
    if (files.has(c)) return c;
  }
  return null;
}

/** The `.d.ts` entry for `subpath` ('.' or './x') from package.json. */
export function typesEntry(meta, subpath = '.') {
  const found = [];
  const walk = (node) => {
    if (!node) return;
    if (typeof node === 'string') {
      if (/\.d\.(?:m|c)?ts$/.test(node)) found.push(node);
      return;
    }
    if (Array.isArray(node)) return node.forEach(walk);
    for (const [key, value] of Object.entries(node)) {
      if (key === 'types' || key === 'typings') walk(value);
      else if (!key.startsWith('.')) walk(value);
    }
  };
  const exp = meta.exports;
  if (exp && typeof exp === 'object' && !Array.isArray(exp)) {
    const keyed = Object.keys(exp).some((k) => k.startsWith('.'));
    walk(keyed ? exp[subpath] : subpath === '.' ? exp : undefined);
  }
  if (subpath === '.') found.push(meta.types, meta.typings);
  found.push('lib/typescript/src/index.d.ts', 'lib/typescript/index.d.ts', 'lib/index.d.ts', 'dist/index.d.ts', 'index.d.ts');
  return found.filter(Boolean).map((e) => e.replace(/^\.\//, ''));
}

/* ------------------------------------------------------------------ *
 * Network
 * ------------------------------------------------------------------ */

async function getJson(url) {
  const r = await fetch(url, { headers: { accept: 'application/json' } });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return r.json();
}

/**
 * A package loader with a per-run cache. `range` is a dist-tag, an exact
 * version or a dependency range.
 */
export function createLoader() {
  const packuments = new Map();
  const tarballs = new Map();

  async function packument(pkg) {
    if (!packuments.has(pkg)) {
      packuments.set(pkg, getJson(`https://registry.npmjs.org/${pkg.replace('/', '%2F')}`));
    }
    return packuments.get(pkg);
  }

  async function load(pkg, range = 'latest') {
    const doc = await packument(pkg);
    const version = doc['dist-tags']?.[range] ?? maxSatisfying(Object.keys(doc.versions ?? {}), range);
    if (!version || !doc.versions[version]) throw new Error(`no version of ${pkg} satisfies ${range}`);
    const key = `${pkg}@${version}`;
    if (!tarballs.has(key)) {
      tarballs.set(
        key,
        (async () => {
          const r = await fetch(doc.versions[version].dist.tarball);
          if (!r.ok) throw new Error(`${r.status} tarball ${key}`);
          return untarDeclarations(Buffer.from(await r.arrayBuffer()));
        })(),
      );
    }
    return { pkg, version, meta: doc.versions[version], files: await tarballs.get(key) };
  }

  return { load };
}

/**
 * The full export surface of `specifier` (a package or a subpath of one).
 *
 * Follows local `export *` without a depth limit, and `export * from '<pkg>'`
 * into that dependency at the version its own package.json allows — the case
 * @react-navigation/native needs, whose most-used hooks live in
 * @react-navigation/core.
 *
 * Returns `{ version, entry, values, types, complete, peer, followed }`.
 * `complete` is false the moment anything could not be followed.
 */
export async function surfaceOf(loader, specifier, range = 'latest') {
  const pkg = rootPackage(specifier);
  const root = await loader.load(pkg, range);
  const subpath = specifier === pkg ? '.' : `./${specifier.slice(pkg.length + 1)}`;
  const entry = typesEntry(root.meta, subpath).find((e) => root.files.has(e)) ?? null;

  const values = new Set();
  const types = new Set();
  const followed = [];
  let complete = Boolean(entry);
  const seen = new Set();

  async function visit(ctx, file, typeOnly) {
    const id = `${ctx.pkg}@${ctx.version}:${file}`;
    if (seen.has(id)) return;
    seen.add(id);
    const st = readExportStatements(ctx.files.get(file));
    if (st.opaque) complete = false;
    for (const v of st.values) (typeOnly ? types : values).add(v);
    for (const t of st.types) types.add(t);
    for (const { spec, typeOnly: t } of st.local) {
      const next = resolveLocal(ctx.files, file, spec);
      if (next) await visit(ctx, next, typeOnly || t);
      else complete = false;
    }
    for (const { spec, typeOnly: t } of st.offshore) {
      const dep = rootPackage(spec);
      const want = ctx.meta.dependencies?.[dep] ?? ctx.meta.peerDependencies?.[dep];
      try {
        if (!want) throw new Error(`${dep} is not a declared dependency`);
        const sub = await loader.load(dep, want);
        const depSub = spec === dep ? '.' : `./${spec.slice(dep.length + 1)}`;
        const subEntry = typesEntry(sub.meta, depSub).find((e) => sub.files.has(e));
        if (!subEntry) throw new Error(`${dep} has no readable type entry`);
        followed.push(`${dep}@${sub.version}`);
        // The dependency's own default export is not re-exported by `export *`.
        const before = values.has('default');
        await visit(sub, subEntry, typeOnly || t);
        if (!before) values.delete('default');
      } catch {
        complete = false;
      }
    }
  }

  if (entry) await visit(root, entry, false);
  // A name exported as both (a class, an enum, a const + type pair) is a value.
  for (const v of values) types.delete(v);
  return {
    version: root.version,
    entry,
    values,
    types,
    complete,
    followed: [...new Set(followed)],
    peer: root.meta.peerDependencies ?? {},
  };
}
