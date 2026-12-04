const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const source = path.join(root, 'src', 'shell', 'heic2jpg_shell.rs');
const output = path.join(root, 'resources', 'HEIC2JPG-Shell.exe');

function findRustc() {
  if (process.platform !== 'win32') return null;
  const userProfile = process.env.USERPROFILE || '';
  const cargoRustc = userProfile ? path.join(userProfile, '.cargo', 'bin', 'rustc.exe') : '';
  const candidates = [cargoRustc, 'rustc.exe'].filter(Boolean);
  for (const candidate of candidates) {
    try {
      execFileSync(candidate, ['--version'], { stdio: 'ignore', windowsHide: true });
      return candidate;
    } catch {
      // Try next candidate.
    }
  }
  return null;
}

function main() {
  const rustc = findRustc();
  if (!rustc) {
    if (fs.existsSync(output)) {
      console.log('Using existing HEIC2JPG-Shell.exe (rustc unavailable).');
      return;
    }
    throw new Error('Rust compiler (rustc.exe) not found to build HEIC2JPG-Shell.exe.');
  }
  fs.mkdirSync(path.dirname(output), { recursive: true });
  const pdb = output.replace(/\.exe$/i, '.pdb');
  if (fs.existsSync(pdb)) fs.rmSync(pdb, { force: true });
  const args = [
    '--edition',
    '2021',
    '-O',
    '-C',
    'debuginfo=0',
    '-C',
    'strip=symbols',
    '-C',
    'link-arg=/DEBUG:NONE',
    '-C',
    'target-feature=+crt-static',
    '-o',
    output,
    source,
  ];
  execFileSync(rustc, args, { stdio: 'inherit', windowsHide: true });
  if (fs.existsSync(pdb)) fs.rmSync(pdb, { force: true });
  console.log(`Built ${path.relative(root, output)} (${fs.statSync(output).size} bytes).`);
}

main();
