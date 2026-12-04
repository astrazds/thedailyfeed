import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const wrapper = fileURLToPath(new URL('../scripts/deploy-compose.sh', import.meta.url));

test('explicit environment files must be readable before Compose starts', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'feed-deploy-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(join(cwd, 'docker'), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o700 });
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: cwd, APP_VERSION: 'test', APP_COMMIT: 'test' };
  delete env.ENV_FILE;
  const run = (withEnv: NodeJS.ProcessEnv) =>
    spawnSync('/bin/sh', [wrapper], { cwd, env: withEnv, encoding: 'utf8' });

  const optional = run(env);
  assert.equal(optional.status, 0);
  assert.match(optional.stdout, /^compose$/m);
  assert.doesNotMatch(optional.stdout, /^--env-file$/m);

  const path = join(cwd, 'chosen.env');
  const missing = run({ ...env, ENV_FILE: path });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /ENV_FILE/);
  assert.doesNotMatch(missing.stdout, /^compose$/m);

  await writeFile(path, '');
  const present = run({ ...env, ENV_FILE: path });
  assert.equal(present.status, 0);
  assert.ok(present.stdout.includes(`--env-file\n${path}\n`));
});
