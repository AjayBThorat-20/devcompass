// src/cli/commands/release.cmd.js

const fs = require('fs');
const path = require('path');

module.exports = function registerReleaseCommand(program) {
  program
    .command('release')
    .description('Generate, verify, or deterministically replay a Release Evidence Bundle')
    .argument('[action]', 'Action: bundle | verify | replay', 'bundle')
    .argument('[target]', 'Project path (for bundle) or bundle JSON file (for verify/replay)')
    .option('-p, --path <path>', 'Project path')
    .option('-o, --output <file>', 'Write evidence bundle to JSON file')
    .option('--fail-on <level>', 'Fail on severity')
    .option('--offline', 'Run offline checks only')
    .option('--hmac-secret <secret>', 'Optional HMAC signing/verification secret')
    .option('--json', 'Output JSON')
    .action(async (action, target, options) => {
      const release = require('../../features/release');
      try {
        if (action === 'verify' || action === 'replay') {
          const bundlePath = path.resolve(target || options.output || 'devcompass-evidence.json');
          if (!fs.existsSync(bundlePath)) {
            throw new Error(`Evidence bundle not found: ${bundlePath}`);
          }
          const bundle = JSON.parse(fs.readFileSync(bundlePath, 'utf8'));
          if (action === 'verify') {
            const res = release.verifyEvidenceBundle(bundle, { hmacSecret: options.hmacSecret || process.env.DEVCOMPASS_BUNDLE_HMAC || null });
            if (options.json) console.log(JSON.stringify(res, null, 2));
            else console.log(res.valid ? `✔ Evidence bundle verified (${res.bundleDigest})` : `❌ Invalid bundle:\n  - ${res.errors.join('\n  - ')}`);
            if (!res.valid) process.exitCode = 1;
            return;
          }
          const rep = release.replayEvidenceBundle(bundle, options.failOn ? { failOn: options.failOn } : null);
          if (options.json) console.log(JSON.stringify(rep, null, 2));
          else console.log(rep.valid ? `✔ Replayed deterministically: exitCode=${rep.replayedExitCode}` : `❌ Replay failed: ${rep.errors.join('; ')}`);
          if (!rep.valid) process.exitCode = 1;
          else if (rep.replayedExitCode !== 0) process.exitCode = rep.replayedExitCode;
          return;
        }

        const bundle = await release.createEvidenceBundle(target || options.path || process.cwd(), {
          offline: Boolean(options.offline),
          failOn: options.failOn || null,
          outputPath: options.output || null,
          hmacSecret: options.hmacSecret || process.env.DEVCOMPASS_BUNDLE_HMAC || null
        });
        if (options.json || !options.output) {
          console.log(JSON.stringify(bundle, null, 2));
        } else {
          console.log(`✔ Release evidence bundle written to ${options.output} (digest: ${bundle.bundleDigest})`);
        }
      } catch (error) {
        console.error(`❌ Release bundle error: ${error.message}`);
        process.exitCode = 3;
      }
    });
};
