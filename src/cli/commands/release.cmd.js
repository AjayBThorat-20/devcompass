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
    .option('--fail-on-unknown-license', 'Fail policy gate on unknown package licenses')
    .option('--fail-on-invalid-license', 'Fail policy gate on invalid SPDX license expressions')
    .option('--reachable-only', 'Exclude statically verified unreachable CVEs from policy failure')
    .option('--only-direct', 'Restrict policy matching to direct dependencies')
    .option('--baseline', 'Apply saved .devcompass-baseline.json scope')
    .option('--fail-on-incomplete', 'Fail with exit 2 on incomplete checks')
    .option('--allow-incomplete', 'Permit incomplete checks')
    .option('--no-container', 'Skip detected Dockerfile/Compose container checks')
    .option('--no-polyglot', 'Skip detected Python/Go/Rust/Java ecosystem checks')
    .option('--no-unused-code', 'Skip AST/Knip dead code checks')
    .option('--no-reachability', 'Skip AST reachability tracing')
    .option('--org-policy <file>', 'Organization policy JSON file')
    .option('--team-policy <file>', 'Team policy JSON file')
    .option('--offline', 'Run offline checks only')
    .option('--hmac-secret <secret>', 'Optional HMAC signing/verification secret')
    .option('--ed25519-private-key <path>', 'Optional PEM file containing an Ed25519 private key for bundle signing')
    .option('--ed25519-public-key <path>', 'Optional PEM file containing an Ed25519 public key for bundle verification')
    .option('--expected-advisory-generation <id>', 'Assert replayed bundle matches a specific advisory generation ID')
    .option('--key-id <id>', 'Expected/attached signer key identifier')
    .option('--require-signature', 'Require an authenticated valid signature during verify/replay')
    .option('--embed-advisory-snapshot', 'Embed full active advisory snapshot export for independent historical rescanning')
    .option('--json', 'Output JSON')
    .action(async (action, target, options) => {
      const release = require('../../features/release');
      const hmacSecret = options.hmacSecret || process.env.DEVCOMPASS_BUNDLE_HMAC || null;
      const ed25519PrivateKey = options.ed25519PrivateKey ? fs.readFileSync(path.resolve(options.ed25519PrivateKey), 'utf8') : null;
      const ed25519PublicKey = options.ed25519PublicKey ? fs.readFileSync(path.resolve(options.ed25519PublicKey), 'utf8') : null;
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
            ed25519PublicKey,
            expectedAdvisoryGeneration: options.expectedAdvisoryGeneration || null,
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
          const override = (options.failOn || failOnLicenses || options.failOnUnknownLicense || options.failOnInvalidLicense || options.reachableOnly)
            ? {
              ...(options.failOn ? { failOn: options.failOn } : {}),
              ...(failOnLicenses ? { failOnLicenses } : {}),
              ...(options.failOnUnknownLicense ? { failOnUnknownLicense: true } : {}),
              ...(options.failOnInvalidLicense ? { failOnInvalidLicense: true } : {}),
              ...(options.reachableOnly ? { reachableOnly: true } : {})
            }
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
          failOnUnknownLicense: Boolean(options.failOnUnknownLicense),
          failOnInvalidLicense: Boolean(options.failOnInvalidLicense),
          reachableOnly: options.reachableOnly ? true : null,
          onlyDirect: Boolean(options.onlyDirect),
          baseline: Boolean(options.baseline),
          failOnIncomplete: options.failOnIncomplete === true ? true : null,
          allowIncomplete: options.allowIncomplete === true ? true : null,
          includeContainer: options.container === false ? false : undefined,
          includePolyglot: options.polyglot === false ? false : undefined,
          includeUnusedCode: options.unusedCode === false ? false : undefined,
          includeReachability: options.reachability === false ? false : undefined,
          orgPolicy: options.orgPolicy || null,
          teamPolicy: options.teamPolicy || null,
          outputPath: options.output || null,
          embedAdvisorySnapshot: Boolean(options.embedAdvisorySnapshot),
          hmacSecret,
          ed25519PrivateKey,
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
