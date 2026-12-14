#!/usr/bin/env node
/**
 * Refresh the vendored API snapshots the guards read.
 *
 * The guards in scripts/test.mjs reject identifiers React Native and its
 * ecosystem do not ship. They need ground truth, and ground truth goes stale —
 * so this fetches it rather than asking anyone to maintain a list by hand. A
 * hand-maintained allowlist is the same process that let `accessibilityInvalid`
 * and a non-existent Reanimated 4.7.x through in the first place.
 *
 * What it does:
 *
 *   1. Reads every named import in the agent corpus, grouped by library.
 *   2. Resolves each library's current version from the npm registry.
 *   3. Downloads that version's registry tarball and extracts the names its
 *      type declarations export, following `export *` through local files and
 *      into dependencies (scripts/lib/exports.mjs).
 *   4. Reports, per library: verified / MISSING / could-not-check.
 *
 * It records **only the identifiers the corpus claims**, not full export lists.
 * That keeps the snapshot small, makes adding an import a deliberate act — a new
 * name is unverified until this runs — and avoids the maintenance burden of
 * mirroring twenty libraries' entire public surface.
 *
 * Network access is required, so this is a maintenance command, never part of
 * `npm test`. CI reads the committed snapshot.
 *
 * Usage:
 *   node scripts/refresh-api-snapshot.mjs            # report only
 *   node scripts/refresh-api-snapshot.mjs --write    # update the snapshot
 *   node scripts/refresh-api-snapshot.mjs --only react-native-iap
 *   node scripts/refresh-api-snapshot.mjs --surfaces --write   # complete surfaces
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLoader, surfaceOf } from './lib/exports.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SNAPSHOT = path.join(ROOT, 'scripts/data/rn-lib-versions.json');

const args = process.argv.slice(2);
const WRITE = args.includes('--write');
const SURFACES = args.includes('--surfaces');
// `indexOf` is -1 when the flag is absent, and args[0] was then read as the
// filter — so `--write` on its own filtered to a library named "--write" and
// refreshed nothing.
const ONLY = args.includes('--only') ? args[args.indexOf('--only') + 1] ?? null : null;

const c = {
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
  bold: (s) => `\x1b[1m${s}\x1b[0m`,
  red: (s) => `\x1b[31m${s}\x1b[0m`,
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  yellow: (s) => `\x1b[33m${s}\x1b[0m`,
};

/**
 * Libraries whose surface we deliberately do not check.
 *
 * `react-native` itself is covered by rn-a11y-surface.json for the namespace
 * that matters; its full export list is enormous and mostly stable. Path
 * imports and workspace aliases have no registry entry to resolve.
 */
const SKIP = new Set(['react', 'react-native']);
const isCheckable = (lib) =>
  !SKIP.has(lib) && !lib.startsWith('@/') && !lib.startsWith('.') && !lib.includes('/Libraries/');

/* ------------------------------------------------------------------ *
 * 1. What the corpus claims
 * ------------------------------------------------------------------ */

function claimedImports() {
  const byLib = new Map();
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const f = path.join(dir, e.name);
      if (e.isDirectory()) walk(f);
      // Skip FUSE artefacts: they are stale duplicates and would resurrect
      // identifiers that were already corrected in the real file.
      else if (e.name.endsWith('.md') && !e.name.startsWith('.fuse')) collect(f);
    }
  };

  const collect = (file) => {
    const text = fs.readFileSync(file, 'utf8');
    for (const block of text.matchAll(/```(?:tsx|jsx|ts|js)\n([\s\S]*?)```/g)) {
      for (const m of block[1].matchAll(
        /import\s+(?:type\s+)?(?:[\w$]+\s*,\s*)?\{([^}]*)\}\s+from\s*['"]([^'"]+)['"]/g,
      )) {
        const lib = m[2];
        if (!isCheckable(lib)) continue;
        if (!byLib.has(lib)) byLib.set(lib, new Map());
        for (const raw of m[1].split(',')) {
          const name = raw.trim().split(/\s+as\s+/)[0].replace(/^type\s+/, '').trim();
          if (!name) continue;
          const where = byLib.get(lib);
          if (!where.has(name)) where.set(name, new Set());
          where.get(name).add(path.relative(ROOT, file));
        }
      }
    }
  };

  walk(path.join(ROOT, 'agents'));
  return byLib;
}

