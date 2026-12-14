// src/features/container/dockerfile.scanner.js
//
// Parses Dockerfiles / Containerfiles (with line-continuation tracking and
// multi-stage awareness), .dockerignore, and Compose YAML files for container
// security misconfigurations and hardcoded secrets.

const fs = require('fs');
const path = require('path');

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'coverage',
  '.next',
  '.nuxt',
  'out',
  'vendor',
  '.devcompass',
  '.devcompass-backups'
]);

const SECRET_KEY_RE = /^(?:.*_)?(PASSWORD|PASSWD|SECRET|TOKEN|API_KEY|APIKEY|PRIVATE_KEY|ACCESS_KEY|SECRET_KEY|CREDENTIAL|AUTH_KEY|AUTH_TOKEN|NPM_TOKEN|GITHUB_TOKEN|GH_TOKEN|DATABASE_URL|CONNECTION_STRING|SIGNING_KEY)$/i;
const SECRET_VALUE_RE = /(?:npm_[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----)/;
const PLACEHOLDER_VAL_RE = /^(?:""|''|<[^>]+>|\$\{?[^}]+\}?|changeme|placeholder|example|dummy|none|null|true|false|local|dev|test)$/i;
const URL_CRED_RE = /https?:\/\/[^/\s:@]+:[^/\s@]+@/i;

function toPosixRel(root, absPath) {
  const rel = path.relative(root, absPath).replace(/\\/g, '/');
  return rel || path.basename(absPath);
}

/**
 * Recursively locates container manifests under projectPath (up to depth 4).
 */
function findContainerFiles(projectPath, maxDepth = 4) {
  const dockerfiles = [];
  const composeFiles = [];
  const dockerignores = [];

  function walk(dir, depth) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth >= maxDepth || SKIP_DIRS.has(entry.name) || entry.name.startsWith('.devcompass')) continue;
        walk(fullPath, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      const lower = entry.name.toLowerCase();
      if (/^(?:dockerfile|containerfile)(?:\..+)?$/i.test(lower) || /\.(?:dockerfile|containerfile)$/i.test(lower)) {
        dockerfiles.push(fullPath);
      } else if (/^(?:docker-)?compose(?:\.[^/]+)?\.ya?ml$/i.test(lower)) {
        composeFiles.push(fullPath);
      } else if (lower === '.dockerignore') {
        dockerignores.push(fullPath);
      }
    }
  }

  if (projectPath && fs.existsSync(projectPath)) {
    const stat = fs.statSync(projectPath);
    if (stat.isFile()) {
      const lower = path.basename(projectPath).toLowerCase();
      if (/compose.*\.ya?ml$/i.test(lower)) composeFiles.push(projectPath);
      else dockerfiles.push(projectPath);
      const siblingIgnore = path.join(path.dirname(projectPath), '.dockerignore');
      if (fs.existsSync(siblingIgnore)) dockerignores.push(siblingIgnore);
    } else {
      walk(projectPath, 0);
    }
  }

  return { dockerfiles, composeFiles, dockerignores };
}

/**
 * Parses Dockerfile text into logical instructions while tracking 1-based startLine.
 */
