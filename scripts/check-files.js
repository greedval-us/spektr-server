import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function paths(...args) {
  return git('ls-files', '--cached', '-z', ...args).split('\0').filter(Boolean);
}

// Evaluate the team's staged ignore rules, even when the working copy differs.
function ignoredPaths() {
  const stagedRules = git('show', ':.gitignore');
  const directory = mkdtempSync(join(tmpdir(), 'spektr-files-'));
  const excludes = join(directory, '.gitignore');
  try {
    writeFileSync(excludes, stagedRules);
    return paths('--ignored', '--exclude-from=' + excludes);
  } finally {
    rmSync(excludes, { force: true });
    rmdirSync(directory);
  }
}

function checkFiles() {
  process.chdir(git('rev-parse', '--show-toplevel').trimEnd());
  const blocked = new Set(ignoredPaths());
  const envFiles = paths('--', ':(glob,icase)**/.env', ':(glob,icase)**/.env.*');
  for (const path of envFiles) {
    if (path !== '.env.example') blocked.add(path);
  }
  for (const path of blocked) console.error('Private or ignored file in the Git index:', JSON.stringify(path));

  let failed = blocked.size > 0;
  if (envFiles.includes('.env.example')) {
    const secret = /^\s*(?:export\s+)?(POSTGRES_PASSWORD|PGPASSWORD|DATABASE_URL|GRPC_TOKEN|TELEGRAM_API_ID|TELEGRAM_API_HASH)\s*=(.*)$/i;
    for (const line of git('show', ':.env.example').split(/\r?\n/)) {
      const match = secret.exec(line);
      if (match && !/^\s*(?:''|"")?\s*(?:#.*)?$/.test(match[2])) {
        console.error('Leave the credential field blank in staged .env.example:', match[1]);
        failed = true;
      }
    }
  }
  return !failed;
}

try {
  if (!checkFiles()) process.exitCode = 1;
} catch {
  console.error('File check failed. Run inside the Git repository with .gitignore staged.');
  process.exitCode = 1;
}
