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
  ci?: boolean;
  silent?: boolean;
  ciThreshold?: number;
  includeEcosystem?: boolean;
  offline?: boolean;
  failOn?: FailOnLevel | null;
  failOnLicenses?: string[] | null;
  onlyDirect?: boolean;
  failOnIncomplete?: boolean;
  useBaseline?: boolean;
}

export interface AnalyzeResult {
  issues: Issue[];
  metadata: Record<string, unknown>;
  healthScore: number;
  exitCode: number;
}

export interface IgnoreRule {
  id?: string;
  package?: string;
  rule?: string;
  reason: string;
  expires?: string;
}

export interface ProjectConfig {
  path: string | null;
  schema: string | null;
  failOn: {
    severity: FailOnLevel | null;
    licenses: string[];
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

export interface PolicyEvaluation {
  matched: Array<Record<string, unknown>>;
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

export function analyze(options?: AnalyzeOptions): Promise<AnalyzeResult>;
export function createFixPlan(
  issues: Issue[],
  options?: { directDependencies?: Set<string> | null; removeUnused?: boolean; includeOverrides?: boolean }
): {
  safe: Array<Record<string, unknown>>;
  moderate: Array<Record<string, unknown>>;
  risky: Array<Record<string, unknown>>;
  summary: { totalIssues: number; safeCount: number; moderateCount: number; riskyCount: number };
};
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
    onlyDirect?: boolean;
    directDependencies?: Set<string> | null;
    directPackageIds?: Set<string> | null;
    packages?: Array<Record<string, unknown>> | null;
    incomplete?: boolean;
    failOnIncomplete?: boolean;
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
): Array<{ node: PackageNode; paths: string[][] }>;