function parseDockerfileInstructions(content) {
  const lines = String(content || '').split(/\r?\n/);
  let escapeChar = '\\';
  const instructions = [];

  let buf = '';
  let startLine = 0;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();

    if (!buf) {
      if (!trimmed) continue;
      if (trimmed.startsWith('#')) {
        const escapeMatch = trimmed.match(/^#\s*escape\s*=\s*([\\`])$/i);
        if (escapeMatch && instructions.length === 0) escapeChar = escapeMatch[1];
        continue;
      }
      startLine = i + 1;
    } else if (trimmed.startsWith('#')) {
      continue;
    }

    const withoutTrailingSpace = rawLine.replace(/[ \t]+$/, '');
    const continues = withoutTrailingSpace.endsWith(escapeChar)
      && !(withoutTrailingSpace.length >= 2 && withoutTrailingSpace[withoutTrailingSpace.length - 2] === escapeChar);

    const fragment = continues ? withoutTrailingSpace.slice(0, -1) : rawLine;
    buf = buf ? `${buf} ${fragment.trim()}` : fragment.trim();

    if (!continues) {
      const m = buf.match(/^([A-Za-z]+)(?:\s+([\s\S]*))?$/);
      if (m) {
        instructions.push({
          instruction: m[1].toUpperCase(),
          args: (m[2] || '').trim(),
          startLine,
          endLine: i + 1,
          raw: buf
        });
      }
      buf = '';
      startLine = 0;
    }
  }

  if (buf) {
    const m = buf.match(/^([A-Za-z]+)(?:\s+([\s\S]*))?$/);
    if (m) {
      instructions.push({
        instruction: m[1].toUpperCase(),
        args: (m[2] || '').trim(),
        startLine,
        endLine: lines.length,
        raw: buf
      });
    }
  }

  return instructions;
}

function parseFromInstruction(args) {
  const tokens = String(args || '').trim().split(/\s+/).filter(Boolean);
  let i = 0;
  while (i < tokens.length && tokens[i].startsWith('--')) i++;
  const image = tokens[i] || '';
  let stageAlias = null;
  if (i + 2 < tokens.length && tokens[i + 1].toUpperCase() === 'AS') {
    stageAlias = tokens[i + 2].toLowerCase();
  }
  const hasDigest = /@sha256:[0-9a-f]{64}/i.test(image);
  const withoutDigest = image.split('@')[0];
  const lastSlash = withoutDigest.lastIndexOf('/');
  const lastColon = withoutDigest.lastIndexOf(':');
  const hasTag = lastColon > lastSlash;
  const tag = hasTag ? withoutDigest.slice(lastColon + 1) : null;
  const imageRepo = hasTag ? withoutDigest.slice(0, lastColon) : withoutDigest;

  return {
    image,
    imageRepo,
    tag,
    hasTag,
    hasDigest,
    isScratch: withoutDigest.toLowerCase() === 'scratch',
    isKnownNonRootBase: /(?:^|\/)distroless\/.*nonroot$|chainguard\//i.test(withoutDigest) && tag !== 'root',
    stageAlias
  };
}

function parseKeyValuePairs(args) {
  const pairs = [];
  const str = String(args || '').trim();
  // Supports `ENV KEY=VAL KEY2="VAL 2"` and legacy `ENV KEY VAL`
  const eqRe = /([A-Za-z_][A-Za-z0-9_]*)=("(?:\\.|[^"])*"|'(?:\\.|[^'])*'|\S*)/g;
  let match;
  let matchedEq = false;
  while ((match = eqRe.exec(str)) !== null) {
    matchedEq = true;
    const rawVal = match[2];
    const unquoted = (rawVal.startsWith('"') && rawVal.endsWith('"')) || (rawVal.startsWith("'") && rawVal.endsWith("'"))
      ? rawVal.slice(1, -1)
      : rawVal;
    pairs.push({ key: match[1], value: unquoted });
  }
  if (!matchedEq) {
    const spaceMatch = str.match(/^([A-Za-z_][A-Za-z0-9_]*)(?:\s+([\s\S]+))?$/);
    if (spaceMatch) {
      pairs.push({ key: spaceMatch[1], value: (spaceMatch[2] || '').trim() });
    }
  }
  return pairs;
}

function isSensitiveSecretAssignment(key, value) {
  const val = String(value || '').trim();
  if (!val) return false;
  if (SECRET_VALUE_RE.test(val) || URL_CRED_RE.test(val)) return true;
  if (!SECRET_KEY_RE.test(key)) return false;
  if (PLACEHOLDER_VAL_RE.test(val)) return false;
  if (/^\$\{?[A-Za-z_][A-Za-z0-9_]*(?::-[^}]*)?\}?$/.test(val)) return false;
  return val.length >= 4;
}

