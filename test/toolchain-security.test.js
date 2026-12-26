'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { execFileSync } = require('node:child_process');

describe('Development dependency security regressions', () => {
    const root = path.join(__dirname, '..');

    // Check transitive dependencies too: current @iobroker/testing no longer
    // needs the legacy register, and the HTML hot-reload stack must stay out.
    it('does not install the obsolete dev-server stack or legacy TypeScript register', () => {
        const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
        const obsolete = ['@iobroker/dev-server', 'bs-html-injector', 'request', 'xmldom', '@alcalzone/esbuild-register'];
        for (const id of Object.keys(lock.packages)) {
            for (const name of obsolete) {
                assert.ok(!id.endsWith(`/node_modules/${name}`) && id !== `node_modules/${name}`, `${id} is obsolete`);
            }
        }
    });

    // Resolve esbuild from its actual consumer, even if npm nests the dependency.
    it('compiles TypeScript with the patched esbuild used by adapter-dev', () => {
        const adapterDevRequire = createRequire(require.resolve('@iobroker/adapter-dev'));
        const { buildSync, version } = adapterDevRequire('esbuild');
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'siku-build-'));
        try {
            const fixture = path.join(directory, 'fixture.ts');
            const compiled = path.join(directory, 'fixture.cjs');
            fs.writeFileSync(fixture, 'export enum Speed { Off = 0, Low = 1 }; export const answer: number = 42;\n');
            buildSync({ entryPoints: [fixture], outfile: compiled, format: 'cjs', platform: 'node' });
            const result = execFileSync(
                process.execPath,
                ['-e', 'process.stdout.write(JSON.stringify(require(process.argv[1])));', compiled],
                { cwd: root, encoding: 'utf8' },
            );
            assert.deepEqual(JSON.parse(result), { Speed: { 0: 'Off', 1: 'Low', Off: 0, Low: 1 }, answer: 42 });
            const [major, minor, patch] = version.split('.').map(Number);
            assert.ok(major > 0 || minor > 25 || (minor === 25 && patch >= 12), 'esbuild must include the security fix');
        } finally {
            fs.rmSync(directory, { recursive: true, force: true });
        }
    });

    // A compatible glob upgrade must not silently drop tests or coverage sources.
    it('matches the full TypeScript inventory for Mocha and NYC', async () => {
        const files = fs.readdirSync(path.join(root, 'src'), { recursive: true })
            .filter(file => file.endsWith('.ts'))
            .map(file => `src/${file.split(path.sep).join('/')}`)
            .sort();
        const mochaRequire = createRequire(require.resolve('mocha'));
        const tests = mochaRequire('glob').sync('src/**/*.test.ts', { cwd: root, posix: true });
        assert.deepEqual(tests.sort(), files.filter(file => file.endsWith('.test.ts')));

        const TestExclude = createRequire(require.resolve('nyc'))('test-exclude');
        const coverage = new TestExclude({
            cwd: root,
            extension: ['.ts'],
            include: ['src/**/*.ts'],
            exclude: ['src/**/*.test.ts', 'src/**/*.d.ts'],
        });
        const sources = files.filter(file => !file.endsWith('.test.ts') && !file.endsWith('.d.ts'));
        assert.deepEqual((await coverage.glob()).sort(), sources);
    });

    // The upstream processinfo fix uses node:crypto instead of vulnerable uuid.
    // Exercise the real NYC consumer rather than forcing a uuid major override.
    it('keeps NYC process IDs working without the old uuid dependency', () => {
        const processInfoPath = require.resolve('istanbul-lib-processinfo');
        const processInfoRequire = createRequire(processInfoPath);
        assert.equal(processInfoRequire('./package.json').dependencies.uuid, undefined);
        const { ProcessInfo } = require(processInfoPath);
        const first = new ProcessInfo().uuid;
        assert.match(first, /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/u);
        assert.notEqual(first, new ProcessInfo().uuid);
    });
});
