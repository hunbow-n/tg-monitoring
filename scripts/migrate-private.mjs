import path from 'node:path';
import {activateMigration, planMigration, stageMigration} from '../src/security/migration.mjs';
import {connectHost} from '../src/security/host-channel.mjs';

const args = process.argv.slice(2), index = args.indexOf('--source');
if (index < 0 || !args[index + 1] || !path.isAbsolute(args[index + 1])) throw new Error('Укажите --source absolute-private-directory. По умолчанию только dry-run.');
const plan = planMigration({source: args[index + 1]});
if (args.includes('--apply')) {
    if (process.env.MONITOR_STORAGE_MODE !== 'protected' || process.env.MONITOR_HOST_FD === undefined) throw new Error('Apply допускается только отдельной операцией подписанного host. Production migration ещё не принята.');
    const host = connectHost(Number(process.env.MONITOR_HOST_FD));
    try {
        const stage = stageMigration(plan, {keyProvider: host.keyProvider});
        activateMigration(stage, {keyProvider: host.keyProvider});
        console.log(JSON.stringify({activated: true, counts: plan.counts, plaintextRetained: true}));
    } finally {
        host.close();
    }
} else console.log(JSON.stringify({
    dryRun: true,
    counts: plan.counts,
    bytes: plan.bytes,
    warnings: plan.warnings
}, null, 2));
