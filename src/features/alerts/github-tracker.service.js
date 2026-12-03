// src/features/alerts/github-tracker.service.js

const httpClient = require('../../shared/utils/http-client');
const path = require('path');
const fs = require('fs');
const GitHubTokenManager = require('../config/github-token.manager');
const logger = require('../../shared/utils/logger').default;

let TRACKED_REPOS = {};
try {
  const trackedReposPath = path.join(__dirname, '../../../data/tracked-repos.json');
  const trackedReposData = JSON.parse(fs.readFileSync(trackedReposPath, 'utf8'));
  TRACKED_REPOS = trackedReposData.repositories || {};
} catch (error) {
  logger.debug('Could not load tracked-repos.json:', error.message);
  TRACKED_REPOS = {};
}

async function makeGitHubRequest(requestPath, params = {}) {
  let token = null;
  try {
    const tokenManager = new GitHubTokenManager();
    token = tokenManager.getToken();
  } catch (error) {
    logger.debug('Could not read GitHub token:', error.message);
  }

  const deadlineController = new AbortController();
  const hardDeadline = setTimeout(() => deadlineController.abort(new Error('GitHub API request timeout')), 10000);

  try {
    let currentUrl = `https://api.github.com${requestPath}`;
    let currentParams = params;

    for (let redirectCount = 0; redirectCount <= 3; redirectCount++) {
      const targetUrl = new URL(currentUrl);
      const headers = {
        'User-Agent': 'DevCompass-CLI',
        'Accept': 'application/vnd.github.v3+json'
      };
      // Only send the token to the real GitHub API host — a redirect must
      // never carry it off to whatever host the Location header names.
      if (token && targetUrl.hostname === 'api.github.com') {
        headers['Authorization'] = `Bearer ${token}`;
      }

      const response = await httpClient.get(currentUrl, {
        params: currentParams,
        headers,
        timeout: 0,
        signal: deadlineController.signal,
        redirect: 'manual',
        responseType: 'text',
        validateStatus: () => true
      });
      currentParams = undefined;

      if ([301, 302, 307, 308].includes(response.status) && redirectCount < 3) {
        const location = response.headers?.get?.('location') || response.headers?.location;
        if (location) {
          try {
            currentUrl = new URL(location, targetUrl).toString();
            continue;
          } catch {
            throw new Error('Failed to follow GitHub redirect');
          }
        }
      }

      if (response.status === 200) {
        try { return JSON.parse(response.data || ''); } catch { throw new Error('Failed to parse GitHub response'); }
      }
      if (response.status === 403 || response.status === 429) throw new Error('GitHub rate limit exceeded');
      if (response.status === 404) throw new Error('Repository not found');
      throw new Error(`GitHub API returned ${response.status}`);
    }

    throw new Error('GitHub API redirect limit exceeded');
  } catch (error) {
    if (error.name === 'CanceledError' || error.code === 'ERR_CANCELED') {
      throw new Error('GitHub API request timeout');
    }
    throw error;
  } finally {
    clearTimeout(hardDeadline);
  }
}

async function fetchGitHubIssues(packageName) {
  if (!packageName || typeof packageName !== 'string') return null;

  const repo = TRACKED_REPOS[packageName];
  if (!repo) return null;

  try {
    const data = await makeGitHubRequest(`/repos/${repo}/issues`, {
      state: 'open',
      per_page: 100,
      labels: 'bug'
    });

    if (!Array.isArray(data)) return { package: packageName, failed: true, error: 'Unexpected GitHub API response shape' };
    return analyzeIssues(data, packageName);
  } catch (error) {
    logger.debug(`GitHub API error for ${packageName}:`, error.message);
    return { package: packageName, failed: true, error: error.message };
  }
}