/* ------------------------------------------------------------------ *
 * 2 & 3. What the library actually ships
 * ------------------------------------------------------------------ */

/**
 * Parsing lives in scripts/lib/exports.mjs so it can be tested offline. The
 * two helpers below are re-exported because scripts/test.mjs pins their
 * behaviour against the bugs that shaped them:
 *
 *  - `stripCommentsForExports`: a JSDoc `{@link useScrollOffset}` inside an
 *    `export { … }` list closed the capture and dropped every later name,
 *    producing six confident "not exported" reports — including
 *    `useSharedValue`, Reanimated's most-used hook. A verifier that reports
 *    false absences is worse than no verifier.
 *  - `hasOffshoreReexport`: @react-navigation/native takes most of its surface
 *    from @react-navigation/core. The reader now follows that re-export into
 *    the dependency; anything it cannot follow still marks the surface partial.
 */
export { stripCommentsForExports, hasOffshoreReexport, rootPackage } from './lib/exports.mjs';

const loader = createLoader();

async function inspect(specifier) {
  const s = await surfaceOf(loader, specifier);
  return {
    version: s.version,
    entry: s.entry,
    names: new Set([...s.values, ...s.types]),
    complete: s.complete,
    peer: s.peer,
  };
}

/**
 * Packages whose COMPLETE value surface is vendored into `export_surfaces` by
 * `--surfaces`. A complete surface is what lets a guard fail on absence — the
 * trigger guard, the default-import guard and the type-only-construction
 * guard in scripts/test.mjs all read it. Add a package here, run
 * `npm run api:refresh -- --surfaces --write`, and its triggers can move from a
 * "!no complete surface vendored" excuse to a checked attribution.
 *
 * Hand-curated surfaces (Reanimated, worklets, expo-notifications, RNTL) are
 * not regenerated: they carry notes a regeneration would lose.
 */
export const GENERATED_SURFACES = [
  '@react-native-firebase/messaging',
  '@react-navigation/native',
  '@react-navigation/native-stack',
  '@react-navigation/stack',
  '@react-navigation/bottom-tabs',
  '@react-navigation/drawer',
  '@react-navigation/material-top-tabs',
  'react-native-mmkv',
];

async function refreshSurfaces() {
  const libs = GENERATED_SURFACES.filter((l) => !ONLY || l === ONLY);
  console.log(c.bold(`\n  Export surfaces — ${libs.length} package(s)\n`));
  const out = {};
  let failed = 0;
  for (const lib of libs) {
    let s;
    try {
      s = await surfaceOf(loader, lib);
    } catch (err) {
      console.log(`  ${c.yellow('?')} ${lib} ${c.dim(`— could not check (${err.message})`)}`);
      failed++;
      continue;
    }
    if (!s.complete || !s.values.size) {
      // Never vendor a partial list as complete: the guards fail on absence.
      console.log(`  ${c.yellow('?')} ${lib}@${s.version} ${c.dim('— surface not fully readable, not written')}`);
      failed++;
      continue;
    }
    console.log(
      `  ${c.green('✓')} ${lib}@${s.version} ${c.dim(`${s.values.size} values, ${s.types.size} type-only`)}` +
        (s.followed.length ? c.dim(`  via ${s.followed.join(', ')}`) : ''),
    );
    out[lib] = {
      version_checked: s.version,
      checked_on: new Date().toISOString().slice(0, 10),
      type_entry: s.entry,
      generated: true,
      ...(s.followed.length ? { includes_reexports_from: s.followed } : {}),
      exports: [...s.values].sort(),
      type_only_exports: [...s.types].sort(),
    };
  }
  if (WRITE) {
    const snapshot = JSON.parse(fs.readFileSync(SNAPSHOT, 'utf8'));
    // Keep human notes (`$`-prefixed keys) across regenerations; everything
    // else is replaced, so a stale name cannot survive a version move.
    const prior = snapshot.export_surfaces ?? {};
    for (const [lib, entry] of Object.entries(out)) {
      const notes = Object.fromEntries(Object.entries(prior[lib] ?? {}).filter(([k]) => k.startsWith('$')));
      out[lib] = { ...entry, ...notes };
    }
    snapshot.export_surfaces = { ...prior, ...out };
    fs.writeFileSync(SNAPSHOT, `${JSON.stringify(snapshot, null, 2)}\n`);
    console.log(c.dim(`\n  written to ${path.relative(ROOT, SNAPSHOT)}\n`));
  } else {
    console.log(c.dim('\n  report only — pass --write to update the snapshot\n'));
  }
  process.exit(failed ? 1 : 0);
}


