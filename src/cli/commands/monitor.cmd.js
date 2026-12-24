// src/cli/commands/monitor.cmd.js

module.exports = function registerMonitorCommand(program) {
  program
    .command('monitor')
    .description('Continuous inventory monitoring & drift detection (watch, check, list, status, unwatch)')
    .argument('[action]', 'Action: watch | check | list | status | unwatch', 'list')
    .argument('[target]', 'Project directory or watch ID')
    .option('-p, --path <path>', 'Project path')
    .option('--name <name>', 'Friendly label for the watch')
    .option('--offline', 'Run offline-capable checks only')
    .option('--fail-on-drift', 'Exit 1 when new regressions or KEV promotions are detected')
    .option('--allow-incomplete', 'Permit incomplete monitor scans without returning exit 2')
    .option('--org-policy <file>', 'Organization policy JSON file')
    .option('--team-policy <file>', 'Team policy JSON file')
    .option('--idempotency-key <key>', 'Prevent duplicate drift events across retried check runs')
    .option('--webhook <url>', 'Optional HTTPS webhook URL to notify on regressions')
    .option('--json', 'Output JSON')
    .action(async (action, target, options) => {
      const monitor = require('../../features/monitor');
      const targetPath = target || options.path || process.cwd();
      try {
        if (action === 'watch') {
          const res = await monitor.watchProject(targetPath, { name: options.name, offline: Boolean(options.offline) });
          if (options.json) console.log(JSON.stringify(res, null, 2));
          else console.log(`✔ Registered watch ${res.id} for ${res.projectPath} (${res.snapshot.issues.length} baseline findings${res.incomplete ? ', incomplete' : ''})`);
          return;
        }
        if (action === 'check') {
          const res = await monitor.checkWatch(targetPath, {
            offline: Boolean(options.offline),
            failOnDrift: Boolean(options.failOnDrift),
            allowIncomplete: Boolean(options.allowIncomplete),
            orgPolicy: options.orgPolicy || null,
            teamPolicy: options.teamPolicy || null,
            idempotencyKey: options.idempotencyKey || null,
            webhookUrl: options.webhook || null
          });
          if (options.json) console.log(JSON.stringify(res, null, 2));
          else monitor.renderMonitorCheck(res);
          if (res.exitCode !== 0) process.exitCode = res.exitCode;
          return;
        }
        if (action === 'status') {
          const st = monitor.getWatchStatus(targetPath);
          if (!st) throw new Error(`Watch not found: ${targetPath}`);
          if (options.json) console.log(JSON.stringify(st, null, 2));
          else console.log(`Watch ${st.id} (${st.name}): seq=${st.scanSequence}, lastDelivery=${st.lastDeliveryStatus || 'none'}, lastAck=${st.lastAcknowledgedAt || 'none'}`);
          return;
        }
        if (action === 'unwatch') {
          const res = monitor.unwatchProject(target || options.path || process.cwd());
          if (options.json) console.log(JSON.stringify(res, null, 2));
          else console.log(res.removed ? '✔ Watch removed.' : '⚠️  Watch not found.');
          return;
        }
        const watches = monitor.listWatches();
        if (options.json) console.log(JSON.stringify(watches, null, 2));
        else if (watches.length === 0) console.log('No monitored projects registered. Run `devcompass monitor watch`.');
        else watches.forEach(w => console.log(`- ${w.id}: ${w.name} (${w.project_path}) [last check: ${w.last_checked_at}]`));
      } catch (error) {
        console.error(`❌ Monitor error: ${error.message}`);
        process.exitCode = 3;
      }
    });
};
