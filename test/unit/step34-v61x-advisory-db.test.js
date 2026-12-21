// test/unit/step34-v61x-advisory-db.test.js
// Work Package E: Direct GitHub Advisory Database Index (`snapshot-store`, `range-matcher`,
// `github-advisory.provider`, CC BY 4.0 attribution, transactional generation swaps,
// shadow comparison parity, and offline replacement of runtime `npm audit`).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '../..');
const BIN = path.join(ROOT, 'bin', 'devcompass.js');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeUstarBlock(name, contentBuf) {
  const hdr = Buffer.alloc(512, 0);
  hdr.write(name, 0, Math.min(99, name.length), 'utf8');
  hdr.write('0000644\0', 100, 8, 'ascii');
  hdr.write('0000000\0', 108, 8, 'ascii');
  hdr.write('0000000\0', 116, 8, 'ascii');
  hdr.write(contentBuf.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
  hdr.write('00000000000\0', 136, 12, 'ascii');
  hdr.fill(0x20, 148, 156);
  hdr.write('0', 156, 1, 'ascii');
  hdr.write('ustar\0', 257, 6, 'ascii');
  hdr.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += hdr[i];
  hdr.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  const pad = contentBuf.length % 512 === 0 ? Buffer.alloc(0) : Buffer.alloc(512 - (contentBuf.length % 512), 0);
  return Buffer.concat([hdr, contentBuf, pad]);
}

describe('Step 34 (v6.1.x): Direct GitHub Advisory Database Provider', () => {
  it('range-matcher accurately evaluates OSV intervals, last_known_affected_version_range, PEP 440 PyPI, Go, and withdrawn advisories', () => {
    const {
      evaluateAffectedEntry,
      normalizePackageNameForEcosystem
    } = require(path.join(ROOT, 'src/features/cve/range-matcher'));

    assert.equal(normalizePackageNameForEcosystem('Django_Rest.Framework', 'PyPI'), 'django-rest-framework');
    assert.equal(normalizePackageNameForEcosystem('@Scope/Pkg', 'npm'), '@scope/pkg');

    // Multi-interval OSV events with fixed + last_affected + prerelease order
    const multiAffected = {
      ecosystem: 'npm',
      ranges: [{
        type: 'SEMVER',
        events: [
          { introduced: '1.0.0' },
          { fixed: '1.2.0' },
          { introduced: '2.0.0' },
          { last_affected: '2.3.5' }
        ]
      }]
    };
    assert.equal(evaluateAffectedEntry({ version: '1.0.0-beta.1', affected: multiAffected }).matched, false);
    assert.equal(evaluateAffectedEntry({ version: '1.1.9', affected: multiAffected }).matched, true);
    assert.equal(evaluateAffectedEntry({ version: '1.2.0', affected: multiAffected }).matched, false);
    assert.equal(evaluateAffectedEntry({ version: '2.3.5', affected: multiAffected }).matched, true);
    assert.equal(evaluateAffectedEntry({ version: '2.3.6', affected: multiAffected }).matched, false);

    // GitHub last_known_affected_version_range fallback without fixed event
    const lastKnown = {
      ecosystem: 'npm',
      database_specific: { last_known_affected_version_range: '>= 3.0.0, <= 3.1.4' }
    };
    assert.equal(evaluateAffectedEntry({ version: '3.1.4', affected: lastKnown }).matched, true);
    assert.equal(evaluateAffectedEntry({ version: '3.1.5', affected: lastKnown }).matched, false);

    // PEP 440 PyPI matching + Go v-prefix
    const pypiAffected = {
      ecosystem: 'PyPI',
      ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '2.0.0' }, { fixed: '2.2.0rc1' }] }]
    };
    assert.equal(evaluateAffectedEntry({ version: '2.1.0', ecosystem: 'PyPI', affected: pypiAffected }).matched, true);
    assert.equal(evaluateAffectedEntry({ version: '2.2.0', ecosystem: 'PyPI', affected: pypiAffected }).matched, false);

    const goAffected = {
      ecosystem: 'Go',
      ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: 'v1.9.2' }] }]
    };
    assert.equal(evaluateAffectedEntry({ version: 'v1.9.1', ecosystem: 'Go', affected: goAffected }).matched, true);
    assert.equal(evaluateAffectedEntry({ version: 'v1.9.2', ecosystem: 'Go', affected: goAffected }).matched, false);

    // Withdrawn advisory never matches
    assert.equal(
      evaluateAffectedEntry({
        version: '1.1.0',
        affected: multiAffected,
        advisory: { withdrawn: '2026-01-10T00:00:00Z' }
      }).matched,
      false
    );
  });

  it('snapshot-store & github-advisory.provider handle tar.gz sync, CC BY 4.0 attribution, atomic generation rollback, and retire npm audit', async () => {
    const tmpHome = makeTempDir('devcompass-advdb-home-');
    const projDir = makeTempDir('devcompass-advdb-proj-');
    const prevHome = process.env.DEVCOMPASS_HOME;
    process.env.DEVCOMPASS_HOME = tmpHome;

    const snapshotStore = require(path.join(ROOT, 'src/features/cve/snapshot-store'));
    const provider = require(path.join(ROOT, 'src/features/cve/github-advisory.provider'));
    const dynamicSecurity = require(path.join(ROOT, 'src/features/quality/dynamic-security.service'));
    const { analyzeSupplyChain } = require(path.join(ROOT, 'src/features/security/supply-chain.analyzer'));
    const vulnerabilityChecker = require(path.join(ROOT, 'src/features/cve/vulnerability-checker'));

    try {
      snapshotStore.close();

      // Build gzipped tar snapshot with GitHub-reviewed OSV records (one active, one withdrawn)
      const advActive = {
        id: 'GHSA-1111-2222-3333',
        aliases: ['CVE-2026-9999'],
        summary: 'Prototype pollution in lodash demo advisory',
        severity: [{ type: 'CVSS_V3', score: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:N' }],
        database_specific: { severity: 'HIGH', cwe_ids: ['CWE-1321'] },
        affected: [{
          package: { ecosystem: 'npm', name: 'lodash' },
          ranges: [{ type: 'SEMVER', events: [{ introduced: '4.0.0' }, { fixed: '4.17.21' }] }],
          ecosystem_specific: { imports: [{ path: 'lodash/merge.js', functions: ['merge'] }] }
        }]
      };
      const advWithdrawn = {
        id: 'GHSA-9999-0000-1111',
        withdrawn: '2026-02-01T00:00:00Z',
        summary: 'Withdrawn false positive',
        affected: [{
          package: { ecosystem: 'npm', name: 'lodash' },
          ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }] }]
        }]
      };

      const tarData = Buffer.concat([
        makeUstarBlock('advisory-database-main/advisories/github-reviewed/2026/GHSA-1111-2222-3333/GHSA-1111-2222-3333.json', Buffer.from(JSON.stringify(advActive))),
        makeUstarBlock('advisory-database-main/advisories/github-reviewed/2026/GHSA-9999-0000-1111/GHSA-9999-0000-1111.json', Buffer.from(JSON.stringify(advWithdrawn))),
        Buffer.alloc(1024, 0)
      ]);
      const gzPath = path.join(projDir, 'ghsa-snapshot.tar.gz');
      fs.writeFileSync(gzPath, zlib.gzipSync(tarData));

      const gen1 = await provider.syncFromArchiveStream(fs.createReadStream(gzPath), { generationId: 'gen-1', etag: '"etag-v1"' });
      assert.equal(gen1.id, 'gen-1');
      assert.equal(gen1.license, 'CC-BY-4.0');
      assert.match(gen1.attribution, /GitHub Advisory Database.*CC BY 4\.0/i);
      assert.equal(gen1.advisory_count, 2);

      // Failed second generation must leave gen-1 intact (atomicity + rollback)
      assert.throws(() => provider.ingestOsvRecords([{ id: 'ok-1' }, { bad: true }], { generationId: 'gen-bad' }), /missing id/);
      assert.throws(() => snapshotStore.ingestGeneration({ generationId: 'gen-bad-sql', advisories: [{ id: 'ok-2' }, {}] }), /missing required id/);
      assert.equal(snapshotStore.getActiveGeneration().id, 'gen-1');

      // Query & match cache
      const q1 = provider.queryPackage('lodash', '4.17.20', 'npm');
      assert.equal(q1.vulnerabilities.length, 1);
      assert.equal(q1.vulnerabilities[0].id, 'GHSA-1111-2222-3333');
      assert.deepEqual(q1.vulnerabilities[0].fixedVersions, ['4.17.21']);
      assert.deepEqual(q1.vulnerabilities[0].vulnerableImports.symbols, ['merge']);
      assert.equal(provider.queryPackage('lodash', '4.17.21', 'npm').vulnerabilities.length, 0);

      // Cascade delete verification on DB swap
      const gen2 = provider.ingestOsvRecords([advActive], { generationId: 'gen-2' });
      assert.equal(gen2.id, 'gen-2');
      const db = snapshotStore.getDb();
      assert.equal(db.prepare('SELECT COUNT(*) as c FROM advisory WHERE generation_id = ?').get('gen-1').c, 0);
      assert.equal(db.prepare('SELECT COUNT(*) as c FROM generation').get().c, 1);

      // Supply-chain analyzer + vulnerability checker serve directly offline from snapshot DB without invoking runNpmAudit
      const origRunNpmAudit = dynamicSecurity.runNpmAudit;
      let npmAuditCalled = false;
      dynamicSecurity.runNpmAudit = async () => {
        npmAuditCalled = true;
        throw new Error('runNpmAudit must not run when GitHub Advisory snapshot is active');
      };
      try {
        const scRes = await analyzeSupplyChain(projDir, { lodash: '4.17.20' }, {
          registryData: new Map(),
          includeLocal: false
        });
        assert.equal(npmAuditCalled, false);
        assert.ok(scRes.warnings.some(w => w.type === 'vulnerability' && w.advisoryId === 'GHSA-1111-2222-3333'));
      } finally {
        dynamicSecurity.runNpmAudit = origRunNpmAudit;
      }

      const vcRes = await vulnerabilityChecker.checkProject(projDir, { dependencies: { lodash: '4.17.20' } }, {
        offline: true,
        useCache: false,
        targetPackages: [{ name: 'lodash', version: '4.17.20' }]
      });
      assert.equal(vcRes.vulnerabilities.length, 1);
      assert.equal(vcRes.vulnerabilities[0].source, 'GitHubAdvisoryDB');

      // Shadow comparison harness
      const shadow = provider.compareWithNpmAudit(
        [{ package: 'lodash' }],
        [{ package: 'lodash' }]
      );
      assert.equal(shadow.parity, true);
      assert.equal(shadow.matched, 1);

      // CLI `devcompass cve status --json`
      const statusCli = spawnSync(process.execPath, [BIN, 'cve', 'status', '--json'], {
        encoding: 'utf8',
        env: { ...process.env, HOME: tmpHome, DEVCOMPASS_HOME: tmpHome, NO_COLOR: '1' }
      });
      assert.equal(statusCli.status, 0, statusCli.stderr);
      const parsedStatus = JSON.parse(statusCli.stdout);
      assert.equal(parsedStatus.available, true);
      assert.equal(parsedStatus.license, 'CC-BY-4.0');
    } finally {
      snapshotStore.close();
      try { require(path.join(ROOT, 'src/features/cve/database')).close(); } catch { /* ignore */ }
      try { require(path.join(ROOT, 'src/features/history/history.database')).close(); } catch { /* ignore */ }
      if (prevHome === undefined) delete process.env.DEVCOMPASS_HOME;
      else process.env.DEVCOMPASS_HOME = prevHome;
      for (const dir of [tmpHome, projDir]) {
        try {
          fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        } catch (err) {
          if (err?.code !== 'EPERM' && err?.code !== 'EBUSY') throw err;
        }
      }
    }
  });
});
