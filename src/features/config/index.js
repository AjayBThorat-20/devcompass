// src/features/config/index.js

const chalk = require('chalk');
const path = require('path');
const GitHubTokenManager = require('./github-token.manager');
const { maskToken } = require('../../shared/utils/encryption');
const { loadProjectConfig } = require('../../core/config/project-config');
const { resolveScanPolicyOptions } = require('../../core/config/scan-options');

function explainConfig(projectPath = process.cwd(), { json = false } = {}) {
  const resolved = path.resolve(projectPath || process.cwd());
  const projectConfig = loadProjectConfig(resolved);
  const effectivePolicy = resolveScanPolicyOptions({}, projectConfig, { contextSource: 'cli' });
  const explanation = {
    projectPath: resolved,
    configFile: projectConfig.path,
    configFound: Boolean(projectConfig.path),
    effectivePolicy,
    ignoreCount: projectConfig.ignore?.length || 0,
    cache: projectConfig.cache,
    checks: projectConfig.checks
  };
  if (json) {
    console.log(JSON.stringify(explanation, null, 2));
    return explanation;
  }
  console.log(chalk.bold.cyan('\n⚙️  Effective DevCompass Policy Configuration\n'));
  console.log(`  Project:      ${resolved}`);
  console.log(`  Config File:  ${projectConfig.path || 'none (zero-config defaults)'}`);
  console.log(`  failOn:       ${effectivePolicy.effectiveFailOn || 'none'} (${effectivePolicy.origins.failOn})`);
  console.log(`  licenses:     ${effectivePolicy.effectiveFailOnLicenses.join(', ') || 'none'} (${effectivePolicy.origins.licenses})`);
  console.log(`  reachableOnly:${effectivePolicy.effectiveReachableOnly} (${effectivePolicy.origins.reachableOnly})`);
  console.log(`  incomplete:   allow=${effectivePolicy.effectiveAllowIncomplete}, fail=${String(effectivePolicy.effectiveFailOnIncomplete)} (${effectivePolicy.origins.incomplete})`);
  console.log(`  cache:        incremental=${projectConfig.cache?.incremental}, ttlSeconds=${projectConfig.cache?.ttlSeconds}`);
  console.log(`  ignores:      ${explanation.ignoreCount} rule(s)\n`);
  return explanation;
}

async function config(options) {
  if (options.explain) {
    explainConfig(options.path || process.cwd(), { json: Boolean(options.json) });
    return;
  }
  const tokenManager = new GitHubTokenManager();

  if (options.show) {
    const token = tokenManager.getToken();
    if (token) {
      const masked = maskToken(token);
      console.log(chalk.green('✓'), 'GitHub token configured:', chalk.dim(masked));
      console.log(chalk.dim('  Stored locally (obfuscated) in: ~/.devcompass/config.db'));
    } else {
      console.log(chalk.yellow('⚠'), 'No GitHub token configured');
      GitHubTokenManager.showTokenInstructions();
    }
    return;
  }

  if (options.removeGithubToken) {
    if (tokenManager.removeToken()) console.log(chalk.green('✓'), 'GitHub token removed successfully');
    else {
      console.log(chalk.red('✗'), 'Failed to remove GitHub token');
      process.exitCode = 3;
    }
    return;
  }

  if (options.githubToken) {
    const token = options.githubToken;
    if (!token.startsWith('ghp_') && !token.startsWith('github_pat_')) {
      console.log(chalk.red('✗'), 'Invalid GitHub token format. Must start with "ghp_" or "github_pat_"');
      GitHubTokenManager.showTokenInstructions();
      process.exitCode = 3;
      return;
    }
    if (tokenManager.saveToken(token)) {
      console.log(chalk.green('✓'), 'GitHub token saved successfully!');
      console.log('📁 Stored in:', chalk.dim('~/.devcompass/config.db'), chalk.dim('(obfuscated, not protected from anyone who can read that folder)'));
      console.log(chalk.dim('   In CI, prefer the GITHUB_TOKEN environment variable — it\'s used first and never written to disk.'));
      console.log('🎉 You can now use DevCompass without rate limits!');
    } else {
      console.log(chalk.red('✗'), 'Failed to save GitHub token');
      process.exitCode = 3;
    }
    return;
  }

  console.log('');
  console.log(chalk.bold('DevCompass Configuration'));
  console.log('');
  console.log('Usage:');
  console.log('  devcompass config --github-token <token>  Set GitHub token');
  console.log('  devcompass config --show                  Show current token');
  console.log('  devcompass config --remove-github-token   Remove GitHub token');
  console.log('');
  GitHubTokenManager.showTokenInstructions();
}

module.exports = config;
module.exports.explainConfig = explainConfig;