// test/unit/step44-final-audit-polish.test.js
// Verifies final local hardening items from the 5-document audit:
// - protect.redactSensitiveString covers AWS keys, Basic auth, gho_*, and inline key=value secrets
// - setup --status validates the configured MCP entry (flags unpinned/wrong-root entries)
// - ecosystems.analyzeEcosystems forwards vulnerableSymbols from OSV ecosystem_specific imports

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('Step 44: Final Audit Polish', () => {
  it('protect.redactSensitiveString redacts AWS keys, Basic auth, gho_* tokens, and inline key=value secrets', () => {
    const { redactSensitiveString } = require(path.join(ROOT, 'src/features/protect'));
    const out = redactSensitiveString(
      'Authorization: Basic dXNlcjpwYXNz AKIAIOSFODNN7EXAMPLE gho_1234567890abcdef password=topsecret token=xyz987'
    );
    assert.ok(!out.includes('dXNlcjpwYXNz'), 'Basic auth secret must be redacted');
    assert.ok(!out.includes('AKIAIOSFODNN7EXAMPLE'), 'AWS access key must be redacted');
    assert.ok(!out.includes('gho_1234567890abcdef'), 'gho_ token must be redacted');
    assert.ok(!out.includes('topsecret'), 'inline password= must be redacted');
    assert.ok(!out.includes('xyz987'), 'inline token= must be redacted');
  });

  it('setup statusOnly validates configured MCP entries and fails on unpinned/mismatched root config', async () => {
    const { runSetup } = require(path.join(ROOT, 'src/features/setup'));
    const proj = makeTempDir('dc-s44-setup-');
    try {
      fs.mkdirSync(path.join(proj, '.cursor'), { recursive: true });
      fs.writeFileSync(path.join(proj, '.cursor', 'mcp.json'), JSON.stringify({
        mcpServers: {
          devcompass: {
            command: 'npx',
            args: ['-y', 'devcompass@latest', 'mcp', '--allowed-root', '/nonexistent-root-s44']
          }
        }
      }));
      const res = await runSetup(null, { projectPath: proj, statusOnly: true, silent: true });
      assert.equal(res.handshake.ok, false);
      assert.equal(res.handshake.configuredCommand.ok, false);
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
    }
  });

  it('ecosystems.analyzeEcosystems propagates vulnerableSymbols onto polyglot security issue metadata', async () => {
    const { analyzeEcosystems } = require(path.join(ROOT, 'src/features/ecosystems'));
    const proj = makeTempDir('dc-s44-eco-');
    try {
      fs.writeFileSync(path.join(proj, 'requirements.txt'), 'PyYAML==5.3.1\n');
      const res = await analyzeEcosystems(proj, {
        langs: 'python',
        useCache: false,
        osvClient: {
          batchQuery: async (targets) => targets.map(t => ({
            package: t.name,
            version: t.version,
            vulnerabilities: [{
              id: 'GHSA-poly-sym-1',
              severity: 'HIGH',
              summary: 'Unsafe yaml load',
              affected: [{
                ecosystem_specific: {
                  imports: [{ path: 'yaml', symbols: ['load', 'unsafe_load'] }]
                }
              }]
            }]
          }))
        }
      });
      const vuln = (res.findings || res.issues || []).find(i => i.type === 'security');
      assert.ok(vuln, 'expected polyglot security issue');
      assert.deepEqual(vuln.metadata.vulnerableSymbols, ['load', 'unsafe_load']);
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
    }
  });
});
