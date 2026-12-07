import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scanTurn0Preflight, MCP_TOKENS_PER_SERVER_HEURISTIC } from '../src/engine/preflight.mjs';

test('scanTurn0Preflight audits instructions, skills, and MCP servers without leaking any secrets and honors --no-home', async () => {
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ctx-preflight-'));
  const fakeHome = path.join(tmp, 'home');
  const repoDir = path.join(tmp, 'repo');

  try {
    await fs.promises.mkdir(path.join(repoDir, '.git'), { recursive: true });
    await fs.promises.mkdir(path.join(repoDir, '.claude', 'rules'), { recursive: true });
    await fs.promises.mkdir(path.join(repoDir, '.claude', 'skills', 'deploy-check'), { recursive: true });
    await fs.promises.mkdir(path.join(fakeHome, '.claude', 'skills', 'global-lint'), { recursive: true });
    await fs.promises.mkdir(path.join(fakeHome, '.codex'), { recursive: true });

    // Project instructions
    await fs.promises.writeFile(
      path.join(repoDir, 'CLAUDE.md'),
      '# Repo Instructions\n' + 'Always run strict verification before commit.\n'.repeat(120),
      'utf8'
    );
    await fs.promises.writeFile(
      path.join(repoDir, 'AGENTS.md'),
      '# Agents Guide\nKeep diffs modular and test all edge cases.\n'.repeat(30),
      'utf8'
    );
    await fs.promises.writeFile(
      path.join(repoDir, '.claude', 'rules', 'security.md'),
      '# Security Rule\nNever commit credentials.\n',
      'utf8'
    );

    // Project skill
    await fs.promises.writeFile(
      path.join(repoDir, '.claude', 'skills', 'deploy-check', 'SKILL.md'),
      `---\nname: deploy-check\ndescription: Verify release readiness and rollback plan\n---\n\n${'Detailed playbook line.\n'.repeat(200)}`,
      'utf8'
    );

    // Project .mcp.json containing realistic fake secrets that MUST NEVER appear in output
    const fakeSecrets = [
      'sk-ant-api03-SUPERSECRETKEY9999888877776666',
      'ghp_FAKEGITHUBTOKEN1234567890ABCDEFGHIJ',
      'Bearer super_secret_header_value_xyz123',
      'my-secret-codex-bearer-token-999888'
    ];
    await fs.promises.writeFile(
      path.join(repoDir, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          github: {
            command: 'npx',
            args: ['-y', '@modelcontextprotocol/server-github', '--token', fakeSecrets[1]],
            env: { GITHUB_PERSONAL_ACCESS_TOKEN: fakeSecrets[1], ANTHROPIC_API_KEY: fakeSecrets[0] }
          },
          internalApi: {
            url: 'https://mcp.internal.example/sse',
            headers: { Authorization: fakeSecrets[2] }
          },
          disabledServer: {
            command: 'node',
            disabled: true
          }
        }
      }, null, 2),
      'utf8'
    );

    // Home instructions, home skill, and home ~/.codex/config.toml with bearer token
    await fs.promises.writeFile(
      path.join(fakeHome, '.claude', 'CLAUDE.md'),
      '# Global User Rules\nPrefer concise answers.\n'.repeat(40),
      'utf8'
    );
    await fs.promises.writeFile(
      path.join(fakeHome, '.claude', 'skills', 'global-lint', 'SKILL.md'),
      '---\nname: global-lint\ndescription: Lint workspace files\n---\nBody text.\n',
      'utf8'
    );
    await fs.promises.writeFile(
      path.join(fakeHome, '.codex', 'config.toml'),
      [
        '[mcp_servers.codex_docs]',
        'url = "https://docs.example.test/mcp"',
        `bearer_token = "${fakeSecrets[3]}"`,
        '',
        '[mcp_servers.codex_docs.env]',
        `API_KEY = "${fakeSecrets[0]}"`,
        '',
        '[mcp_servers.disabled_toml]',
        'command = "echo"',
        'enabled = false'
      ].join('\n'),
      'utf8'
    );

    // 1. Full scan with fakeHome
    const full = scanTurn0Preflight(repoDir, { includeHome: true, homeDir: fakeHome });
    assert.equal(full.includeHome, true);
    assert.equal(full.totals.instructionFilesCount, 4); // CLAUDE.md, AGENTS.md, security.md, ~/.claude/CLAUDE.md
    assert.equal(full.totals.skillsCount, 2); // deploy-check + global-lint
    assert.equal(full.totals.mcpServersCount, 3); // github, internalApi, codex_docs (disabled ones skipped)
    assert.equal(full.totals.mcpEstimatedTokens, 3 * MCP_TOKENS_PER_SERVER_HEURISTIC);
    assert.ok(full.totals.skillsFullBodyTokens > full.totals.skillsPreloadTokens, 'fullBodyTokens should exceed Turn-0 preloadTokens');

    const githubMcp = full.categories.mcp.find((m) => m.serverName === 'github');
    assert.equal(githubMcp.transport, 'stdio');
    const codexMcp = full.categories.mcp.find((m) => m.serverName === 'codex_docs');
    assert.equal(codexMcp.transport, 'http/sse');

    // Zero credential leakage in serialized output
    const serialized = JSON.stringify(full);
    for (const secret of fakeSecrets) {
      assert.equal(serialized.includes(secret), false, `secret must NEVER leak into preflight output: ${secret}`);
    }
    assert.equal(serialized.includes('GITHUB_PERSONAL_ACCESS_TOKEN'), false);
    assert.equal(serialized.includes('bearer_token'), false);

    // 2. Strict --no-home isolation
    const projectOnly = scanTurn0Preflight(repoDir, { includeHome: false, homeDir: fakeHome });
    assert.equal(projectOnly.includeHome, false);
    assert.equal(projectOnly.totals.instructionFilesCount, 3);
    assert.equal(projectOnly.totals.skillsCount, 1);
    assert.equal(projectOnly.totals.mcpServersCount, 2);
    assert.ok(projectOnly.categories.instructions.every((i) => i.scope === 'project'));
    assert.ok(projectOnly.categories.skills.every((s) => s.scope === 'project'));
    assert.ok(projectOnly.categories.mcp.every((m) => m.scope === 'project'));
    assert.deepEqual(projectOnly.warnings, []);
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true });
  }
});