function buildContainerFinding({
  ruleId,
  file,
  line,
  severity,
  confidence = 'high',
  message,
  risk,
  fix,
  source = 'ContainerDockerfile',
  extraMetadata = {}
}) {
  const cleanFile = String(file).replace(/\\/g, '/');
  const lineTag = Number.isFinite(line) && line > 0 ? line : 1;
  return {
    id: `${ruleId}:${cleanFile}:L${lineTag}`,
    ruleId,
    name: cleanFile,
    version: `L${lineTag}`,
    type: 'security',
    severity,
    confidence,
    score: severity === 'CRITICAL' ? 9.5 : severity === 'HIGH' ? 7.5 : severity === 'MEDIUM' ? 5.0 : 2.0,
    message,
    risk,
    fix,
    safeFix: false,
    source,
    metadata: {
      kind: 'container',
      file: cleanFile,
      line: lineTag,
      symbol: `L${lineTag}`,
      direct: true,
      ...extraMetadata
    }
  };
}

function isBroadContextCopy(args) {
  const parts = String(args || '').trim().split(/\s+/).filter(p => p && !p.startsWith('--'));
  if (parts.length < 2) return false;
  return parts.slice(0, -1).some(src => src === '.' || src === './' || src === '*');
}

function isNonRootUserArg(args) {
  const userSpec = String(args || '').trim().split(/\s+/)[0] || '';
  if (!userSpec) return false;
  const userPart = userSpec.split(':')[0].toLowerCase();
  return userPart !== 'root' && userPart !== '0';
}

/**
 * Audits one Dockerfile/Containerfile and returns findings + discovered base images.
 */
