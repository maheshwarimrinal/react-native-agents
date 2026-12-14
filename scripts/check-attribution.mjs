#!/usr/bin/env node
// Blocks AI-assistant attribution (Claude) from commits, PR descriptions and code.
//
//   node scripts/check-attribution.mjs --message <file>        commit-msg hook
//   node scripts/check-attribution.mjs --commits <base>..<head> commit messages + authors
//   node scripts/check-attribution.mjs --diff <base>..<head>    added lines in the diff
//   node scripts/check-attribution.mjs --text-env PR_BODY       text held in an env var
//
// Mentions of Claude as a product the agents support (Claude Code, CLAUDE.md, ...) are fine;
// only attribution lines are rejected.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const SELF = 'scripts/check-attribution.mjs';
const C = 'cla' + 'ude'; // split so this file does not match itself
export const PATTERNS = [
  [new RegExp(`co-authored-by:[^\\n]*(${C}|anthropic)`, 'i'), 'Co-Authored-By trailer naming Claude'],
  [new RegExp(`${C}-session:`, 'i'), 'Claude session trailer'],
  [new RegExp(`generated (with|by) \\[?${C}( code)?`, 'i'), '"Generated with Claude" line'],
  [new RegExp(`${C}\\.ai/code/session_`, 'i'), 'Claude session link'],
  [new RegExp(`noreply@${'anthropic'}\\.com`, 'i'), 'Claude noreply address'],
];

export function findAttribution(text) {
  const hits = [];
  text.split('\n').forEach((line, i) => {
    for (const [re, why] of PATTERNS) if (re.test(line)) hits.push({ line: i + 1, text: line.trim(), why });
  });
  return hits;
}

const git = (...a) => execFileSync('git', a, { encoding: 'utf8', maxBuffer: 1 << 28 });

function report(where, hits) {
  for (const h of hits) console.error(`✗ ${where}:${h.line}: ${h.why}\n    ${h.text}`);
  return hits.length;
}

function main(argv) {
  const [mode, arg] = argv;
  let bad = 0;
  if (mode === '--message') {
    bad += report('commit message', findAttribution(readFileSync(arg, 'utf8')));
  } else if (mode === '--text-env') {
    bad += report(arg, findAttribution(process.env[arg] ?? ''));
  } else if (mode === '--commits') {
    const log = git('log', '--format=%H%x00%an <%ae>%x00%cn <%ce>%x00%B%x1e', arg);
    for (const rec of log.split('\x1e').map((r) => r.trim()).filter(Boolean)) {
      const [sha, author, committer, body] = rec.split('\x00');
      bad += report(`commit ${sha.slice(0, 7)}`, findAttribution(`${author}\n${committer}\n${body}`));
    }
  } else if (mode === '--diff') {
    const diff = git('diff', '--unified=0', '--no-color', arg, '--', '.', `:!${SELF}`);
    let file = '?';
    for (const line of diff.split('\n')) {
      if (line.startsWith('+++ ')) file = line.slice(6);
      else if (line.startsWith('+')) bad += report(file, findAttribution(line.slice(1)).map((h) => ({ ...h, line: '+' })));
    }
  } else {
    console.error('usage: check-attribution.mjs --message <file> | --commits <range> | --diff <range> | --text-env <VAR>');
    process.exit(2);
  }
  if (bad) {
    console.error(`\n${bad} AI attribution line(s) found. This repository does not credit Claude as an author or contributor; remove them.`);
    process.exit(1);
  }
  console.log('No AI attribution found.');
}

if (import.meta.url === `file://${process.argv[1]}`) main(process.argv.slice(2));
