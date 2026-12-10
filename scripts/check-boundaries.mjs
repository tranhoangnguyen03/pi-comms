import { readdirSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';

const SRC_ROOT = resolve('src');

function collectTsFiles(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) files.push(...collectTsFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.ts')) files.push(full);
  }
  return files.sort();
}

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

function extractSpecifiers(source) {
  const cleaned = stripComments(source);
  const specifiers = new Set();
  for (const re of [
    /\b(?:import|export)\s+(?:type\s+)?[\s\S]*?\bfrom\s*['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /(?:^|[;\n])\s*import\s*['"]([^'"]+)['"]/g,
  ]) {
    for (const match of cleaned.matchAll(re)) {
      specifiers.add(match[1]);
    }
  }
  return [...specifiers];
}

function classifySrc(relPosix) {
  const parts = relPosix.split('/');
  if (parts[0] === 'core') return { layer: 'core' };
  if (parts[0] === 'transport') return { layer: 'transport' };
  if (parts[0] === 'adapters' && parts[1]) return { layer: 'adapter', host: parts[1] };
  return { layer: 'other' };
}

const files = collectTsFiles(SRC_ROOT);
const violations = [];

for (const file of files) {
  const fromRel = relative(SRC_ROOT, file).replace(/\\/g, '/');
  const fromLayer = classifySrc(fromRel);
  const specs = extractSpecifiers(readFileSync(file, 'utf8'));

  for (const spec of specs) {
    if (spec.startsWith('@earendil-works/')) {
      if (fromLayer.layer === 'core' || fromLayer.layer === 'transport' || (fromLayer.layer === 'adapter' && fromLayer.host === 'antigravity')) {
        violations.push(`${fromRel}: forbidden host package import "${spec}"`);
      }
      continue;
    }

    if (!spec.startsWith('.')) continue;

    const targetAbs = resolve(dirname(file), spec);
    const targetFromSrc = relative(SRC_ROOT, targetAbs).replace(/\\/g, '/');
    if (targetFromSrc === '..' || targetFromSrc.startsWith('../')) {
      violations.push(`${fromRel}: relative import "${spec}" escapes src/`);
      continue;
    }

    const toLayer = classifySrc(targetFromSrc);
    if ((fromLayer.layer === 'core' || fromLayer.layer === 'transport') && toLayer.layer === 'adapter') {
      violations.push(`${fromRel}: ${fromLayer.layer} must not import adapter "${targetFromSrc}"`);
    } else if (fromLayer.layer === 'adapter' && toLayer.layer === 'adapter' && fromLayer.host !== toLayer.host) {
      violations.push(`${fromRel}: adapter "${fromLayer.host}" must not import sibling adapter "${targetFromSrc}"`);
    }
  }
}

if (violations.length) {
  console.error('Layer boundary violations:\n' + violations.map((v) => `  - ${v}`).join('\n'));
  process.exit(1);
}

console.log(`Layer boundary check passed (${files.length} files)`);
