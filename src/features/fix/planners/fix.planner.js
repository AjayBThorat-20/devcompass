// src/features/fix/planners/fix.planner.js

const semver = require('semver');
const SemverValidator = require('../../../shared/utils/semver-validator');
const { getSeverityWeight } = require('../../../core/utils/severity');
const { categorizeFixes } = require('../../../core/services/risk-classifier');

function uniqueStrings(values) {
  return [...new Set((values || []).filter(v => typeof v === 'string' && v.length > 0))];
}

function isUnusedDependencyIssue(issue) {
  return Boolean(
    issue
    && issue.type === 'unused'
    && (!issue.ruleId || issue.ruleId === 'unused' || issue.metadata?.kind === 'dependency')
    && !issue.metadata?.signalType
  );
}

class FixPlanner {
  constructor(issues, { directDependencies = null, directPackageIds = null, removeUnused = false, includeOverrides = false, allowFallbackRemovals = false } = {}) {
    this.issues = issues;
    // Set of names declared in package.json; null means "unknown" (treat all as direct).
    this.directDependencies = directDependencies;
    // Optional exact `name@version` set from the dependency graph so a
    // vulnerable nested copy is not mistaken for a different direct major.
    this.directPackageIds = directPackageIds;
    this.removeUnused = removeUnused;
    this.includeOverrides = includeOverrides;
    // Low-confidence regex-fallback unused findings default to manual review.
    this.allowFallbackRemovals = allowFallbackRemovals;
  }

  isDirect(issueOrName) {
    if (issueOrName && typeof issueOrName === 'object') {
      if (issueOrName.metadata && typeof issueOrName.metadata.direct === 'boolean') {
        return issueOrName.metadata.direct;
      }
      if (this.directPackageIds && issueOrName.version && issueOrName.version !== 'unknown') {
        return this.directPackageIds.has(`${issueOrName.name}@${issueOrName.version}`);
      }
      return !this.directDependencies || this.directDependencies.has(issueOrName.name);
    }
    return !this.directDependencies || this.directDependencies.has(issueOrName);
  }

  // Installing a transitive package at top level adds a new direct dependency
  // and leaves the vulnerable nested copy in place, so these become manual
  // review items (`npm audit fix`, or an `overrides` entry) instead of
  // updates.
  markTransitive(issues) {
    return issues.map(issue => {
      const updatable = issue.type === 'security' || issue.type === 'outdated';
      if (!updatable || issue.metadata?.kind === 'container' || issue.metadata?.kind === 'ecosystem' || this.isDirect(issue)) return issue;
      return { ...issue, safeFix: false, metadata: { ...(issue.metadata || {}), transitive: true } };
    });
  }

  generatePlan() {
    const issues = this.markTransitive(this.dedupeUnusedVsUpdate(this.issues));
    const { safe, moderate, risky } = categorizeFixes(issues);
    return {
      safe: this.createFixActions(safe, 'safe'),
      moderate: this.createFixActions(moderate, 'moderate'),
      risky: this.createFixActions(risky, 'risky'),
      summary: {
        totalIssues: this.issues.length,
        safeCount: safe.length,
        moderateCount: moderate.length,
        riskyCount: risky.length
      }
    };
  }

  // A package that's unused doesn't need a version update too — removing it
  // supersedes updating it, and without this the plan queues both a
  // 'remove' and an 'update' action for the same package (visible as
  // "removed" immediately followed by "updated" in the fix output, which
  // just re-installs the package that was supposedly unused).
  //
  // Only when removals will actually run (--remove-unused): otherwise the
  // update is all that happens to a vulnerable package, and dropping it would
  // leave the vulnerability with no action at all. Only findings that would
  // become an update or a replacement are superseded — a typosquat match on
  // an unused package still needs a human to look at it.
  dedupeUnusedVsUpdate(issues) {
    if (!this.removeUnused) return issues;
    const unusedNames = new Set(
      issues
        .filter(issue => isUnusedDependencyIssue(issue) && !(issue.metadata?.fallbackHeuristic && !this.allowFallbackRemovals))
        .map(issue => issue.name)
    );
    if (unusedNames.size === 0) return issues;
    return issues.filter(issue => {
      if (!unusedNames.has(issue.name) || !this.isDirect(issue)) return true;
      const wouldUpdate = (issue.type === 'security' || issue.type === 'outdated') && this.extractTargetVersion(issue.fix);
      const wouldReplace = (issue.type === 'quality' || issue.type === 'license') && issue.metadata?.alternative;
      return !(wouldUpdate || wouldReplace);
    });
  }

  createFixActions(issues, riskLevel) {
    return issues.map(issue => ({
      id: issue.id,
      package: issue.name,
      currentVersion: issue.version,
      targetVersion: this.extractTargetVersion(issue.fix),
      action: this.determineAction(issue, this.extractTargetVersion(issue.fix)),
      type: issue.type,
      severity: issue.severity,
      advisoryIds: uniqueStrings([
        ...(Array.isArray(issue.advisoryIds) ? issue.advisoryIds : []),
        ...(Array.isArray(issue.metadata?.advisoryIds) ? issue.metadata.advisoryIds : [])
      ]),
      sourceIssueIds: uniqueStrings([issue.id]),
      message: issue.message,
      fix: issue.fix,
      riskLevel,
      riskInfo: issue.riskInfo,
      metadata: issue.metadata
    }));
  }

