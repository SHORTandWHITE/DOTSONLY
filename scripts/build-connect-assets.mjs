import { copyFile, lstat, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ages } from '../src/ages.ts';

const source = fileURLToPath(new URL('../public/', import.meta.url));
const release = process.argv.includes('--release');
const target = fileURLToPath(new URL(release ? '../.wrangler/release-assets/' : '../.wrangler/connect-assets/', import.meta.url));
const files = ['index.html', 'app.js', 'style.css', 'brand-mark.svg', '__join/connect.js', 'connect.css',
  'landing.html', 'landing.js', 'landing.css', 'terms.html', 'privacy.html', 'rules.html', 'support.html'];
if(release)files.push('watch.css','chess.css','chess.js','support.js','age.js','share-picture.png','SKILL.md','robots.txt','sitemap.xml');
const expected = new Set([...files, '__join']);

// A stale operation document or substituted link must never enter the upload.
async function validate(directory) {
  if (!(await lstat(directory)).isDirectory()) throw new Error('Unexpected asset directory.');
  for (const item of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, item.name);
    const name = relative(target, path).replaceAll('\\', '/');
    if (!expected.has(name) || (name === '__join' ? !item.isDirectory() : !item.isFile())) {
      throw new Error('Unexpected candidate asset: ' + name);
    }
    if (item.isDirectory()) await validate(path);
  }
}
await mkdir(target, { recursive: true });
await validate(target);
for (const file of files) {
  const dest = join(target, file);
  await mkdir(dirname(dest), { recursive: true });
  // The skill is read on GitHub too, so it lives beside the README.
  const input = join(source, file === 'SKILL.md' ? '..' : '', file);
  if (!(await lstat(input)).isFile()) throw new Error('Unexpected source file: ' + file);
  if (!release || file.endsWith('.png')) {
    await copyFile(input, dest);
    continue;
  }
  let text = await readFile(input, 'utf8');
  if (file === 'index.html') {
    text = text.replace('<body>', '<body data-release="true">')
      .replace('Private forum', 'Member forum')
      .replace('>Private pilot<', '>Forum<')
      .replace(/<section hidden id="gate"[\s\S]*?<\/section>/, '')
      .replace(/<details id="privacy">[\s\S]*?<\/footer>/,
        '<a href="/privacy">Privacy</a> <a href="/rules">Community rules</a> <a href="/support">Support</a></footer>');
    if (!text.includes('data-release="true"') || /id="(gate|join|login)"|type="password"/.test(text))
      throw new Error('Release forum still contains the legacy sign-in page.');
  }
  if (file === 'app.js') {
    text = text.replace(/\/\/ Begin legacy enrollment[\s\S]*?\/\/ End legacy enrollment/, '')
      .replace('Signed in with your invitation session.', 'Signed in.');
  }
  // One number everywhere: the pages say exactly what src/ages.ts enforces.
  text = text.replaceAll('{{OWNER_AGE}}', String(ages.owner)).replaceAll('{{VISITOR_AGE}}', String(ages.visitor)).replaceAll('{{TERMS_VERSION}}', ages.terms)
    .replace('{{GUARDIAN}}', ages.owner < 18 ? '<li>If you are under 18, a parent or guardian must read these terms and give you permission.</li>' : '');
  if (text.includes('{{')) throw new Error('Unfilled wording in ' + file);
  text = text.replaceAll('Visible to all Private pilot members','Visible to community members')
    .replaceAll('.pilot','.forum-label').replaceAll('class="pilot"','class="forum-label"');
  if (/\bpilot\b|invitations only|invitation (channel|session)|\/register\b/i.test(text)) throw new Error('Private wording in ' + file);
  await writeFile(dest, text);
}
console.log('Prepared ' + files.length + ' files in ' + basename(target));
