// src/cli/commands/team.cmd.js

module.exports = function registerTeamCommand(program) {
  program
    .command('team')
    .description('Self-hosted organization security posture tracking and HTTP dashboard/API')
    .argument('[action]', 'Action: publish | list | summary | serve', 'summary')
    .argument('[path]', 'Project directory (for publish)')
    .option('-p, --path <path>', 'Project path')
    .option('--org <id>', 'Organization identifier (defaults to "default" on publish; all orgs on list/summary)')
    .option('--repo <id>', 'Stable repository identifier', '')
    .option('--component <name>', 'Optional project component identifier', '')
    .option('--branch <name>', 'Branch label', 'main')
    .option('--offline', 'Run offline checks only when publishing')
    .option('--host <host>', 'Bind address for `serve` (default: 127.0.0.1)', '127.0.0.1')
    .option('--port <port>', 'Port for `serve` (default: 4318)', '4318')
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
          const port = Number.parseInt(options.port, 10) || 4318;
          const srv = team.createTeamServer({
            host: options.host,
            port,
            bearerToken: process.env.DEVCOMPASS_TEAM_TOKEN || null
          });
          const info = await srv.start();
          console.log(`DevCompass Team Server listening on ${info.url}`);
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
