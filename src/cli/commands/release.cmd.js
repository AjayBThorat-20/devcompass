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
    .option('--fail-on-license <licenses>', 'Comma-separated blocked SPDX licenses')
    .option('--only-direct', 'Restrict policy matching to direct dependencies')
    .option('--baseline', 'Apply saved .devcompass-baseline.json scope')
    .option('--fail-on-incomplete', 'Fail with exit 2 on incomplete checks')
    .option('--allow-incomplete', 'Permit incomplete checks')
    .option('--org-policy <file>', 'Organization policy JSON file')
    .option('--team-policy <file>', 'Team policy JSON file')
    .option('--offline', 'Run offline checks only')
    .option('--hmac-secret <secret>', 'Optional HMAC signing/verification secret')
    .option('--key-id <id>', 'Expected/attached signer key identifier')
    .option('--require-signature', 'Require an authenticated valid signature during verify/replay')
    .option('--embed-advisory-snapshot', 'Embed full active advisory snapshot export for independent historical rescanning')
    .option('--json', 'Output JSON')
    .action(async (action, target, options) => {
      const release = require('../../features/release');
      const hmacSecret = options.hmacSecret || process.env.DEVCOMPASS_BUNDLE_HMAC || null;
      const failOnLicenses = options.failOnLicense
        ? String(options.failOnLicense).split(',').map(s => s.trim()).filter(Boolean)
        : null;
      try {
        if (action === 'verify' || action === 'replay') {
          const bundlePath = path.resolve(target || options.output || 'devcompass-evidence.json');
          if (!fs.existsSync(bundlePath)) {
            throw new Error(`Evidence bundle not found: ${bundlePath}`);
          }
          const bundle = JSON.parse(fs.readFileSync(bundlePath, 'utf8'));
          const verifyOpts = {
            hmacSecret,
            requireSignature: Boolean(options.requireSignature),
            expectedKeyId: options.keyId || null
          };
          if (action === 'verify') {
            const res = release.verifyEvidenceBundle(bundle, verifyOpts);
            if (options.json) console.log(JSON.stringify(res, null, 2));
            else console.log(res.valid
              ? `✔ Evidence bundle verified (integrity=${res.integrityValid}, authenticated=${res.authenticated}, digest=${res.bundleDigest})`
              : `❌ Invalid bundle (integrity=${res.integrityValid}, authenticated=${res.authenticated}):\n  - ${res.errors.join('\n  - ')}`);
            if (!res.valid) process.exitCode = 1;
            return;
          }
          const override = (options.failOn || failOnLicenses)
            ? { ...(options.failOn ? { failOn: options.failOn } : {}), ...(failOnLicenses ? { failOnLicenses } : {}) }
            : null;
          const rep = release.replayEvidenceBundle(bundle, override, verifyOpts);
          if (options.json) console.log(JSON.stringify(rep, null, 2));
          else console.log(rep.valid
            ? `✔ Replayed${rep.overrideApplied ? ' (override applied)' : ''}: originalExitCode=${rep.originalExitCode}, replayedExitCode=${rep.replayedExitCode}, match=${rep.match}, authenticated=${rep.authenticated}`
            : `❌ Replay failed: ${rep.errors.join('; ')}`);
          if (!rep.valid) process.exitCode = 1;
          else if (!rep.overrideApplied && !rep.match) process.exitCode = 1;
          else if (rep.replayedExitCode !== 0) process.exitCode = rep.replayedExitCode;
          return;
        }

        const bundle = await release.createEvidenceBundle(target || options.path || process.cwd(), {
          offline: Boolean(options.offline),
          failOn: options.failOn || null,
          failOnLicenses,
          onlyDirect: Boolean(options.onlyDirect),
          baseline: Boolean(options.baseline),
          failOnIncomplete: options.failOnIncomplete === true ? true : null,
          allowIncomplete: options.allowIncomplete === true ? true : null,
          orgPolicy: options.orgPolicy || null,
          teamPolicy: options.teamPolicy || null,
          outputPath: options.output || null,
          embedAdvisorySnapshot: Boolean(options.embedAdvisorySnapshot),
          hmacSecret,
          keyId: options.keyId || null
        });
        if (options.json || !options.output) {
          console.log(JSON.stringify(bundle, null, 2));
        } else {
          console.log(`✔ Release evidence bundle written to ${options.output} (digest: ${bundle.bundleDigest}, recordedExitCode: ${bundle.artifacts.analysis.exitCode})`);
        }
        // Preserve recorded gate exit code when bundling!
        if (bundle.artifacts?.analysis?.exitCode !== undefined && bundle.artifacts.analysis.exitCode !== 0) {
          process.exitCode = bundle.artifacts.analysis.exitCode;
        }
      } catch (error) {
        console.error(`❌ Release bundle error: ${error.message}`);
        process.exitCode = 3;
      }
    });
};
