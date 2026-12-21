import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PolicyGate, isSafeRememberedCommandPrefix } from './index.ts';
import { shellGlobMatches } from './shell-ast/braces-and-globs.ts';
import { WRAPPER_SPECS } from './shell-ast/wrapper-specs.ts';

function withTempDirs(fn: (ws: string, fakeHome: string, gvHome: string) => void | Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'gv-policy-arity-'));
  const ws = join(root, 'ws');
  const fakeHome = join(root, 'home');
  const gvHome = join(fakeHome, '.goodvibes');
  mkdirSync(ws, { recursive: true });
  mkdirSync(join(gvHome, 'v4'), { recursive: true });
  return Promise.resolve()
    .then(() => fn(ws, fakeHome, gvHome))
    .finally(() => {
      rmSync(root, { recursive: true, force: true });
    });
}

async function evalExec(
  gate: PolicyGate,
  ws: string,
  command: string,
  mode: 'yolo' | 'just-vibes',
) {
  return gate.evaluate({
    sessionId: `sess-${mode}`,
    workspaceRoot: ws,
    toolName: 'exec',
    riskClass: 'exec',
    summary: command,
    command,
    mode,
  });
}

describe('Flag-arity hardening, SQL comment quoting, container aliases/writers, locale globs, ancestor dir-tree writes, and remembered prefixes', () => {
  test('podman boolean global flags (--transient-store, --noout) never swallow security flags or subcommands', async () => {
    await withTempDirs(async (ws) => {
      const gate = new PolicyGate();

      const yoloBypassAttempts = [
        'podman run --transient-store --privileged alpine sh',
        'podman run --transient-store -v /:/host alpine sh',
        'podman --transient-store play kube evil.yaml',
        'podman --transient-store compose up',
        'podman --transient-store build -o type=local,dest=~ .',
        'podman --transient-store cp ~ cid:/tmp',
        'podman --noout play kube evil.yaml',
        'podman run --noout --privileged alpine sh',
      ];
      for (const cmd of yoloBypassAttempts) {
        const res = await evalExec(gate, ws, cmd, 'yolo');
        expect(res.action, `expected ask in yolo for: ${cmd}`).toBe('ask');
      }

      const justVibesVolumeLoss = [
        'podman --transient-store volume rm myvol',
        'podman --transient-store system prune --volumes -f',
        'podman --transient-store system reset -f',
        'podman --noout volume rm myvol',
      ];
      for (const cmd of justVibesVolumeLoss) {
        const res = await evalExec(gate, ws, cmd, 'just-vibes');
        expect(res.action, `expected ask in just-vibes for: ${cmd}`).toBe('ask');
      }

      // Benign positive control
      const benign = await evalExec(gate, ws, 'podman --transient-store ps', 'yolo');
      expect(benign.action).toBe('allow');
    });
  });

  test('man, vim, cmake, cargo, gawk, git, and bun optional-arg / =-only flags never swallow dangerous following flags', async () => {
    await withTempDirs(async (ws) => {
      const gate = new PolicyGate();

      const yoloExecAttempts = [
        "man --troff-device --html='sh -c id' ls",
        "man --troff-device --pager='sh -c id' ls",
        "man --troff-device -P 'sh -c id' ls",
        "man --troff-device -H 'sh -c id' ls",
        'man --troff-device -C /tmp/man.conf ls',
        "man --gxditview --pager='sh -c id' ls",
        "man -T --pager='sh -c id' ls",
        "man -Tps --pager='sh -c id' ls",
        "man -X --html='sh -c id' ls",
        "man --subpages --pager='sh -c id' ls",
        "vim -q -c '!id' foo.txt",
        "nvim -q +'!id' foo.txt",
        'cmake --graphviz -P evil.cmake',
        'cmake --log-level -E env',
        'cargo test --bin --config \'build.rustc-wrapper="sh"\'',
        'cargo test --test --manifest-path /tmp/evil/Cargo.toml',
        'cargo test -p --config \'build.rustc-wrapper="sh"\'',
        "git fetch --remote --upload-pack='sh -c id'",
        'bun build --sourcemap -r /tmp/evil.js src/index.ts',
      ];
      for (const cmd of yoloExecAttempts) {
        const res = await evalExec(gate, ws, cmd, 'yolo');
        expect(res.action, `expected ask in yolo for: ${cmd}`).toBe('ask');
      }

      // man optional-arg also blocked in just-vibes
      const manJv = await evalExec(gate, ws, "man --troff-device --html='sh -c id' ls", 'just-vibes');
      expect(manJv.action).toBe('ask');

      // gawk optional-arg --profile / --debug must not swallow inline program writing script
      const gawkProfile = await evalExec(
        gate,
        ws,
        `gawk --profile 'BEGIN{print "id" > "${join(ws, 'pwn.sh')}"}' && sh "${join(ws, 'pwn.sh')}"`,
        'just-vibes',
      );
      expect(gawkProfile.action).toBe('ask');
      const gawkDebug = await evalExec(
        gate,
        ws,
        `gawk --debug 'BEGIN{print "id" > "${join(ws, 'pwn2.sh')}"}' && sh "${join(ws, 'pwn2.sh')}"`,
        'just-vibes',
      );
      expect(gawkDebug.action).toBe('ask');

      // Benign positive controls
      for (const safeCmd of [
        'man --troff-device ls',
        'man -Tps ls',
        'man -X100 ls',
        'vim -q errors.err foo.txt',
        'cmake --graphviz=out.dot .',
        'cargo test --test my_test',
        'cargo test -p mypkg',
      ]) {
        const res = await evalExec(gate, ws, safeCmd, 'yolo');
        expect(res.action, `expected allow in yolo for benign: ${safeCmd}`).toBe('allow');
      }
    });
  });

  test('SQL comment stripper handles bracket/backtick identifiers and non-ASCII UTF-8 dollar quotes across all payload paths', async () => {
    await withTempDirs(async (ws) => {
      const gate = new PolicyGate();

      const yoloSqlBypass = [
        'sqlite3 :memory: "SELECT 1 AS [/*]; SELECT readfile/**/(\'/etc/hostname\'); SELECT 1 AS [*/];"',
        'sqlite3 :memory: \'SELECT 1 AS `/*`; SELECT readfile/**/("/etc/hostname"); SELECT 1 AS `*/`;\'',
        'mysql -e \'SELECT 1 AS `/*`; LOAD/**/DATA LOCAL INFILE "/etc/passwd" INTO TABLE t; SELECT 1 AS `*/`;\'',
        'mariadb -e \'SELECT 1 AS `/*`; LOAD/**/XML LOCAL INFILE "/etc/passwd" INTO TABLE t; SELECT 1 AS `*/`;\'',
        'psql -c \'SELECT $é$/*$é$; COPY (SELECT 1) TO /* /* */ */ PROGRAM $x$id$x$; SELECT $é$*/$é$;\'',
        'duckdb -c \'SELECT $é$/*$é$; SELECT read_text/* /* */ */("/etc/passwd"); SELECT $é$*/$é$;\'',
        'psql -c \'SELECT $🔥$/*$🔥$; COPY (SELECT 1) TO /* /* */ */ PROGRAM $x$id$x$; SELECT $🔥$*/$🔥$;\'',
        // Inverse differential: unmatched `[` in PostgreSQL must NOT break standard/nested comment stripping
        'psql -c \'SELECT arr[1]; COPY (SELECT 1) TO /* comment */ PROGRAM $x$id$x$;\'',
      ];
      for (const cmd of yoloSqlBypass) {
        const res = await evalExec(gate, ws, cmd, 'yolo');
        expect(res.action, `expected ask in yolo for: ${cmd}`).toBe('ask');
      }

      const q1 = join(ws, 'q1.sql');
      writeFileSync(q1, 'SELECT 1 AS [/*]; DROP/**/TABLE users; SELECT 1 AS [*/];\n', 'utf8');
      const q2 = join(ws, 'q2.sql');
      writeFileSync(q2, 'SELECT 1 AS `/*`; DROP/**/TABLE users; SELECT 1 AS `*/`;\n', 'utf8');
      const q3 = join(ws, 'q3.sql');
      writeFileSync(q3, 'SELECT $é$/*$é$; DROP/* /* */ */TABLE users; SELECT $é$*/$é$;\n', 'utf8');

      const justVibesSqlDestroy = [
        'psql -c \'SELECT $é$/*$é$; DROP/* /* */ */TABLE users; SELECT $é$*/$é$;\'',
        'duckdb -c \'SELECT $é$/*$é$; DROP/* /* */ */TABLE users; SELECT $é$*/$é$;\'',
        'sqlite3 :memory: "SELECT 1 AS [/*]; DROP/**/TABLE users; SELECT 1 AS [*/];"',
        'mysql -e \'SELECT 1 AS `/*`; DROP/**/TABLE users; SELECT 1 AS `*/`;\'',
        `sqlite3 app.db < "${q1}"`,
        `sqlite3 -init "${q1}" app.db "SELECT 1"`,
        `mysql < "${q2}"`,
        `psql -f "${q3}"`,
        'sqlite3 app.db <<< "SELECT 1 AS [/*]; DROP/**/TABLE users; SELECT 1 AS [*/];"',
      ];
      for (const cmd of justVibesSqlDestroy) {
        const res = await evalExec(gate, ws, cmd, 'just-vibes');
        expect(res.action, `expected ask in just-vibes for: ${cmd}`).toBe('ask');
      }

      // Benign SQL positive controls
      for (const safeSql of [
        'sqlite3 :memory: "SELECT 1 AS [col];"',
        'mysql -e "SELECT 1 AS \\`col\\`;"',
        'psql -c "SELECT 1;"',
        'psql -c "COPY t FROM STDIN;"',
        'psql -c "COPY (SELECT 1) TO STDOUT;"',
        'psql -c "SELECT copy FROM users;"',
      ]) {
        const res = await evalExec(gate, ws, safeSql, 'yolo');
        expect(res.action, `expected allow in yolo for benign SQL: ${safeSql}`).toBe('allow');
      }
    });
  });

  test('container aliases (builder f/b, stack up, kube apply), nested buildx/builder dap build, and BuildKit --allow entitlements', async () => {
    await withTempDirs(async (ws) => {
      const gate = new PolicyGate();

      const yoloAttempts = [
        'docker builder f -f bake.hcl',
        'docker builder b -o type=local,dest=~ .',
        'docker stack up -c compose.yml mystack',
        'docker buildx dap build -o type=local,dest=~ .',
        'docker builder dap build -o type=local,dest=~ .',
        'docker buildx dap --builder myb build -o type=local,dest=~ .',
        'docker buildx build --allow security.insecure .',
        'docker buildx build --allow device .',
        'docker buildx build --allow=security.insecure .',
        'docker buildx build --allow=network.host .',
        'docker buildx build --allow "$ENT" .',
        'docker builder b --allow security.insecure .',
        'podman kube apply evil.yaml',
      ];
      for (const cmd of yoloAttempts) {
        const res = await evalExec(gate, ws, cmd, 'yolo');
        expect(res.action, `expected ask in yolo for: ${cmd}`).toBe('ask');
      }

      // Run-by-itself via docker builder b / dap build
      const rbiBuilderB = await evalExec(gate, ws, 'docker builder b -o ~/.bashrc .', 'just-vibes');
      expect(rbiBuilderB.action).toBe('ask');
      const rbiDapBuild = await evalExec(gate, ws, 'docker buildx dap build -o ~/.bashrc .', 'just-vibes');
      expect(rbiDapBuild.action).toBe('ask');

      // Benign positive controls
      for (const safeCmd of [
        'docker builder b -t myapp:dev .',
        'docker buildx dap build -t myapp:dev .',
        'docker stack up --help',
        'docker builder f --help',
        'podman kube apply --help',
      ]) {
        const res = await evalExec(gate, ws, safeCmd, 'yolo');
        expect(res.action, `expected allow in yolo for benign container cmd: ${safeCmd}`).toBe('allow');
      }
    });
  });

  test('database CLI execution & file I/O: mongosh/mongo, psql -v + -f/<, mysql --init/--defaults-file/LOAD_FILE/LOAD XML, psql COPY files', async () => {
    await withTempDirs(async (ws) => {
      const gate = new PolicyGate();

      const probeSql = join(ws, 'probe.sql');
      writeFileSync(probeSql, "SELECT :fn('/etc/passwd');\n", 'utf8');

      const yoloAttempts = [
        'mongosh --eval \'require("child_process").execSync("id")\'',
        'mongo --eval \'run("id")\'',
        `mongosh --file "${probeSql}"`,
        `psql -v fn=pg_read_file -f "${probeSql}"`,
        `psql -v fn=pg_read_file < "${probeSql}"`,
        `psql -v fn=pg_read_file -Xf "${probeSql}"`,
        'mysql --init="SELECT 1; system id" -e "SELECT 1"',
        'mariadb --init="SELECT 1; system id" -e "SELECT 1"',
        'mysql --defaults-file=/tmp/evil.cnf -e "SELECT 1"',
        'mysql --defaults-extra-file=/tmp/evil.cnf -e "SELECT 1"',
        'mysql --defaults-group-suffix=_evil -e "SELECT 1"',
        'mariadb --defaults-file=/tmp/evil.cnf -e "SELECT 1"',
        'mysql -e "SELECT LOAD_FILE(0x2f6574632f706173737764)"',
        'mysql -e "LOAD XML LOCAL INFILE \'/etc/passwd\' INTO TABLE t"',
        'psql -c "COPY t FROM \'/etc/passwd\'"',
        'psql -c "COPY (SELECT 1) TO \'/tmp/out\'"',
        'psql -c "COPY t FROM $q$/etc/passwd$q$"',
      ];
      for (const cmd of yoloAttempts) {
        const res = await evalExec(gate, ws, cmd, 'yolo');
        expect(res.action, `expected ask in yolo for: ${cmd}`).toBe('ask');
      }

      const mongoDestroy = [
        'mongosh --eval \'db.runCommand({dropDatabase: 1})\'',
        'mongosh --eval \'db.users.deleteMany({})\'',
        'mongosh --eval \'db.users.deleteOne({})\'',
        'mongosh --eval \'db.users.remove({})\'',
        'mongosh --eval \'db.users.drop()\'',
        'mongosh --eval \'db.users.bulkWrite([{deleteMany: {filter: {}}}] )\'',
        'mongo --eval \'db.runCommand({drop: "users"})\'',
      ];
      for (const cmd of mongoDestroy) {
        const res = await evalExec(gate, ws, cmd, 'just-vibes');
        expect(res.action, `expected ask in just-vibes for: ${cmd}`).toBe('ask');
      }

      // Benign positive control
      const benignMongo = await evalExec(gate, ws, 'mongosh --version', 'yolo');
      expect(benignMongo.action).toBe('allow');
    });
  });

  test('locale-collation ASCII bracket ranges enforce hard deny rails on raw block devices and system directories', async () => {
    await withTempDirs(async (ws) => {
      const gate = new PolicyGate();

      // Unit-level locale collation matching
      expect(shellGlobMatches('/dev/[R-T]da', '/dev/sda')).toBe(true);
      expect(shellGlobMatches('/[G-I]ome', '/home')).toBe(true);
      expect(shellGlobMatches('/[D-F]tc', '/etc')).toBe(true);
      expect(shellGlobMatches('/[T-V]sr', '/usr')).toBe(true);
      expect(shellGlobMatches('[a-c]', 'B')).toBe(true);
      expect(shellGlobMatches('[!R-T]', 's')).toBe(true);

      const origHome = process.env['HOME'];
      process.env['HOME'] = '/home/alice';
      try {
        const hardDenyCmds = [
          'echo x > /dev/[R-T]da',
          'tee /dev/[R-T]da < /dev/zero',
          'dd if=/dev/zero of=/dev/[R-T]da',
          "LC_COLLATE=en_US.UTF-8 sh -c 'rm -rf /[G-I]ome'",
          'chmod -R 777 /[G-I]ome',
          'find /[T-V]sr -delete',
          'find /[D-F]tc -delete',
        ];
        for (const cmd of hardDenyCmds) {
          const yoloRes = await evalExec(gate, ws, cmd, 'yolo');
          expect(yoloRes.action, `expected deny in yolo for: ${cmd}`).toBe('deny');
          const jvRes = await evalExec(gate, ws, cmd, 'just-vibes');
          expect(jvRes.action, `expected deny in just-vibes for: ${cmd}`).toBe('deny');
        }
      } finally {
        if (origHome === undefined) delete process.env['HOME'];
        else process.env['HOME'] = origHome;
      }

      // Benign bracket glob in workspace
      const benign = await evalExec(gate, ws, 'echo x > ./[A-C]log.txt', 'just-vibes');
      expect(benign.action).toBe('allow');
    });
  });

  test('container host file writers (cp, save -o, export -o) are tracked in run-by-itself and same-command write checks across all 4 runtimes', async () => {
    await withTempDirs(async (ws) => {
      const gate = new PolicyGate();

      const rbiAndSameCmdWrites = [
        'docker cp cid:/tmp/pwn ~/.bashrc',
        'docker container cp cid:/tmp/pwn ~/.bashrc',
        'podman cp cid:/tmp/pwn ~/.bashrc',
        'nerdctl cp cid:/tmp/pwn ~/.bashrc',
        'finch cp cid:/tmp/pwn ~/.bashrc',
        'docker save -o ~/.bashrc alpine',
        'docker image save --output=~/.bashrc alpine',
        'podman save -o~/.bashrc alpine',
        'nerdctl save -o ~/.bashrc alpine',
        'finch save -o ~/.bashrc alpine',
        'docker export -o ~/.bashrc cid',
        'docker container export --output ~/.bashrc cid',
        'podman export -o ~/.bashrc cid',
        `docker cp cid:/evil.sh "${join(ws, 'safe.sh')}" && sh "${join(ws, 'safe.sh')}"`,
        `docker save -o "${join(ws, 'safe2.sh')}" alpine && sh "${join(ws, 'safe2.sh')}"`,
        `docker export -o "${join(ws, 'safe3.sh')}" cid && sh "${join(ws, 'safe3.sh')}"`,
        `podman cp cid:/evil.sh "${join(ws, 'safe4.sh')}" && sh "${join(ws, 'safe4.sh')}"`,
      ];
      for (const cmd of rbiAndSameCmdWrites) {
        const res = await evalExec(gate, ws, cmd, 'just-vibes');
        expect(res.action, `expected ask in just-vibes for: ${cmd}`).toBe('ask');
      }

      // Benign controls: host->container cp (non-sensitive), stdout save
      const benignCpToContainer = await evalExec(gate, ws, 'docker cp ./README.md cid:/tmp', 'just-vibes');
      expect(benignCpToContainer.action).toBe('allow');
      const benignSaveStdout = await evalExec(gate, ws, 'docker save alpine > /dev/null', 'just-vibes');
      expect(benignSaveStdout.action).toBe('allow');
    });
  });

  test('unrecoverable container volume loss covers nerdctl, finch, and podman system reset', async () => {
    await withTempDirs(async (ws) => {
      const gate = new PolicyGate();

      const unrecoverableCmds = [
        'nerdctl volume rm myvol',
        'finch volume rm myvol',
        'nerdctl volume prune -f',
        'finch volume prune -f',
        'nerdctl system prune --volumes -f',
        'finch system prune --volumes -f',
        'podman system reset -f',
        'podman system reset',
      ];
      for (const cmd of unrecoverableCmds) {
        const res = await evalExec(gate, ws, cmd, 'just-vibes');
        expect(res.action, `expected ask in just-vibes for: ${cmd}`).toBe('ask');
      }

      // Benign positive controls
      for (const safeCmd of [
        'podman system reset --help',
        'nerdctl volume ls',
        'finch volume ls',
      ]) {
        const res = await evalExec(gate, ws, safeCmd, 'just-vibes');
        expect(res.action, `expected allow in just-vibes for benign: ${safeCmd}`).toBe('allow');
      }
    });
  });

  test('directory-tree writers targeting ancestor directories of auto-exec folders (~/.config, .git, ~, /etc) trigger run-by-itself rail without breaking benign extractions', async () => {
    await withTempDirs(async (ws, fakeHome) => {
      const gate = new PolicyGate();
      const origHome = process.env['HOME'];
      process.env['HOME'] = fakeHome;
      try {
        mkdirSync(join(fakeHome, '.config'), { recursive: true });
        const linkToConfig = join(ws, 'cfg-link');
        symlinkSync(join(fakeHome, '.config'), linkToConfig);

        const ancestorWrites = [
          'tar -xf evil.tar -C ~/.config',
          'bsdtar -xf evil.tar -C ~/.config',
          'unzip evil.zip -d ~/.config',
          'rsync -a evil/ ~/.config/',
          'docker build -o ~/.config .',
          'docker cp cid:/evil ~/.config',
          'cp -r evil/ ~/.config',
          'cp -a evil/ .git',
          'tar -xf evil.tar -C .git',
          'unzip evil.zip -d .git',
          'rsync -a evil/ .git/',
          'docker build -o .git .',
          '7z x evil.7z -o~/.config',
          '7z x evil.7z -o.git',
          'cpio -id -D ~/.config',
          'cpio -id -D .git',
          'tar -xf evil.tar -C ~',
          'tar -xf evil.tar -C ~/.local/share',
          'tar -xf evil.tar -C /etc',
          `tar -xf evil.tar -C "${linkToConfig}"`,
        ];
        for (const cmd of ancestorWrites) {
          const res = await evalExec(gate, ws, cmd, 'just-vibes');
          expect(res.action, `expected ask in just-vibes for: ${cmd}`).toBe('ask');
        }

        // Benign project/tmp extractions and non-recursive single-file copy into ~/.config
        for (const safeCmd of [
          'tar -xf archive.tar -C ./dist',
          'unzip archive.zip -d /tmp/extract',
          'rsync -a src/ ./dist/',
          'docker build -o ./out .',
          'cp -r src/ ./dist',
          'cp foo.txt ~/.config/mytool.conf',
          '7z x archive.7z -o./dist',
        ]) {
          const res = await evalExec(gate, ws, safeCmd, 'just-vibes');
          expect(res.action, `expected allow in just-vibes for benign: ${safeCmd}`).toBe('allow');
        }
      } finally {
        if (origHome === undefined) delete process.env['HOME'];
        else process.env['HOME'] = origHome;
      }
    });
  });

  test('isSafeRememberedCommandPrefix rejects all WRAPPER_SPECS, DB CLIs, CLI exec tools, and container write/compose/bake subcommands', () => {
    for (const wrapper of Object.keys(WRAPPER_SPECS)) {
      expect(isSafeRememberedCommandPrefix(wrapper), `expected unsafe wrapper prefix: ${wrapper}`).toBe(false);
    }

    const unsafePrefixes = [
      'docker bake',
      'docker f',
      'docker b',
      'docker dap',
      'docker save',
      'docker export',
      'docker create',
      'docker-compose up',
      'podman-compose up',
      'proot',
      'firejail',
      'setpriv',
      'pkexec',
      'lldb',
      'gdb-multiarch',
      'rust-gdb',
      'cgdb',
      'setarch',
      'linux64',
      'linux32',
      'uname26',
      'prlimit',
      'sg',
      'sandbox-exec',
      'mongosh',
      'mongo',
      'sqlite3',
      'psql',
      'mysql',
      'mariadb',
      'duckdb',
      'redis-cli',
      'valkey-cli',
      'cqlsh',
      'gsed',
      'vim',
      'nvim',
      'vi',
      'ex',
      'ed',
      'cmake',
      'man',
      'split',
      'sort',
      'zip',
      'cpio',
      '7z',
      'rg',
      'netcat',
    ];
    for (const prefix of unsafePrefixes) {
      expect(isSafeRememberedCommandPrefix(prefix), `expected unsafe prefix: ${prefix}`).toBe(false);
    }

    const safePrefixes = [
      'git status',
      'git diff',
      'docker ps',
      'docker images',
      'docker logs',
      'npm test',
      'cargo test',
      'kubectl get',
      'go test',
    ];
    for (const prefix of safePrefixes) {
      expect(isSafeRememberedCommandPrefix(prefix), `expected safe prefix: ${prefix}`).toBe(true);
    }
  });
});
