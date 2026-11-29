import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const WORKER_REVISION = /^const BUILD_REVISION = '(?:development|[0-9a-f]{64})';$/m;
const HTML_REVISION = /<meta name="94ai-build-revision" content="(?:development|[0-9a-f]{64})"\s*\/?>/;
export function stampPwaBuild(outputDirectory) {
  const root = path.resolve(outputDirectory);
  const files = [];
  const walk = relative => {
    for (const entry of fs.readdirSync(path.join(root, relative), { withFileTypes: true })) {
      const name = path.posix.join(relative, entry.name);
      if (entry.isDirectory()) walk(name);
      else if (entry.isFile()) files.push(name);
      else throw new Error('PWA build contains a non-regular entry');
    }
  };
  walk('');
  const htmlPath = path.join(root, 'index.html'), workerPath = path.join(root, 'sw.js');
  const html = fs.readFileSync(htmlPath, 'utf8'), worker = fs.readFileSync(workerPath, 'utf8');
  if (!WORKER_REVISION.test(worker) || !HTML_REVISION.test(html)) throw new Error('PWA build revision markers are missing');
  const normalizedWorker = worker.replace(WORKER_REVISION, "const BUILD_REVISION = 'development';");
  const normalizedHtml = html.replace(HTML_REVISION, '<meta name="94ai-build-revision" content="development" />');
  const hash = crypto.createHash('sha256');
  for (const name of files.sort()) {
    const bytes = name === 'sw.js' ? Buffer.from(normalizedWorker)
      : name === 'index.html' ? Buffer.from(normalizedHtml) : fs.readFileSync(path.join(root, name));
    hash.update(JSON.stringify([name, bytes.length])); hash.update(bytes);
  }
  const revision = hash.digest('hex');
  fs.writeFileSync(workerPath, normalizedWorker.replace(WORKER_REVISION, `const BUILD_REVISION = '${revision}';`));
  fs.writeFileSync(htmlPath, normalizedHtml.replace(HTML_REVISION, `<meta name="94ai-build-revision" content="${revision}" />`));
  return revision;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 3) throw new Error('Provide the generated web output directory');
  console.log(`PWA_BUILD_REVISION=${stampPwaBuild(process.argv[2])}`);
}