/* ------------------------------------------------------------------ *
 * Report
 * ------------------------------------------------------------------ */

/**
 * Only run the CLI when invoked directly.
 *
 * Without this the module cannot be imported: `scripts/test.mjs` needs
 * `stripCommentsForExports` and `hasOffshoreReexport` to test the extractor,
 * and importing the file used to execute a full network refresh and then call
 * `process.exit` — killing the test run mid-suite.
 */
function isMain() {
  return process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
}

if (isMain()) {
  await (SURFACES ? refreshSurfaces() : main());
}

async function main() {

  const claimed = claimedImports();
  const libs = [...claimed.keys()].filter((l) => !ONLY || l === ONLY).sort();

  console.log(c.bold(`\n  API snapshot refresh — ${libs.length} librar${libs.length === 1 ? 'y' : 'ies'}\n`));

  const verified = {};
  let missing = 0;
  let unchecked = 0;

  for (const lib of libs) {
    const want = claimed.get(lib);
    let info;
    try {
      info = await inspect(lib);
    } catch (err) {
      console.log(`  ${c.yellow('?')} ${lib} ${c.dim(`— could not check (${err.message})`)}`);
      unchecked += want.size;
      continue;
    }

    if (!info.names.size) {
      console.log(`  ${c.yellow('?')} ${lib}@${info.version} ${c.dim('— no readable type entry')}`);
      unchecked += want.size;
      continue;
    }

    const ok = [];
    const bad = [];
    for (const [name, files] of want) (info.names.has(name) ? ok : bad).push([name, [...files]]);

    /**
     * Absence is only reportable when the export picture is complete.
     *
     * When a package re-exports from another package — @react-navigation/native
     * takes most of its surface from @react-navigation/core — the names read here
     * are a subset, and a name not found proves nothing. Reporting it as missing
     * is a false accusation against correct documentation, and committing that as
     * ground truth would make the guard reject working code.
     */
    if (!info.complete && bad.length) {
      console.log(
        `  ${c.yellow('?')} ${lib}@${info.version} ` +
          c.dim(`${ok.length}/${want.size} verified — re-exports leave the package, cannot confirm the rest`),
      );
      for (const [name] of bad) console.log(c.dim(`      ${name} — unconfirmed, not absent`));
      unchecked += bad.length;
      if (ok.length) {
        verified[lib] = {
          version_checked: info.version,
          checked_on: new Date().toISOString().slice(0, 10),
          type_entry: info.entry,
          partial: true,
          identifiers_verified: ok.map(([n]) => n).sort(),
        };
      }
      continue;
    }

    const mark = bad.length ? c.red('✗') : c.green('✓');
    console.log(`  ${mark} ${lib}@${info.version} ${c.dim(`${ok.length}/${want.size} verified`)}`);
    for (const [name, files] of bad) {
      console.log(c.red(`      ${name} — not exported`) + c.dim(` (${files.join(', ')})`));
      missing++;
    }

    verified[lib] = {
      version_checked: info.version,
      checked_on: new Date().toISOString().slice(0, 10),
      type_entry: info.entry,
      identifiers_verified: ok.map(([n]) => n).sort(),
      ...(Object.keys(info.peer).length ? { peer_dependencies: info.peer } : {}),
    };
  }

  console.log(
    `\n  ${missing ? c.red(`${missing} identifier(s) not exported`) : c.green('every claimed identifier exists')}` +
      (unchecked ? c.dim(`  ·  ${unchecked} could not be checked`) : '') +
      '\n',
  );

  if (WRITE) {
    const snapshot = JSON.parse(fs.readFileSync(SNAPSHOT, 'utf8'));
    snapshot.verified_imports = { ...(snapshot.verified_imports ?? {}), ...verified };
    snapshot.verified_on = new Date().toISOString().slice(0, 10);
    fs.writeFileSync(SNAPSHOT, `${JSON.stringify(snapshot, null, 2)}\n`);
    console.log(c.dim(`  written to ${path.relative(ROOT, SNAPSHOT)}\n`));
  } else {
    console.log(c.dim('  report only — pass --write to update the snapshot\n'));
  }

  process.exit(missing ? 1 : 0);
}
