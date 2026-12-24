export type Severity = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';
export type Confidence = 'high' | 'medium' | 'low';
export type IssueType = 'security' | 'license' | 'quality' | 'outdated' | 'unused';
export type FailOnLevel = 'critical' | 'high' | 'medium' | 'low' | 'kev';
export type OutputFormat = 'console' | 'json' | 'sarif' | 'markdown' | 'cyclonedx' | 'sbom' | 'spdx';

export interface Issue {
  id: string;
  ruleId: string;
  name: string;
  version?: string;
  type: IssueType;
  severity: Severity;
  confidence: Confidence;
  advisoryIds?: string[];
  score?: number;
  message?: string;
  risk?: string | null;
  fix?: string | null;
  safeFix?: boolean;
  source?: string | null;
  metadata?: Record<string, unknown>;
}

export interface AnalyzeOptions {
  mode?: 'default' | 'deep' | 'silent';
  projectPath?: string;
  json?: boolean;
  format?: OutputFormat | null;
  saveHistory?: boolean;
  noCache?: boolean;
  incremental?: boolean | null;
  cacheTtlSeconds?: number | null;
  ci?: boolean;
  silent?: boolean;
  ciThreshold?: number;
  includeEcosystem?: boolean;
  includeUnusedCode?: boolean;
  includeContainer?: boolean;
  containerImage?: string | null;
  containerTarball?: string | null;
  dockerfile?: string | null;
  includePolyglot?: boolean;
  polyglotLangs?: string | string[] | null;
  includeReachability?: boolean;
  zeroConfig?: boolean;
  comprehensive?: boolean;
  allowRootScan?: boolean;
  offline?: boolean;
  failOn?: FailOnLevel | null;
  failOnLicenses?: string[] | null;
  failOnUnknownLicense?: boolean | null;
  failOnInvalidLicense?: boolean | null;
  reachableOnly?: boolean | null;
  onlyDirect?: boolean;
  failOnIncomplete?: boolean;
  allowIncomplete?: boolean;
  baseline?: boolean;
  summaryFile?: string | null;
  orgPolicy?: Record<string, unknown> | string | null;
  teamPolicy?: Record<string, unknown> | string | null;
  jobPolicy?: Record<string, unknown> | null;
}

export type CollectorStatusValue = 'complete' | 'partial' | 'failed' | 'skipped';

export interface CollectorStatus {
  status: CollectorStatusValue;
  durationMs: number;
  errors: string[];
}

export interface AnalyzeMetadata {
  projectName?: string;
  projectVersion?: string;
  projectPath?: string;
  projectInfo?: string;
  totalDependencies?: number;
  healthScore?: number;
  incomplete?: boolean;
  scanIncomplete?: Record<string, boolean>;
  collectorStatus?: Record<string, CollectorStatus>;
  cveScanIncomplete?: boolean;
  predictiveScanIncomplete?: boolean;
  securityScanIncomplete?: boolean;
  ecosystemScanIncomplete?: boolean;
  outdatedScanIncomplete?: boolean;
  installScripts?: unknown[];
  workspaces?: string[];
  ignoredCount?: number;
  expiringIgnoresCount?: number;
  container?: {
    dockerfiles: number;
    composeFiles: number;
    imagesInspected: number;
    osPackages: number;
    bundledNpmPackages: number;
    vulnerablePackages: number;
    totalFindings: number;
    knownExploited: number;
  };
  polyglot?: {
    ecosystemsDetected: number;
    totalPackages: number;
    totalFindings: number;
    knownExploited: number;
  };
  skippedChecks?: string[];
  disabledRequiredChecks?: string[];
  coverage?: Record<string, unknown>;
  discovery?: Record<string, unknown>;
  scanPlan?: Record<string, unknown>;
  advisoryIndex?: Record<string, unknown>;
  baseline?: { savedAt: string | null; knownCount: number; newCount: number; newIds: string[] } | null;
  policy?: {
    failOn: FailOnLevel | null;
    failOnLicenses: string[];
    failOnUnknownLicense?: boolean;
    failOnInvalidLicense?: boolean;
    reachableOnly?: boolean;
    onlyDirect: boolean;
    matched: Array<{ id: string | null; package: string; version?: string; reason: string }>;
    exitCode: number;
  };
  reachability?: {
    enabled: boolean;
    filesScanned?: number;
    entryFiles?: number;
    sourceEdges?: number;
    dynamicImportFiles?: number;
    vulnerabilitiesAnalyzed?: number;
    reachableCount?: number;
    functionReachableCount?: number;
    unreachableCount?: number;
    unknownCount?: number;
    error?: string;
    cached?: boolean;
  };
  astCache?: {
    hits: number;
    misses: number;
    totalFiles: number;
  };
  incremental?: {
    enabled: boolean;
    cacheHit: boolean | 'partial';
    graphReused: boolean;
    reachabilityReused: boolean;
    depsChanged: boolean;
    sourceChanged: boolean;
    ttlSeconds: number;
    cveDiffMode?: string;
    diff?: { added: number; updated: number; removed: number; unchanged: number } | null;
    reusedCollectors: string[];
    rerunCollectors: string[];
    astCache: { hits: number; misses: number; totalFiles: number };
  };
  [key: string]: unknown;
}