test('scanTurn0Preflight parses >2 MiB ~/.claude.json without truncating trailing mcpServers and emits explicit warnings on malformed or over-cap configs', async () => {
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ctx-preflight-large-'));
  const fakeHome = path.join(tmp, 'home');
  const repoDir = path.join(tmp, 'repo');

  try {
    await fs.promises.mkdir(path.join(repoDir, '.git'), { recursive: true });
    await fs.promises.mkdir(fakeHome, { recursive: true });

    // 1. Construct a >2.3 MiB ~/.claude.json with heavy history before trailing mcpServers
    const longServerName = 'very-long-mcp-server-' + 'x'.repeat(160);
    const bigClaudeJson = {
      historyPadding: 'a'.repeat(2_400_000),
      mcpServers: {
        trailing_server: {
          command: 'npx',
          env: { SECRET_TOKEN: 'sk-ant-api03-SHOULDNEVERLEAK999988887777' }
        },
        [longServerName]: {
          url: 'https://long.example.test/mcp'
        }
      }
    };
    const claudeJsonPath = path.join(fakeHome, '.claude.json');
    await fs.promises.writeFile(claudeJsonPath, JSON.stringify(bigClaudeJson), 'utf8');
    const st = await fs.promises.stat(claudeJsonPath);
    assert.ok(st.size > 2 * 1024 * 1024, 'fixture ~/.claude.json must exceed 2 MiB');

    // Default 32 MiB cap for ~/.claude.json parses trailing mcpServers cleanly with zero warnings
    const okRes = scanTurn0Preflight(repoDir, { includeHome: true, homeDir: fakeHome });
    assert.equal(okRes.totals.mcpServersCount, 2);
    assert.ok(okRes.categories.mcp.some((m) => m.serverName === 'trailing_server' && m.transport === 'stdio'));
    const truncatedNameSrv = okRes.categories.mcp.find((m) => m.serverName.startsWith('very-long-mcp-server-'));
    assert.ok(truncatedNameSrv);
    assert.equal(truncatedNameSrv.serverName.length, 120, 'MCP serverName must be capped at 120 chars');
    assert.deepEqual(okRes.warnings, []);
    assert.equal(JSON.stringify(okRes).includes('SHOULDNEVERLEAK'), false);

    // 2. When ~/.claude.json exceeds configured cap, emit explicit `truncated` warning (never silent 0)
    const cappedRes = scanTurn0Preflight(repoDir, {
      includeHome: true,
      homeDir: fakeHome,
      maxClaudeJsonBytes: 1024 * 1024
    });
    assert.equal(cappedRes.totals.mcpServersCount, 0);
    assert.equal(cappedRes.warnings.length, 1);
    assert.equal(cappedRes.warnings[0].code, 'truncated');
    assert.equal(cappedRes.warnings[0].path, '~/.claude.json');

    // 3. Malformed JSON config emits explicit `parse_failed` warning with display path
    await fs.promises.writeFile(path.join(repoDir, '.mcp.json'), '{ "mcpServers": [ broken json', 'utf8');
    const brokenRes = scanTurn0Preflight(repoDir, { includeHome: false, homeDir: fakeHome });
    assert.equal(brokenRes.warnings.length, 1);
    assert.equal(brokenRes.warnings[0].code, 'parse_failed');
    assert.equal(brokenRes.warnings[0].path, '.mcp.json');
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true });
  }
});
