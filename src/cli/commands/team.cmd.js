// src/cli/commands/team.cmd.js

module.exports = function registerTeamCommand(program) {
  program
    .command('team')
    .description('Self-hosted organization security posture tracking and HTTP dashboard/API')
    .argument('[action]', 'Action: publish | list | summary | serve | prune | backup', 'summary')
    .argument('[path]', 'Project directory (for publish) or output file (for backup)')
    .option('-p, --path <path>', 'Project path')
    .option('--org <id>', 'Organization identifier (defaults to "default" on publish; all orgs on list/summary)')
    .option('--repo <id>', 'Stable repository identifier', '')
    .option('--component <name>', 'Optional project component identifier', '')
    .option('--branch <name>', 'Branch label', 'main')
    .option('--offline', 'Run offline checks only when publishing')
    .option('--host <host>', 'Bind address for `serve` (default: 127.0.0.1)', '127.0.0.1')
    .option('--port <port>', 'Port for `serve` (default: 4318)', '4318')
    .option('--tokens-file <path>', 'JSON file defining RBAC/org-scoped bearer tokens for `serve`')
    .option('--days <n>', 'Retention window in days for `prune` (default: 90)', '90')
    .option('--json', 'Output JSON')
    .action(async (action, pathArg, options) => {
      const team = require('../../features/team');
      try {
        if (action === 'publish') {
          const target = pathArg || options.path || process.cwd();
          const saved = await team.publishProject(target, {
            orgId: options.org || 'default',
            repoId: options.repo || '',
            component: options.component || '',
            branch: options.branch,
            offline: Boolean(options.offline)
          });
          if (options.json) console.log(JSON.stringify(saved, null, 2));
          else console.log(`✔ Published scan snapshot ${saved.id} for ${saved.projectName} (org: ${saved.orgId})`);
          return;
        }
        if (action === 'list') {
          const projects = team.listProjectPosture(options.org ?? null);
          if (options.json) console.log(JSON.stringify(projects, null, 2));
          else projects.forEach(p => console.log(`- ${p.projectName} [${p.branch}]: health=${p.healthScore}, crit=${p.critical}, high=${p.high}`));
          return;
        }
        if (action === 'serve') {
          const fs = require('fs');
          const port = Number.parseInt(options.port, 10) || 4318;
          const tokens = options.tokensFile ? JSON.parse(fs.readFileSync(options.tokensFile, 'utf8')) : null;
          const srv = team.createTeamServer({
            host: options.host,
            port,
            bearerToken: process.env.DEVCOMPASS_TEAM_TOKEN || null,
            ...(Array.isArray(tokens) ? { tokens } : {})
          });
          const info = await srv.start();
          console.log(`DevCompass Team Server listening on ${info.url}`);
          return;
        }
        if (action === 'prune') {
          const maxAgeDays = Number.parseInt(options.days, 10);
          const pruned = team.pruneOldReports({
            orgId: options.org || null,
            maxAgeDays: Number.isFinite(maxAgeDays) && maxAgeDays >= 0 ? maxAgeDays : 90
          });
          if (options.json) console.log(JSON.stringify(pruned, null, 2));
          else console.log(`✔ Pruned ${pruned.deleted} old team report(s).`);
          return;
        }
        if (action === 'backup') {
          const dest = pathArg || options.path;
          if (!dest) throw new Error('Backup destination path required: `devcompass team backup <file>`');
          const bk = await team.backupDatabase(dest);
          if (options.json) console.log(JSON.stringify(bk, null, 2));
          else console.log(`✔ Team database backed up to ${bk.destination || dest}`);
          return;
        }
        const summary = team.getOrgSummary(options.org ?? null);
        if (options.json) console.log(JSON.stringify(summary, null, 2));
        else console.log(`Organization summary (${summary.orgId}): ${summary.projectCount} project(s), ${summary.criticalTotal} critical, ${summary.highTotal} high`);
      } catch (error) {
        console.error(`❌ Team command error: ${error.message}`);
        process.exitCode = 3;
      }
    });
};