export interface AnalyzeResult {
  issues: Issue[];
  metadata: AnalyzeMetadata;
  healthScore: number;
  exitCode: number;
}

export interface IgnoreRule {
  id?: string;
  package?: string;
  rule?: string;
  reason: string;
  expires?: string;
  approvedBy?: string;
  scope?: string;
  createdAt?: string;
}

export interface ProjectConfig {
  path: string | null;
  schema: string | null;
  failOn: {
    severity: FailOnLevel | null;
    licenses: string[];
  };
  policy?: {
    failOnUnknownLicense: boolean;
    failOnInvalidLicense: boolean;
    failOnIncomplete?: boolean;
    allowIncomplete?: boolean;
    reachableOnly?: boolean;
  };
  cache?: {
    incremental: boolean;
    ttlSeconds: number;
  };
  ignore: IgnoreRule[];
  checks: Record<string, { enabled: boolean }>;
}

export interface PackageNode {
  id: string;
  name: string;
  version: string;
  paths: string[];
  direct: boolean;
  dev: boolean;
  optional: boolean;
  hasInstallScript: boolean;
  license: string | null;
}

export interface DependencyGraph {
  packageManager: 'npm' | 'pnpm' | 'yarn' | 'bun' | null;
  nodes: Map<string, PackageNode>;
  edges: Array<[string, string]>;
  roots: string[];
  incomplete?: boolean;
  incompleteReason?: string;
}

export type FixActionType = 'update' | 'override' | 'remove' | 'replace' | 'review';
export type FixRiskLevel = 'safe' | 'moderate' | 'risky';

export interface FixAction {
  id: string;
  package: string;
  currentVersion?: string;
  targetVersion?: string | null;
  action: FixActionType;
  type: IssueType;
  severity: Severity;
  advisoryIds?: string[];
  sourceIssueIds?: string[];
  message?: string;
  fix?: string | null;
  riskLevel: FixRiskLevel;
  riskInfo?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
}

export interface FixPlan {
  safe: FixAction[];
  moderate: FixAction[];
  risky: FixAction[];
  summary: { totalIssues: number; safeCount: number; moderateCount: number; riskyCount: number };
}

