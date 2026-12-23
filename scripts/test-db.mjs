import { execFileSync } from 'node:child_process';

/**
 * npm run db:test — a throwaway MySQL 8.4 (the same version as empower) in Docker, for the tests only, on
 * 127.0.0.1:33307 (root / test). Each test file makes its own database there and drops it. Stop it with
 * `docker rm -f flightdeck-test-mysql`. Never point the tests at empower.
 */

const NAME = 'flightdeck-test-mysql';
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const running = (() => {
  try {
    return docker('inspect', '-f', '{{.State.Running}}', NAME) === 'true';
  } catch {
    return null;
  }
})();

if (running === null) {
  docker('run', '-d', '--name', NAME, '-e', 'MYSQL_ROOT_PASSWORD=test', '-p', '127.0.0.1:33307:3306', 'mysql:8.4', '--innodb-ft-min-token-size=3', '--max-connections=500');
} else if (!running) {
  docker('start', NAME);
}

for (let i = 0; i < 60; i += 1) {
  try {
    docker('exec', NAME, 'mysql', '-uroot', '-ptest', '-e', 'SELECT 1');
    process.stdout.write('Test MySQL ready on 127.0.0.1:33307 (TEST_MYSQL_URL=mysql://root:test@127.0.0.1:33307)\n');
    process.exit(0);
  } catch {
    await new Promise((r) => setTimeout(r, 2000));
  }
}
process.stderr.write('The test MySQL did not start in two minutes. Is Docker running?\n');
process.exit(1);
