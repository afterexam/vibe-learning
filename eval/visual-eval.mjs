import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
const dir = process.cwd() + '/eval-out';
const r = spawnSync(process.execPath, ['--test', '--import', './scripts/unique-test-ports.mjs', 'test/mcp-connect.test.mjs'], { stdio: 'inherit', env: { ...process.env, VL_SHOTS: dir } });
for (const f of fs.readdirSync(dir)) for (const x of fs.readFileSync(dir + '/' + f).toString('base64').match(/.{1,3000}/g)) fs.appendFileSync('/dev/stderr', 'PNG ' + f + ' ' + x + '\n');
process.exitCode = r.status;
