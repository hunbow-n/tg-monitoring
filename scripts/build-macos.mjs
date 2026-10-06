import {spawnSync} from 'node:child_process';
import {chmodSync, cpSync, existsSync, mkdirSync, readdirSync, writeFileSync} from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2), value = name => args[args.indexOf(name) + 1];
const identity = value('--identity'), team = value('--team'), node = value('--node');
if (!args.includes('--identity') || !identity || identity === '-' || !args.includes('--team') || !/^[A-Z0-9]{10}$/.test(team || '') || !args.includes('--node') || !path.isAbsolute(node || '')) throw new Error('Required: --identity stable-signing-identity --team TEAMID --node absolute-official-node-binary. Ad-hoc signing is not accepted.');

function run(command, argv) {
    const r = spawnSync(command, argv, {encoding: 'utf8'});
    if (r.status !== 0) throw new Error(r.stderr || r.error || 'Build failed');
    return r.stdout;
}

const linked = run('/usr/bin/otool', ['-L', node]).split('\n').slice(1).map(line => line.trim().split(' ')[0]).filter(Boolean);
if (linked.some(lib => !lib.startsWith('/usr/lib/') && !lib.startsWith('/System/Library/'))) throw new Error('Node must not load writable external libraries; use the official self-contained macOS binary.');
run('/usr/bin/swift', ['build', '-c', 'release', '--package-path', 'native/macos']);
const output = path.resolve('build/Monitor.app');
if (existsSync(output)) throw new Error('Output already exists; choose a clean checkout/build location.');
mkdirSync(path.join(output, 'Contents/MacOS'), {recursive: true});
mkdirSync(path.join(output, 'Contents/Resources/backend'), {recursive: true});
cpSync('native/macos/.build/release/MonitorHost', path.join(output, 'Contents/MacOS/MonitorHost'));
cpSync(node, path.join(output, 'Contents/MacOS/monitor-node'));
for (const name of ['src', 'public', 'node_modules', 'package.json', 'package-lock.json']) cpSync(name, path.join(output, 'Contents/Resources/backend', name), {
    recursive: true,
    filter: file => !file.includes('/.bin') && !file.endsWith('.test.mjs')
});

if (readdirSync(output, {recursive: true, withFileTypes: true}).some(entry => entry.isSymbolicLink())) throw new Error('Package must not contain symlinks.');
writeFileSync(path.join(output, 'Contents/Info.plist'), `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.aiant.monitor</string><key>CFBundleExecutable</key><string>MonitorHost</string><key>CFBundlePackageType</key><string>APPL</string><key>CFBundleVersion</key><string>1</string><key>MonitorTeamID</key><string>${team}</string></dict></plist>`);
chmodSync(path.join(output, 'Contents/MacOS/MonitorHost'), 0o755);
chmodSync(path.join(output, 'Contents/MacOS/monitor-node'), 0o755);
for (const executable of ['monitor-node', 'MonitorHost']) run('/usr/bin/codesign', ['--force', '--options', 'runtime', '--timestamp', '--sign', identity, path.join(output, 'Contents/MacOS', executable)]);
run('/usr/bin/codesign', ['--force', '--options', 'runtime', '--timestamp', '--sign', identity, output]);
run('/usr/bin/codesign', ['--verify', '--deep', '--strict', output]);
console.log('Signed bundle prepared: ' + output + '. Installation, Keychain acceptance and live migration remain separate.');
