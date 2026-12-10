import { execFileSync } from 'node:child_process'
import { closeSync, mkdtempSync, openSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2)
if (
  args.some((arg) => arg !== '--json' && !/^--days=\d+$/.test(arg)) ||
  args.some((arg) => arg.startsWith('--days=') && !(Number(arg.slice(7)) > 0))
) {
  throw new Error('Use activity:live [--days=N] [--json] with a positive day count.')
}
const directory = mkdtempSync(join(tmpdir(), 'drhoodskin-activity-'))
try {
  const archive = join(directory, 'activity.tar')
  const fd = openSync(archive, 'wx', 0o600)
  try {
    execFileSync(
      'ssh',
      [
        '-T',
        '-o',
        'BatchMode=yes',
        'makon-dev-0',
        'docker exec drhoodskin-drhoodskin-1 sh -c "cd /app/data/logs && tar -cf - activity-*.jsonl"',
      ],
      { stdio: ['ignore', fd, 'inherit'] },
    )
  } finally {
    closeSync(fd)
  }
  execFileSync('tar', ['-xf', archive, '-C', directory], { stdio: 'inherit' })
  execFileSync(
    process.execPath,
    [fileURLToPath(new URL('./activity-report.ts', import.meta.url)), ...args],
    {
      env: { ...process.env, LOG_DIR: directory },
      stdio: 'inherit',
    },
  )
} finally {
  rmSync(directory, { recursive: true, force: true })
}
