import {existsSync, mkdirSync, unlinkSync, writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';

if (process.platform !== 'darwin') throw new Error('Этот установщик предназначен для macOS.');
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const label = 'com.aiant.monitor';
const domain = `gui/${process.getuid()}`;
const directory = path.join(homedir(), 'Library', 'LaunchAgents');
const file = path.join(directory, label + '.plist');
const remove = process.argv.includes('--remove');

function launch(args, optional = false) {
    const result = spawnSync('/bin/launchctl', args, {encoding: 'utf8'});
    if (result.status !== 0 && !optional) throw new Error(`launchctl ${args[0]}: ${result.stderr || result.error || result.status}`);
}

if (existsSync(file)) launch(['bootout', domain, file], true);
if (remove) {
    if (existsSync(file)) unlinkSync(file);
    console.log('Автозапуск Monitor отключён.');
} else {
    mkdirSync(directory, {recursive: true});
    mkdirSync(path.join(root, 'private'), {recursive: true, mode: 0o700});
    const xml = s => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
    writeFileSync(file, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array><string>${xml(process.execPath)}</string><string>${xml(path.join(root, 'src', 'server.mjs'))}</string></array>
<key>WorkingDirectory</key><string>${xml(root)}</string>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
<key>ThrottleInterval</key><integer>30</integer>
<key>StandardOutPath</key><string>${xml(path.join(root, 'private', 'monitor.stdout.log'))}</string>
<key>StandardErrorPath</key><string>${xml(path.join(root, 'private', 'monitor.stderr.log'))}</string>
</dict></plist>`, {mode: 0o600});
    launch(['bootstrap', domain, file]);
    console.log(`Автозапуск Monitor включён после входа в macOS: ${file}`);
}