function scanDockerfileContent(content, relFile, { dockerignoreContent = null, hasDockerignore = true } = {}) {
  const instructions = parseDockerfileInstructions(content);
  const findings = [];
  const baseImages = [];

  const stages = [];
  const seenStageAliases = new Set();
  let currentStage = null;
  let hasBroadCopy = false;

  for (const instr of instructions) {
    if (instr.instruction === 'FROM') {
      const parsed = parseFromInstruction(instr.args);
      const isStageAliasRef = seenStageAliases.has(parsed.image.toLowerCase());
      if (parsed.stageAlias) seenStageAliases.add(parsed.stageAlias);

      currentStage = {
        fromLine: instr.startLine,
        parsed,
        isStageAliasRef,
        lastUser: null,
        lastUserLine: instr.startLine,
        hasHealthcheck: false
      };
      stages.push(currentStage);

      if (!parsed.isScratch && !isStageAliasRef && parsed.image) {
        baseImages.push({
          image: parsed.image,
          repo: parsed.imageRepo,
          tag: parsed.tag || 'latest',
          hasDigest: parsed.hasDigest,
          file: relFile,
          line: instr.startLine
        });

        if (!parsed.hasDigest && (!parsed.hasTag || parsed.tag.toLowerCase() === 'latest')) {
          findings.push(buildContainerFinding({
            ruleId: 'container-latest-tag',
            file: relFile,
            line: instr.startLine,
            severity: 'MEDIUM',
            message: `Unpinned container base image "${parsed.image}" uses floating :latest or implicit tag`,
            risk: 'Floating tags can silently pull breaking or compromised base image layers across builds',
            fix: `Pin "${parsed.imageRepo}" to an explicit immutable tag and @sha256:<digest>`
          }));
        } else if (!parsed.hasDigest) {
          findings.push(buildContainerFinding({
            ruleId: 'container-unpinned-digest',
            file: relFile,
            line: instr.startLine,
            severity: 'LOW',
            confidence: 'medium',
            message: `Base image "${parsed.image}" is pinned by mutable tag without an @sha256 digest`,
            risk: 'Mutable registry tags can be overwritten upstream without changing the Dockerfile',
            fix: `Pin "${parsed.image}" with an immutable @sha256:<digest> suffix`
          }));
        }
      }
      continue;
    }

    if (!currentStage) continue;

    if (instr.instruction === 'USER') {
      currentStage.lastUser = instr.args;
      currentStage.lastUserLine = instr.startLine;
    } else if (instr.instruction === 'HEALTHCHECK') {
      currentStage.hasHealthcheck = !/^NONE\b/i.test(instr.args);
    } else if (instr.instruction === 'ENV' || instr.instruction === 'ARG') {
      for (const { key, value } of parseKeyValuePairs(instr.args)) {
        if (isSensitiveSecretAssignment(key, value)) {
          findings.push(buildContainerFinding({
            ruleId: 'container-secret-env',
            file: relFile,
            line: instr.startLine,
            severity: 'CRITICAL',
            message: `Hardcoded credential/secret in ${instr.instruction} ${key} (<redacted>)`,
            risk: 'ENV and ARG values are baked into image layers and visible via `docker history` / `docker inspect`',
            fix: `Remove literal value from ${instr.instruction} ${key}; use BuildKit secret mounts (--mount=type=secret) or runtime env injection`
          }));
        }
      }
      if (/NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['"]?0\b/i.test(instr.args)) {
        findings.push(buildContainerFinding({
          ruleId: 'container-tls-disabled',
          file: relFile,
          line: instr.startLine,
          severity: 'CRITICAL',
          message: 'Container disables Node.js TLS certificate verification (NODE_TLS_REJECT_UNAUTHORIZED=0)',
          risk: 'Allows man-in-the-middle interception of outbound HTTPS registry and API traffic inside the container',
          fix: 'Remove NODE_TLS_REJECT_UNAUTHORIZED=0 and install trusted CA certificates via NODE_EXTRA_CA_CERTS if needed'
        }));
      }
    } else if (instr.instruction === 'ADD') {
      if (isBroadContextCopy(instr.args)) hasBroadCopy = true;
      if (/https?:\/\//i.test(instr.args)) {
        const isPlainHttp = /http:\/\//i.test(instr.args);
        findings.push(buildContainerFinding({
          ruleId: 'container-unverified-http',
          file: relFile,
          line: instr.startLine,
          severity: 'HIGH',
          message: isPlainHttp
            ? 'ADD fetches remote artifact over unencrypted http://'
            : 'ADD fetches remote URL directly without checksum verification',
          risk: 'Remote ADD cannot verify cryptographic checksums inline and leaves unverified downloads cached in image layers',
          fix: 'Replace remote ADD with RUN curl/wget over https:// verified by sha256sum before extracting'
        }));
      }
    } else if (instr.instruction === 'COPY') {
      if (isBroadContextCopy(instr.args)) hasBroadCopy = true;
    } else if (instr.instruction === 'EXPOSE') {
      const ports = instr.args.split(/\s+/).map(p => p.split('/')[0]);
      if (ports.includes('22') || ports.includes('23')) {
        findings.push(buildContainerFinding({
          ruleId: 'container-exposed-insecure-port',
          file: relFile,
          line: instr.startLine,
          severity: 'HIGH',
          message: `Dockerfile exposes remote shell/admin port (${ports.filter(p => p === '22' || p === '23').join(', ')})`,
          risk: 'Running SSH/Telnet daemons inside containers increases lateral-movement surface',
          fix: 'Remove EXPOSE 22/23 and inspect containers via orchestrator exec rather than an SSH daemon'
        }));
      } else if (ports.some(p => p === '2375' || p === '9229' || p === '5005')) {
        findings.push(buildContainerFinding({
          ruleId: 'container-exposed-insecure-port',
          file: relFile,
          line: instr.startLine,
          severity: 'MEDIUM',
          confidence: 'medium',
          message: 'Dockerfile exposes debug or unauthenticated control port (2375/9229/5005)',
          risk: 'Exposed Node inspector (9229) or Docker daemon (2375) allows unauthenticated remote code execution if bound publicly',
          fix: 'Remove debug/control port from production EXPOSE'
        }));
      }
    } else if (instr.instruction === 'RUN') {
      const cmd = instr.args;
      if (/(?:curl|wget|fetch)\b[^|;\n]*\|\s*(?:env\s+)?(?:\/(?:usr\/)?bin\/)?(?:sh|bash|ash|dash|zsh)\b/i.test(cmd)) {
        findings.push(buildContainerFinding({
          ruleId: 'container-pipe-shell',
          file: relFile,
          line: instr.startLine,
          severity: 'CRITICAL',
          message: 'RUN pipes remote network content straight into a shell interpreter',
          risk: 'Executes unverified remote scripts as root during image build; compromised upstreams execute arbitrary code immediately',
          fix: 'Download release artifact explicitly, verify SHA-256 checksum or signature, then execute'
        }));
      }
      if (/(?:curl|wget|fetch)\b[^\n]*\bhttp:\/\/(?!(?:localhost|127\.0\.0\.1|\[::1\])\b)/i.test(cmd)) {
        findings.push(buildContainerFinding({
          ruleId: 'container-unverified-http',
          file: relFile,
          line: instr.startLine,
          severity: 'HIGH',
          message: 'RUN downloads remote content over unencrypted http://',
          risk: 'Cleartext HTTP downloads during image builds are vulnerable to MITM tampering',
          fix: 'Switch download URLs to https:// and verify artifact checksums before executing'
        }));
      }
      if (URL_CRED_RE.test(cmd) || SECRET_VALUE_RE.test(cmd)) {
        findings.push(buildContainerFinding({
          ruleId: 'container-secret-env',
          file: relFile,
          line: instr.startLine,
          severity: 'CRITICAL',
          message: 'RUN command embeds inline credentials or token literal (<redacted>)',
          risk: 'Commands in RUN instructions are stored in plaintext in the image layer history',
          fix: 'Use `RUN --mount=type=secret,...` instead of inline tokens or URL passwords'
        }));
      }
      if (/(?:^|[;&|]\s*)(?:sudo|su)\s+/i.test(cmd) || /\bchmod\s+(?:[0-7]*777|a\+w|u\+s|g\+s|[246]7\d\d)\b/i.test(cmd)) {
        findings.push(buildContainerFinding({
          ruleId: 'container-sudo-usage',
          file: relFile,
          line: instr.startLine,
          severity: 'HIGH',
          message: 'RUN uses privilege escalation (sudo/su) or insecure setuid/world-writable chmod permissions',
          risk: 'SUID binaries, world-writable files (777), or sudo expand container privilege escalation blast radius',
          fix: 'Drop sudo/chmod 777/setuid bits and set explicit least-privilege ownership via COPY --chown'
        }));
      }
      if (/\bnpm\b[^\n]*--unsafe-perm\b/i.test(cmd)) {
        findings.push(buildContainerFinding({
          ruleId: 'container-npm-unsafe-lifecycle',
          file: relFile,
          line: instr.startLine,
          severity: 'HIGH',
          message: 'RUN invokes npm with --unsafe-perm, executing lifecycle scripts with elevated privileges',
          risk: 'Allows compromised dependency pre/postinstall scripts to modify root-owned system files during build',
          fix: 'Remove --unsafe-perm, run as non-root USER, or pass --ignore-scripts'
        }));
      }
      if (/\bNODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['"]?0\b/i.test(cmd)) {
        findings.push(buildContainerFinding({
          ruleId: 'container-tls-disabled',
          file: relFile,
          line: instr.startLine,
          severity: 'CRITICAL',
          message: 'RUN disables TLS certificate validation (NODE_TLS_REJECT_UNAUTHORIZED=0)',
          risk: 'Allows silent MITM substitution of downloaded packages or scripts',
          fix: 'Remove NODE_TLS_REJECT_UNAUTHORIZED=0'
        }));
      }
      const hasAptWithoutClean = /\bapt-get\s+install\b/i.test(cmd) && !/\/var\/lib\/apt\/lists/i.test(cmd);
      const hasApkWithoutNoCache = /\bapk\s+add\b/i.test(cmd) && !/--no-cache/i.test(cmd) && !/\/var\/cache\/apk/i.test(cmd);
      const hasYumWithoutClean = /\b(?:yum|dnf)\s+install\b/i.test(cmd) && !/clean\s+all/i.test(cmd);
      if (hasAptWithoutClean || hasApkWithoutNoCache || hasYumWithoutClean) {
        findings.push(buildContainerFinding({
          ruleId: 'container-pkg-cache-leftover',
          file: relFile,
          line: instr.startLine,
          severity: 'LOW',
          confidence: 'medium',
          message: 'OS package manager install leaves package index/cache inside the image layer',
          risk: 'Increases final image size and retains stale package index metadata across layers',
          fix: 'Use `apk add --no-cache` or clean `/var/lib/apt/lists/*` (`dnf clean all`) in the same RUN layer'
        }));
      }
    }
  }

  const finalStage = stages[stages.length - 1];
  if (finalStage) {
    const { parsed, isStageAliasRef, lastUser, lastUserLine, hasHealthcheck, fromLine } = finalStage;
    const inheritedStage = isStageAliasRef
      ? stages.slice(0, -1).find(s => s.parsed.stageAlias === parsed.image.toLowerCase())
      : null;
    const hasEffectiveNonRootUser = (lastUser !== null && isNonRootUserArg(lastUser))
      || (lastUser === null && (parsed.isKnownNonRootBase || Boolean(inheritedStage && inheritedStage.lastUser && isNonRootUserArg(inheritedStage.lastUser))));

    if (!parsed.isScratch && !hasEffectiveNonRootUser) {
      const explicitRoot = lastUser !== null && !isNonRootUserArg(lastUser);
      findings.push(buildContainerFinding({
        ruleId: 'container-root-user',
        file: relFile,
        line: explicitRoot ? lastUserLine : fromLine,
        severity: 'HIGH',
        message: explicitRoot
          ? `Final container stage explicitly switches back to root user ("USER ${lastUser}")`
          : 'Final container stage does not switch to a non-root USER (runs as UID 0 root by default)',
        risk: 'Processes inside the container run as UID 0, increasing host breakout and filesystem tampering impact',
        fix: 'Add a dedicated non-root `USER <uid>` instruction before CMD/ENTRYPOINT in the final runtime stage'
      }));
    }

    if (!parsed.isScratch && !parsed.isKnownNonRootBase && !hasHealthcheck) {
      findings.push(buildContainerFinding({
        ruleId: 'container-missing-healthcheck',
        file: relFile,
        line: fromLine,
        severity: 'LOW',
        confidence: 'medium',
        message: 'Container image defines no HEALTHCHECK instruction',
        risk: 'Container runtimes cannot automatically detect hung or unhealthy worker processes via image metadata',
        fix: 'Add `HEALTHCHECK --interval=30s --timeout=5s CMD ...` matching your service liveness probe'
      }));
    }
  }

  if (hasBroadCopy && !hasDockerignore) {
    findings.push(buildContainerFinding({
      ruleId: 'container-missing-dockerignore',
      file: relFile,
      line: 1,
      severity: 'MEDIUM',
      confidence: 'medium',
      message: 'Broad `COPY .` / `ADD .` used without a .dockerignore file in build context',
      risk: 'Secrets in .env, .npmrc, .git, or local node_modules can be copied silently into image layers',
      fix: 'Create a .dockerignore file excluding .git, .env*, .npmrc, node_modules, and test fixtures'
    }));
  } else if (hasBroadCopy && dockerignoreContent !== null) {
    const ignoredLines = dockerignoreContent.split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#'));
    const missingCritical = ['.git', '.env', '.npmrc'].filter(pattern =>
      !ignoredLines.some(l => l === pattern || l === `${pattern}*` || l === `**/${pattern}` || l === '**/.env*')
    );
    if (missingCritical.length > 0) {
      findings.push(buildContainerFinding({
        ruleId: 'container-missing-dockerignore',
        file: relFile,
        line: 1,
        severity: 'MEDIUM',
        confidence: 'medium',
        message: `.dockerignore with broad COPY misses sensitive entries: ${missingCritical.join(', ')}`,
        risk: 'Missing ignore patterns risk leaking .git history, .env secrets, or .npmrc tokens into container image layers',
        fix: `Add ${missingCritical.join(', ')} to .dockerignore`
      }));
    }
  }

  return { findings, baseImages };
}

/**
 * Audits docker-compose YAML for privileged flags, docker.sock mounts, host namespaces, and inline secrets.
 */
function scanComposeContent(content, relFile) {
  const lines = String(content || '').split(/\r?\n/);
  const findings = [];
  let inCapabilities = false;
  let capIndent = -1;
  let inEnvironment = false;
  let envIndent = -1;

  for (let i = 0; i < lines.length; i++) {
    const lineNum = i + 1;
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = raw.search(/\S/);

    if (inCapabilities && indent <= capIndent && !trimmed.startsWith('-')) inCapabilities = false;
    if (inEnvironment && indent <= envIndent && !trimmed.startsWith('-')) inEnvironment = false;

    if (/^privileged\s*:\s*true\b/i.test(trimmed)) {
      findings.push(buildContainerFinding({
        ruleId: 'container-compose-privileged',
        file: relFile,
        line: lineNum,
        severity: 'CRITICAL',
        source: 'ContainerCompose',
        message: 'Compose service enables `privileged: true`',
        risk: 'Grants full host device access and bypasses Linux capability confinement',
        fix: 'Remove `privileged: true` and grant only minimal required capabilities or read-only mounts'
      }));
    }

    if (/\/var\/run\/docker\.sock\b/i.test(trimmed)) {
      findings.push(buildContainerFinding({
        ruleId: 'container-compose-docker-sock',
        file: relFile,
        line: lineNum,
        severity: 'CRITICAL',
        source: 'ContainerCompose',
        message: 'Compose service bind-mounts `/var/run/docker.sock`',
        risk: 'Mounting the Docker socket grants host-equivalent root access via sibling container creation',
        fix: 'Remove the `/var/run/docker.sock` mount or isolate behind a scoped read-only socket proxy'
      }));
    }

    if (/^(?:network_mode|pid|ipc|userns_mode)\s*:\s*['"]?host['"]?\s*(?:#.*)?$/i.test(trimmed)) {
      findings.push(buildContainerFinding({
        ruleId: 'container-compose-host-namespace',
        file: relFile,
        line: lineNum,
        severity: 'HIGH',
        source: 'ContainerCompose',
        message: `Compose service shares host namespace (${trimmed.split(':')[0].trim()}: host)`,
        risk: 'Breaks network, PID, or IPC isolation between container and host processes',
        fix: 'Use bridge/user-defined networks and isolated namespaces instead of `host`'
      }));
    }

    if (/^cap_add\s*:/i.test(trimmed)) {
      inCapabilities = true;
      capIndent = indent;
    } else if (inCapabilities && /^-\s*['"]?([A-Za-z0-9_]+)['"]?/.test(trimmed)) {
      const cap = trimmed.match(/^-\s*['"]?([A-Za-z0-9_]+)['"]?/)[1].toUpperCase();
      if (['ALL', 'SYS_ADMIN', 'SYS_PTRACE', 'SYS_MODULE', 'DAC_OVERRIDE', 'NET_ADMIN'].includes(cap)) {
        findings.push(buildContainerFinding({
          ruleId: 'container-compose-capabilities',
          file: relFile,
          line: lineNum,
          severity: cap === 'ALL' || cap === 'SYS_ADMIN' ? 'CRITICAL' : 'HIGH',
          source: 'ContainerCompose',
          message: `Compose service adds dangerous Linux capability (${cap})`,
          risk: 'Broad capabilities like ALL or SYS_ADMIN enable container escape techniques',
          fix: `Drop ${cap} from cap_add and use cap_drop: [ALL]`
        }));
      }
    }

    if (/^environment\s*:/i.test(trimmed)) {
      inEnvironment = true;
      envIndent = indent;
    } else if (inEnvironment) {
      const listMatch = trimmed.match(/^-\s*([A-Za-z_][A-Za-z0-9_]*)=(.+)$/);
      const mapMatch = !listMatch ? trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.+)$/) : null;
      const kv = listMatch || mapMatch;
      if (kv) {
        const key = kv[1];
        const rawVal = kv[2].replace(/\s+#.*$/, '').trim();
        const unquoted = (rawVal.startsWith('"') && rawVal.endsWith('"')) || (rawVal.startsWith("'") && rawVal.endsWith("'"))
          ? rawVal.slice(1, -1)
          : rawVal;
        if (isSensitiveSecretAssignment(key, unquoted)) {
          findings.push(buildContainerFinding({
            ruleId: 'container-secret-env',
            file: relFile,
            line: lineNum,
            severity: 'CRITICAL',
            source: 'ContainerCompose',
            message: `Hardcoded credential/secret in Compose environment ${key} (<redacted>)`,
            risk: 'Secrets committed in Compose YAML leak across repositories and host container inspect metadata',
            fix: `Reference \`\${${key}}\` from an untracked .env file or Docker secrets instead of committing literal values`
          }));
        }
      }
    }
  }

  return findings;
}

/**
 * Discovers and scans Dockerfiles, Compose manifests, and .dockerignore under targetPath.
 */
function scanContainerConfigs(targetPath) {
  const { dockerfiles, composeFiles, dockerignores } = findContainerFiles(targetPath);
  const rootDir = fs.existsSync(targetPath) && fs.statSync(targetPath).isFile()
    ? path.dirname(targetPath)
    : targetPath;

  const ignoreByDir = new Map();
  for (const ignorePath of dockerignores) {
    try {
      ignoreByDir.set(path.dirname(ignorePath), fs.readFileSync(ignorePath, 'utf8'));
    } catch { /* ignore unreadable */ }
  }

  const findings = [];
  const baseImages = [];
  const scannedFiles = [];

  for (const df of dockerfiles) {
    try {
      const content = fs.readFileSync(df, 'utf8');
      const rel = toPosixRel(rootDir, df);
      scannedFiles.push(rel);
      const dir = path.dirname(df);
      const hasIgnore = ignoreByDir.has(dir) || ignoreByDir.has(rootDir);
      const ignoreContent = ignoreByDir.get(dir) ?? ignoreByDir.get(rootDir) ?? null;
      const res = scanDockerfileContent(content, rel, { dockerignoreContent: ignoreContent, hasDockerignore: hasIgnore });
      findings.push(...res.findings);
      baseImages.push(...res.baseImages);
    } catch { /* ignore unreadable Dockerfile */ }
  }

  for (const cf of composeFiles) {
    try {
      const content = fs.readFileSync(cf, 'utf8');
      const rel = toPosixRel(rootDir, cf);
      scannedFiles.push(rel);
      findings.push(...scanComposeContent(content, rel));
    } catch { /* ignore unreadable compose file */ }
  }

  return {
    findings,
    baseImages,
    scannedFiles,
    dockerfiles: dockerfiles.map(f => toPosixRel(rootDir, f)),
    composeFiles: composeFiles.map(f => toPosixRel(rootDir, f))
  };
}

module.exports = {
  findContainerFiles,
  parseDockerfileInstructions,
  parseFromInstruction,
  scanDockerfileContent,
  scanComposeContent,
  scanContainerConfigs,
  buildContainerFinding,
  isSensitiveSecretAssignment
};