function analyzeIssues(issues, packageName) {
  const repoUrl = TRACKED_REPOS[packageName] ? `https://github.com/${TRACKED_REPOS[packageName]}` : '';

  if (!Array.isArray(issues)) {
    return { package: packageName, totalIssues: 0, last7Days: 0, last30Days: 0, criticalIssues: 0, riskScore: 0, trend: 'stable', repoUrl };
  }

  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;

  const last7Days = issues.filter(i => {
    if (!i?.created_at) return false;
    try { return (now - new Date(i.created_at).getTime()) < 7 * day; } catch { return false; }
  }).length;

  const last30Days = issues.filter(i => {
    if (!i?.created_at) return false;
    try { return (now - new Date(i.created_at).getTime()) < 30 * day; } catch { return false; }
  }).length;

  const criticalLabels = ['critical', 'security', 'regression', 'breaking'];
  const criticalIssues = issues.filter(issue => {
    if (!issue || !Array.isArray(issue.labels)) return false;
    return issue.labels.some(label => label?.name && criticalLabels.some(c => label.name.toLowerCase().includes(c)));
  });

  let riskScore = 0;
  if (last7Days > 15) riskScore += 3;
  else if (last7Days > 10) riskScore += 2;
  else if (last7Days > 5) riskScore += 1;

  if (criticalIssues.length > 5) riskScore += 2;
  else if (criticalIssues.length > 2) riskScore += 1;

  return {
    package: packageName,
    totalIssues: issues.length,
    last7Days,
    last30Days,
    criticalIssues: criticalIssues.length,
    riskScore,
    trend: determineTrend(last7Days, last30Days),
    repoUrl
  };
}

function determineTrend(last7Days, last30Days) {
  const validLast7 = typeof last7Days === 'number' && !isNaN(last7Days) ? last7Days : 0;
  const validLast30 = typeof last30Days === 'number' && !isNaN(last30Days) ? last30Days : 0;

  if (validLast30 === 0) return 'stable';

  const weeklyAverage = validLast30 / 4;
  if (validLast7 > weeklyAverage * 1.5) return 'increasing';
  if (validLast7 < weeklyAverage * 0.5) return 'decreasing';
  return 'stable';
}

async function processBatch(packages, concurrency = 5, onProgress) {
  if (!Array.isArray(packages)) return [];

  const validConcurrency = typeof concurrency === 'number' && concurrency > 0 ? Math.min(concurrency, 10) : 5;
  const results = [];
  const batches = [];

  for (let i = 0; i < packages.length; i += validConcurrency) {
    batches.push(packages.slice(i, i + validConcurrency));
  }

  for (let batchIndex = 0; batchIndex < batches.length; batchIndex++) {
    const batch = batches[batchIndex];

    const batchResults = await Promise.allSettled(
      batch.map(async (packageName) => {
        try {
          const result = await fetchGitHubIssues(packageName);
          if (typeof onProgress === 'function') {
            try {
              const processed = batchIndex * validConcurrency + batch.indexOf(packageName) + 1;
              onProgress(processed, packages.length, packageName);
            } catch { /* ignore progress callback errors */ }
          }
          return result;
        } catch (error) {
          return null;
        }
      })
    );

    results.push(...batchResults.filter(r => r.status === 'fulfilled' && r.value !== null).map(r => r.value));

    if (batchIndex < batches.length - 1) {
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
  }

  return results;
}

async function checkGitHubIssues(packages, options = {}) {
  if (!packages || typeof packages !== 'object') return [];

  const { concurrency = 5, onProgress } = options || {};
  const packageNames = Object.keys(packages);
  const trackedAndInstalled = packageNames.filter(pkg => typeof pkg === 'string' && TRACKED_REPOS[pkg] !== undefined);

  if (trackedAndInstalled.length === 0) return [];

  try {
    return await processBatch(trackedAndInstalled, concurrency, onProgress);
  } catch (error) {
    logger.debug('GitHub batch processing error:', error.message);
    return trackedAndInstalled.map(pkg => ({ package: pkg, failed: true, error: error.message }));
  }
}

function getTrackedPackageCount() {
  return Object.keys(TRACKED_REPOS).length;
}

module.exports = {
  checkGitHubIssues,
  fetchGitHubIssues,
  TRACKED_REPOS,
  getTrackedPackageCount
};