export interface PolicyMatch {
  type: IssueType;
  name: string;
  version?: string;
  severity?: Severity;
  matchedBy: 'severity' | 'license';
  metadata?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface PolicyEvaluation {
  matched: PolicyMatch[];
  exitCode: number;
}

export interface BaselineFinding {
  id: string;
  severity: Severity;
  keys: string[];
}

export interface BaselineFile {
  version: number;
  savedAt: string;
  findings: BaselineFinding[];
}

export type RemediationStatus =
  | 'verified'
  | 'partial_verified'
  | 'partial_execution'
  | 'security_verification_incomplete'
  | 'verification_failed'
  | 'verification_skipped'
  | 'execution_failed'
  | 'rolled_back'
  | 'rollback_incomplete';

export type PreinstallVerdict = 'allow' | 'warn' | 'block';

export interface PreinstallFinding {
  ruleId: string;
  severity: Severity;
  blocking: boolean;
  message: string;
  fix?: string;
  advisoryId?: string;
  knownExploited?: boolean;
  epssScore?: number | null;
  cvssScore?: number | null;
  fixedVersions?: string[];
  hook?: string;
  command?: string;
  indicators?: string[];
  license?: string;
  licenseStatus?: string;
  similarTo?: string;
}

export interface PreinstallOptions {
  projectPath?: string;
  offline?: boolean;
  useCache?: boolean;
  strict?: boolean;
  failOn?: FailOnLevel | null;
  failOnLicenses?: string[] | null;
  failOnUnknownLicense?: boolean | null;
  failOnInvalidLicense?: boolean | null;
  failOnIncomplete?: boolean;
  allowRemote?: boolean;
  inspectSource?: boolean;
  maxTarballBytes?: number;
  verifyTrustChain?: boolean;
  trustedRoot?: unknown;
  fullTreeResolution?: boolean;
  orgPolicy?: Record<string, unknown> | string | null;
  teamPolicy?: Record<string, unknown> | string | null;
  packageManager?: 'npm' | 'pnpm' | 'yarn' | 'bun';
  passthroughFlags?: string[];
}

export interface PreinstallPackageResult {
  spec: string;
  package: string;
  version: string | null;
  verdict: PreinstallVerdict;
  exitCode: number;
  incomplete: boolean;
  incompleteReason?: string;
  license: string | null;
  integrity?: string | null;
  provenance: boolean;
  provenanceDeclared?: boolean;
  provenanceVerified?: boolean | null;
  signatureValid?: boolean;
  chainTrusted?: boolean;
  identityMatched?: boolean;
  digestMatched?: boolean;
  provenanceComplete?: boolean;
  provenanceDetails?: Record<string, unknown>;
  tarballScanned?: boolean;
  scanTruncated?: boolean;
  deprecated?: string | null;
  installScripts: Array<{ hook: string; command: string; suspicious: boolean; indicators: string[] }>;
  vulnerabilities: Array<Record<string, unknown>>;
  findings: PreinstallFinding[];
}

export interface PreinstallBatchResult {
  verdict: PreinstallVerdict;
  exitCode: number;
  incomplete: boolean;
  incompleteReason?: string;
  treeResolved?: boolean;
  treeNodesCount?: number;
  summary: {
    total: number;
    blocked: number;
    warned: number;
    allowed: number;
    transitiveScanned?: number;
    transitiveBlocked?: number;
  };
  results: PreinstallPackageResult[];
  transitiveResults?: Array<PreinstallPackageResult & { transitive?: boolean }>;
}

export type UnusedCategory =
  | 'files'
  | 'exports'
  | 'functions'
  | 'types'
  | 'dependencies'
  | 'unlisted'
  | 'unresolved'
  | 'enumMembers'
  | 'duplicates';

export interface UnusedCodeOptions {
  types?: 'all' | UnusedCategory | UnusedCategory[];
  production?: boolean;
  includeEntryExports?: boolean;
  ignoreTests?: boolean;
  noGitignore?: boolean;
  workspace?: string | string[] | null;
  useKnip?: boolean;
  includeAst?: boolean;
  useCache?: boolean;
  failOnUnused?: boolean;
  maxUnused?: number | null;
  strict?: boolean;
  failOnIncomplete?: boolean;
}

export interface UnusedLocationItem {
  name?: string;
  specifier?: string;
  kind?: string;
  parent?: string | null;
  dev?: boolean;
  file: string;
  line?: number | null;
  col?: number | null;
}

export interface UnusedCodeResult {
  projectPath: string;
  projectName: string;
  projectVersion: string;
  engine: 'knip+oxc' | 'knip' | 'oxc-fallback';
  incomplete: boolean;
  incompleteReason: string | null;
  durationMs: number;
  selectedTypes: UnusedCategory[];
  astCache?: { hits: number; misses: number; totalFiles: number };
  summary: {
    total: number;
    files: number;
    exports: number;
    functions: number;
    types: number;
    dependencies: number;
    unlisted: number;
    unresolved: number;
    enumMembers: number;
    duplicates: number;
  };
  files: Array<{ file: string }>;
  exports: UnusedLocationItem[];
  functions: UnusedLocationItem[];
  types: UnusedLocationItem[];
  dependencies: UnusedLocationItem[];
  unlisted: UnusedLocationItem[];
  unresolved: UnusedLocationItem[];
  enumMembers: UnusedLocationItem[];
  duplicates: UnusedLocationItem[];
  issues: Issue[];
  exitCode: number;
}

export type ReachabilityStatusValue =
  | 'function-reachable'
  | 'package-reachable'
  | 'function-not-reached'
  | 'not-imported'
  | 'unknown';

export interface ReachabilityEvidence {
  file: string;
  line: number;
  col: number;
  symbol?: string | null;
  subpath?: string | null;
  chain: string;
}

export interface PackageReachability {
  status: ReachabilityStatusValue;
  reachable: boolean | null;
  confidence: Confidence;
  scope: string;
  reason: string;
  vulnerableSymbols: string[];
  calledSymbols: string[];
  accessedSymbols?: string[];
  importedIn: Array<{ file: string; line: number; col: number; subpath: string | null; isTest: boolean; reachableFromEntry: boolean }>;
  callPaths: string[][];
  evidence: ReachabilityEvidence[];
  nodeModulesHops: number;
}

export interface ReachabilityFinding extends PackageReachability {
  package: string;
  version: string;
  severity?: Severity;
  summary?: string;
  advisoryIds: string[];
}

export interface ReachabilityOptions {
  targetPackage?: string | null;
  symbols?: string | string[] | null;
  offline?: boolean;
  production?: boolean;
  inspectNodeModules?: boolean;
  failOnReachable?: boolean;
  failOnIncomplete?: boolean;
  useCache?: boolean;
}

export interface SourceImportGraphStats {
  filesScanned: number;
  entryFiles: number;
  sourceEdges: number;
  dynamicImportFiles: number;
  astCache?: { hits: number; misses: number; totalFiles: number };
}

export interface SourceImportGraph {
  projectPath: string;
  entries: string[];
  dynamicImportFiles: string[];
  astCache?: { hits: number; misses: number; totalFiles: number };
  stats: SourceImportGraphStats;
}

export interface ReachabilityResult {
  projectPath: string;
  projectName: string;
  projectVersion: string;
  mode: 'target-package' | 'offline-dependencies' | 'cve-reachability';
  incomplete: boolean;
  incompleteReason: string | null;
  durationMs: number;
  stats: SourceImportGraphStats;
  summary: {
    total: number;
    functionReachable: number;
    packageReachable: number;
    reachable: number;
    functionNotReached: number;
    notImported: number;
    unknown: number;
  };
  findings: ReachabilityFinding[];
  exitCode: number;
}

export interface McpServer {
  start(): Promise<void>;
  close(): void;
}

export function analyze(options?: AnalyzeOptions): Promise<AnalyzeResult>;
export function analyzeUnusedCode(projectPath?: string, options?: UnusedCodeOptions): Promise<UnusedCodeResult>;
export function analyzeReachability(projectPath?: string, options?: ReachabilityOptions): Promise<ReachabilityResult>;
export function analyzeContainer(
  targetPath?: string,
  options?: {
    dockerfile?: string | null;
    tarball?: string | null;
    image?: string | null;
    offline?: boolean;
    useCache?: boolean;
    noCache?: boolean;
    failOn?: FailOnLevel | null;
    failOnIncomplete?: boolean;
    allowIncomplete?: boolean;
  }
): Promise<Record<string, unknown>>;
export function analyzeEcosystems(
  projectPath?: string,
  options?: {
    langs?: string | string[] | null;
    offline?: boolean;
    useCache?: boolean;
    noCache?: boolean;
    failOn?: FailOnLevel | null;
    failOnLicenses?: string[] | null;
    onlyDirect?: boolean;
    failOnIncomplete?: boolean;
    allowIncomplete?: boolean;
    baseline?: boolean;
  }
): Promise<Record<string, unknown>>;
export function whyEcosystem(
  projectPath: string,
  packageName: string,
  options?: { langs?: string | string[] | null }
): Array<Record<string, unknown>>;
export function registerEcosystemAdapter(adapter: {
  id: string;
  lang: string;
  osvEcosystem: string;
  detect(projectPath: string): string[];
  parse(projectPath: string, files: string[]): Record<string, unknown>;
}): unknown;
export function listEcosystemAdapters(): Array<Record<string, unknown>>;
export function buildSourceImportGraph(
  projectPath: string,
  options?: { production?: boolean; ignoreTests?: boolean; useCache?: boolean }
): SourceImportGraph;
export function checkPackage(packageSpec: string, options?: PreinstallOptions): Promise<PreinstallPackageResult>;
export function checkPackages(packageSpecs: string[], options?: PreinstallOptions): Promise<PreinstallBatchResult>;
export function createMcpServer(options?: {
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  serverInfo?: { name: string; version: string };
  allowedRoots?: string[];
  orgPolicy?: Record<string, unknown> | string | null;
  teamPolicy?: Record<string, unknown> | string | null;
}): McpServer;
export function createFixPlan(
  issues: Issue[],
  options?: {
    directDependencies?: Set<string> | null;
    directPackageIds?: Set<string> | null;
    removeUnused?: boolean;
    includeOverrides?: boolean;
    allowFallbackRemovals?: boolean;
  }
): FixPlan;
export function loadProjectConfig(projectPath: string): ProjectConfig;
export function applyIgnores(
  issues: Issue[],
  config: ProjectConfig,
  now?: Date
): {
  kept: Issue[];
  ignored: Array<{ issue: Issue; entry: IgnoreRule }>;
  expired: Array<{ issue: Issue; entry: IgnoreRule }>;
};
export function evaluatePolicy(
  issues: Issue[],
  policy?: {
    failOn?: FailOnLevel | null;
    failOnLicenses?: string[] | null;
    failOnUnknownLicense?: boolean;
    failOnInvalidLicense?: boolean;
    reachableOnly?: boolean;
    onlyDirect?: boolean;
    directDependencies?: Set<string> | null;
    directPackageIds?: Set<string> | null;
    packages?: Array<Record<string, unknown>> | null;
    incomplete?: boolean;
    securityIncomplete?: boolean;
    failOnIncomplete?: boolean | null;
    allowIncomplete?: boolean;
  }
): PolicyEvaluation;
export function saveBaseline(issues: Issue[], projectPath: string): BaselineFile;
export function loadBaseline(projectPath: string): BaselineFile | null;
export function applyBaseline(
  issues: Issue[],
  baseline: BaselineFile | null
): { known: Issue[]; new: Issue[] };

export class HealthCalculator {
  static calculate(issues: Issue[]): number;
  static getPenalty(issue: Issue): number;
  static getHealthLabel(score: number): string;
  static getHealthColor(score: number): string;
}

export function loadDependencyGraph(projectPath: string): Promise<DependencyGraph>;
export function why(
  graph: DependencyGraph,
  packageName: string
): Array<{ node: PackageNode; paths: string[][]; truncated?: boolean }>;
export function discoverRepository(
  targetPath?: string,
  options?: { allowRootScan?: boolean; maxDepth?: number; maxEntries?: number; langs?: string | string[] | null }
): Record<string, unknown>;
export function buildScanPlan(
  targetPath?: string,
  rawOptions?: AnalyzeOptions,
  projectConfig?: ProjectConfig | null
): Record<string, unknown>;
export function runDoctor(
  options?: { projectPath?: string; checkNetwork?: boolean; fix?: boolean; json?: boolean; silent?: boolean }
): Promise<Record<string, unknown>>;
export function runSetup(
  target?: 'cursor' | 'claude' | 'codex' | 'vscode' | 'ci' | null,
  options?: { projectPath?: string; scope?: 'project' | 'user'; yes?: boolean; dryRun?: boolean; statusOnly?: boolean; uninstall?: boolean; json?: boolean; silent?: boolean }
): Promise<Record<string, unknown>>;
export function analyzeCrossLangReachability(
  projectPath?: string,
  options?: { ecosystem?: string; lang?: string; targets?: Array<{ name: string; version?: string; symbols?: string[] }> }
): Record<string, unknown>;
export function evaluateHierarchicalPolicy(
  options?: { projectPath?: string; orgPolicy?: Record<string, unknown> | string | null; teamPolicy?: Record<string, unknown> | string | null; cliOptions?: Record<string, unknown>; scanResult?: Record<string, unknown> | null }
): Record<string, unknown>;
export function resolveEffectivePolicy(
  options?: { projectPath?: string; projectConfig?: ProjectConfig | null; orgPolicy?: Record<string, unknown> | string | null; teamPolicy?: Record<string, unknown> | string | null; cliOptions?: Record<string, unknown>; rawOptions?: Record<string, unknown> | null; contextSource?: string }
): Record<string, unknown>;
export function validateOrgPolicy(raw: Record<string, unknown>, label?: string): Record<string, unknown>;
export function buildCanonicalCoverage(options?: Record<string, unknown>): Record<string, unknown>;
export function isCoverageComplete(metadata?: Record<string, unknown> | null): boolean;
export function extractCoverageSummary(metadata?: Record<string, unknown> | null): Record<string, unknown>;
export function formatCoverageSummary(coverage?: Record<string, unknown> | null): string[];
export function resolveAdvisoryCapability(options?: { offline?: boolean; maxAgeHours?: number }): Record<string, unknown>;
export function watchProject(projectPath?: string, options?: { name?: string; offline?: boolean; orgPolicy?: Record<string, unknown> | string | null; teamPolicy?: Record<string, unknown> | string | null }): Promise<Record<string, unknown>>;
export function checkWatch(projectPath?: string, options?: { offline?: boolean; failOnDrift?: boolean; allowIncomplete?: boolean; orgPolicy?: Record<string, unknown> | string | null; teamPolicy?: Record<string, unknown> | string | null; idempotencyKey?: string | null; webhookUrl?: string | null }): Promise<Record<string, unknown>>;
export function getWatchStatus(projectPathOrId: string): Record<string, unknown> | null;
export function startMonitorScheduler(options?: { intervalMs?: number; offline?: boolean; failOnDrift?: boolean; onError?: (err: Error) => void }): { stop: () => void };
export function diffInventories(prevSnapshot: Record<string, unknown>, currentSnapshot: Record<string, unknown>): Record<string, unknown>;
export function runProtectedInstall(pm: 'npm' | 'pnpm' | 'yarn' | 'bun', pmArgs?: string[], options?: Record<string, unknown>): Promise<Record<string, unknown>>;
export function createTeamServer(options?: { host?: string; port?: number; bearerToken?: string | null; tokens?: Array<{ token: string; role: 'read' | 'write' | 'admin'; orgs?: string[] }> | null; allowInsecureBind?: boolean; rateLimitPerMinute?: number }): { start: () => Promise<Record<string, unknown>>; stop: () => Promise<void>; getAuditLog: () => Array<Record<string, unknown>> };
export function createEvidenceBundle(projectPath?: string, options?: { offline?: boolean; failOn?: FailOnLevel | null; failOnLicenses?: string[] | null; failOnUnknownLicense?: boolean | null; failOnInvalidLicense?: boolean | null; reachableOnly?: boolean | null; onlyDirect?: boolean; baseline?: boolean; failOnIncomplete?: boolean | null; allowIncomplete?: boolean | null; includeContainer?: boolean; includePolyglot?: boolean; includeUnusedCode?: boolean; includeReachability?: boolean; orgPolicy?: Record<string, unknown> | string | null; teamPolicy?: Record<string, unknown> | string | null; outputPath?: string | null; embedAdvisorySnapshot?: boolean; hmacSecret?: string | null; ed25519PrivateKey?: unknown; keyId?: string | null }): Promise<Record<string, unknown>>;
export function verifyEvidenceBundle(bundle: Record<string, unknown>, options?: { hmacSecret?: string | null; ed25519PublicKey?: unknown; requireSignature?: boolean; expectedKeyId?: string | null }): { valid: boolean; integrityValid: boolean; signaturePresent: boolean; signatureValid: boolean | null; authenticated: boolean; keyId?: string | null; errors: string[]; bundleDigest?: string };
export function replayEvidenceBundle(bundle: Record<string, unknown>, policyOverride?: Record<string, unknown> | null, verifyOptions?: { hmacSecret?: string | null; ed25519PublicKey?: unknown; requireSignature?: boolean; expectedKeyId?: string | null; expectedAdvisoryGeneration?: string | null }): Record<string, unknown>;