  determineAction(issue, targetVersion) {
    if (issue.type === 'unused') {
      if (!isUnusedDependencyIssue(issue)) return 'review';
      if (issue.metadata?.fallbackHeuristic && !this.allowFallbackRemovals) return 'review';
      return 'remove';
    }
    if (issue.metadata?.kind === 'container' || issue.metadata?.kind === 'ecosystem') {
      return 'review';
    }
    if (issue.type === 'security' || issue.type === 'outdated') {
      // No concrete version to move to (npm audit's "Run npm audit fix", or
      // an advisory with no fixed release yet) — installing @latest instead
      // could cross a major version, even in safe mode.
      if (issue.metadata?.transitive) {
        if (this.includeOverrides && issue.type === 'security' && targetVersion) return 'override';
        return 'review';
      }
      if (!targetVersion) return 'review';
      return 'update';
    }
    if (issue.type === 'quality' || issue.type === 'license') {
      return issue.metadata?.alternative ? 'replace' : 'review';
    }
    return 'review';
  }

  extractTargetVersion(fixText) {
    if (!fixText) return null;
    const match = fixText.match(/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/);
    return match ? match[1] : null;
  }

  getExecutableActions(plan, mode = 'safe') {
    return selectActions(plan, mode);
  }
}

function createFixPlan(issues, options = {}) {
  return new FixPlanner(issues, options).generatePlan();
}

// The one place that decides what a given mode actually applies. The fix
// preview and the executor both call this, so what a user is shown and what
// then runs can't drift apart.
//
// Removing a package is always an explicit choice: unused detection is a
// heuristic, so removals need `--remove-unused`, whatever the mode — `--all`
// on its own never uninstalls anything.
function selectActions(plan, mode = 'safe', { removeUnused = false, includeOverrides = false } = {}) {
  let actions;
  if (mode === 'safe') actions = [...plan.safe];
  else if (mode === 'moderate') actions = [...plan.safe, ...plan.moderate];
  else if (mode === 'all') actions = [...plan.safe, ...plan.moderate, ...plan.risky];
  else return [];

  if (!removeUnused) actions = actions.filter(action => action.action !== 'remove');
  else {
    // With the flag, removals are in regardless of mode — otherwise
    // `fix --remove-unused` on its own would silently do nothing, since
    // unused findings are always classified risky.
    const removals = [...plan.safe, ...plan.moderate, ...plan.risky].filter(a => a.action === 'remove');
    const seenRemovals = new Set(actions.map(a => a.id));
    actions = [...actions, ...removals.filter(a => !seenRemovals.has(a.id))];
  }

  if (!includeOverrides) {
    actions = actions.filter(action => action.action !== 'override');
  } else {
    const overrides = [...plan.safe, ...plan.moderate, ...plan.risky].filter(a => a.action === 'override');
    const seenOverrides = new Set(actions.map(a => a.id));
    actions = [...actions, ...overrides.filter(a => !seenOverrides.has(a.id))];
  }

  return collapseUpdates(actions);
}

// A package can have multiple security/outdated findings selected
// (minimist 1.2.5 -> 1.2.6 and -> 1.2.8): keep the highest target once,
// while merging advisoryIds/sourceIssueIds and keeping security tracking
// intact for post-fix verification.
function collapseUpdates(actions) {
  const groups = new Map();
  const parseTarget = version => (
    SemverValidator.parsePreservingPrerelease(version)
    || semver.valid(version)
    || semver.coerce(version)
  );

  for (const action of actions) {
    if (action.action !== 'update' && action.action !== 'override') continue;
    const key = `${action.action}:${action.package}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        winner: action,
        advisoryIds: [],
        sourceIssueIds: [],
        highestSeverity: action.severity || null,
        hasSecurity: action.type === 'security'
      };
      groups.set(key, group);
    } else {
      const nextVer = parseTarget(action.targetVersion);
      const currVer = parseTarget(group.winner.targetVersion);
      if (nextVer && (!currVer || semver.gt(nextVer, currVer))) {
        group.winner = action;
      }
      if (action.type === 'security') group.hasSecurity = true;
      if (action.severity && (!group.highestSeverity || getSeverityWeight(action.severity) > getSeverityWeight(group.highestSeverity))) {
        group.highestSeverity = action.severity;
      }
    }
    group.advisoryIds.push(...(Array.isArray(action.advisoryIds) ? action.advisoryIds : []));
    group.sourceIssueIds.push(...(Array.isArray(action.sourceIssueIds) ? action.sourceIssueIds : [action.id]));
  }

  return actions
    .filter(action => (action.action !== 'update' && action.action !== 'override') || groups.get(`${action.action}:${action.package}`).winner === action)
    .map(action => {
      if (action.action !== 'update' && action.action !== 'override') return action;
      const group = groups.get(`${action.action}:${action.package}`);
      return {
        ...action,
        type: group.hasSecurity ? 'security' : action.type,
        severity: group.highestSeverity || action.severity,
        advisoryIds: uniqueStrings(group.advisoryIds),
        sourceIssueIds: uniqueStrings(group.sourceIssueIds)
      };
    });
}

module.exports = { FixPlanner, createFixPlan, selectActions, collapseUpdates };
