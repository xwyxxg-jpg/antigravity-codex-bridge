import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const templatePath = path.join(rootDir, 'app', 'template.html');
const entryJsPath = path.join(rootDir, 'app', 'src', 'main.ts');
const entryCssPath = path.join(rootDir, 'app', 'src', 'styles.css');
const outDir = path.join(rootDir, 'dist');
const outHtmlPath = path.join(outDir, 'app.html');

async function build() {
  const [jsResult, cssResult] = await Promise.all([
    esbuild.build({
      entryPoints: [entryJsPath],
      bundle: true,
      write: false,
      format: 'iife',
      platform: 'browser',
      target: 'es2022',
      minify: true,
    }),
    esbuild.build({
      entryPoints: [entryCssPath],
      bundle: true,
      write: false,
      minify: true,
    }),
  ]);

  const jsCode = jsResult.outputFiles[0].text;
  const cssCode = cssResult.outputFiles[0].text;
  const template = fs.readFileSync(templatePath, 'utf8');

  const html = template
    .replace('/*__INLINE_CSS__*/', () => cssCode)
    .replace('/*__INLINE_JS__*/', () => jsCode.replace(/<\/script/gi, '<\\/script'));

  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(outHtmlPath, html, 'utf8');

  const sizeKiB = (Buffer.byteLength(html, 'utf8') / 1024).toFixed(1);
  console.log(`Built ${outHtmlPath} (${sizeKiB} KiB)`);
}

build().catch((err) => {
  console.error(err);
  process.exit(1);
});
