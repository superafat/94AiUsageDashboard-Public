import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { BACKGROUND_LABEL, buildLaunchAgentPlist, inspectBackgroundSync, installBackgroundSync } from './background';

describe('macOS background sync', () => {
  it('builds a five-minute LaunchAgent without embedding credentials', () => {
    const plist = buildLaunchAgentPlist({
      nodePath: '/opt/node/bin/node',
      agentDir: '/repo/apps/agent',
      rootDir: '/repo',
    });
    expect(plist).toContain(BACKGROUND_LABEL);
    expect(plist).toContain('<integer>300</integer>');
    expect(plist).toContain('--env-file-if-exists=../../.env.local');
    expect(plist).toContain('<string>sync</string>');
    expect(plist).toContain('/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin:/opt/homebrew/bin');
    // OpenUsage 0.8+ ships its CLI inside the app bundle; a /usr/local/bin symlink is not guaranteed.
    expect(plist).toContain(':/Applications/OpenUsage.app/Contents/Helpers</string>');
    expect(plist).not.toMatch(/refresh.?token|api.?key|service.?account/i);
  });

  it('installs and bootstraps a per-user LaunchAgent', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), '94ai-bg-'));
    const calls: string[][] = [];
    const result = await installBackgroundSync({
      homeDir: home,
      nodePath: '/opt/node/bin/node',
      agentDir: '/repo/apps/agent',
      rootDir: '/repo',
      uid: 501,
      nodeVersion: '22.23.1',
      run: async (args) => {
        calls.push(args);
        if (args[0] === 'print') throw new Error('launchctl_service_not_loaded');
        return '';
      },
    });
    expect(result.plistPath).toContain('Library/LaunchAgents');
    expect(await readFile(result.plistPath, 'utf8')).toContain('<key>RunAtLoad</key>');
    expect(calls.map(([verb]) => verb)).toEqual(['print', 'print-disabled', 'enable', 'bootstrap']);
  });

  it('rejects a non-Node-22 installer so LaunchAgent cannot pin an unsupported runtime', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), '94ai-bg-version-'));
    await expect(installBackgroundSync({
      homeDir: home,
      nodePath: '/opt/node26/bin/node',
      nodeVersion: '26.8.1',
      agentDir: '/repo/apps/agent',
      rootDir: '/repo',
      uid: 501,
      run: async () => undefined,
    })).rejects.toThrow(/Node\.js 22/);
  });


  it('rejects an existing plist symlink before changing the file or launchd', async () => {
    const homeDir = await mkdtemp(path.join(os.tmpdir(), '94ai-bg-link-'));
    try {
      const directory = path.join(homeDir, 'Library', 'LaunchAgents');
      const target = path.join(homeDir, 'unrelated-file');
      await mkdir(directory, { recursive: true });
      await writeFile(target, 'preserve this file');
      await symlink(target, path.join(directory, `${BACKGROUND_LABEL}.plist`));
      const calls: string[][] = [];
      await expect(installBackgroundSync({
        homeDir, agentDir: '/repo/apps/agent', rootDir: '/repo',
        nodeVersion: '22.23.5', uid: 501, run: async (args) => { calls.push(args); },
      })).rejects.toThrow('background_plist_not_regular');
      expect(await readFile(target, 'utf8')).toBe('preserve this file');
      expect(calls).toHaveLength(0);
    } finally {
      await rm(homeDir, { recursive: true, force: true });
    }
  });

  it('restores the previous plist and registered job when replacement bootstrap fails', async () => {
    const homeDir = await mkdtemp(path.join(os.tmpdir(), '94ai-bg-rollback-'));
    try {
      const directory = path.join(homeDir, 'Library', 'LaunchAgents');
      const file = path.join(directory, `${BACKGROUND_LABEL}.plist`);
      await mkdir(directory, { recursive: true });
      await writeFile(file, 'previous configuration', { mode: 0o600 });
      const calls: string[] = [];
      let bootstrapAttempts = 0;
      await expect(installBackgroundSync({
        homeDir, agentDir: '/repo/apps/agent', rootDir: '/repo', nodeVersion: '22.23.5', uid: 501,
        run: async ([verb]) => {
          calls.push(verb!);
          if (verb === 'print') return `path = ${file}`;
          if (verb === 'print-disabled') return `"${BACKGROUND_LABEL}" => enabled`;
          if (verb === 'bootstrap' && ++bootstrapAttempts === 1) throw new Error('launchctl_failed_bootstrap');
          if (verb === 'bootstrap') expect(await readFile(file, 'utf8')).toBe('previous configuration');
          return '';
        },
      })).rejects.toThrow('launchctl_failed_bootstrap');
      expect(await readFile(file, 'utf8')).toBe('previous configuration');
      expect(calls).toEqual(['print', 'print-disabled', 'bootout', 'enable', 'bootstrap', 'print', 'bootout', 'bootstrap']);
    } finally {
      await rm(homeDir, { recursive: true, force: true });
    }
  });


  it('removes a failed first-install file and restores the disabled state when no job loaded', async () => {
    const homeDir = await mkdtemp(path.join(os.tmpdir(), '94ai-bg-first-install-'));
    try {
      const file = path.join(homeDir, 'Library', 'LaunchAgents', `${BACKGROUND_LABEL}.plist`);
      const calls: string[] = [];
      await expect(installBackgroundSync({
        homeDir, agentDir: '/repo/apps/agent', rootDir: '/repo', nodeVersion: '22.23.5', uid: 501,
        run: async ([verb]) => {
          calls.push(verb!);
          if (verb === 'print') throw new Error('launchctl_service_not_loaded');
          if (verb === 'print-disabled') return `"${BACKGROUND_LABEL}" => disabled`;
          if (verb === 'bootstrap') throw new Error('launchctl_failed_bootstrap');
          if (verb === 'bootout') throw new Error('must not unload an absent job');
          return '';
        },
      })).rejects.toThrow('launchctl_failed_bootstrap');
      await expect(readFile(file)).rejects.toHaveProperty('code', 'ENOENT');
      expect(calls).toEqual(['print', 'print-disabled', 'enable', 'bootstrap', 'print', 'disable']);
    } finally {
      await rm(homeDir, { recursive: true, force: true });
    }
  });


  it('restores the previous on-disk configuration even if launchd cannot confirm rollback', async () => {
    const homeDir = await mkdtemp(path.join(os.tmpdir(), '94ai-bg-rollback-probe-'));
    try {
      const directory = path.join(homeDir, 'Library', 'LaunchAgents');
      const file = path.join(directory, `${BACKGROUND_LABEL}.plist`);
      await mkdir(directory, { recursive: true });
      await writeFile(file, 'previous configuration');
      let printAttempts = 0;
      await expect(installBackgroundSync({
        homeDir, agentDir: '/repo/apps/agent', rootDir: '/repo', nodeVersion: '22.23.5', uid: 501,
        run: async ([verb]) => {
          if (verb === 'print' && ++printAttempts === 1) return `path = ${file}`;
          if (verb === 'print' || verb === 'bootstrap') throw new Error('launchctl unavailable');
          return '';
        },
      })).rejects.toThrow('background_install_rollback_failed');
      expect(await readFile(file, 'utf8')).toBe('previous configuration');
    } finally {
      await rm(homeDir, { recursive: true, force: true });
    }
  });

});

describe('loaded LaunchAgent health', () => {
  const arguments_ = ['/opt/node/bin/node', '--env-file-if-exists=../../.env.local', '--import', 'tsx', 'src/cli.ts', 'sync'];
  const directory = '/repo/apps/agent';
  const normal = `state = not running
program = ${arguments_[0]}
arguments = {
  ${arguments_.join('\n  ')}
}
working directory = ${directory}
default environment = {
  PATH => /usr/bin:/bin
}
environment = {
  PATH => /usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin:/opt/homebrew/bin
}
last exit code = 0
job state = exited`;

  async function probe(options: { output?: string; disabled?: string; accessible?: (file: string) => Promise<void> } = {}) {
    return inspectBackgroundSync('/test/home', {
      uid: 501,
      inspect: async (command, [verb]) => {
        if (command === '/usr/bin/plutil') return JSON.stringify({
          Label: BACKGROUND_LABEL,
          ProgramArguments: arguments_,
          WorkingDirectory: directory,
        });
        if (verb === 'print-disabled') return options.disabled ?? `"${BACKGROUND_LABEL}" => enabled`;
        if (options.output === '') throw new Error('service not loaded');
        return options.output ?? normal;
      },
      accessible: options.accessible ?? (async () => undefined),
    });
  }

  it('recognizes idle after success and distinguishes an unloaded or disabled service', async () => {
    expect(await probe()).toEqual({ ready: true, code: 'background_ready' });
    expect(await probe({ output: '' })).toEqual({ ready: false, code: 'background_not_loaded' });
    expect(await probe({ disabled: `"${BACKGROUND_LABEL}" => disabled` })).toEqual({ ready: false, code: 'background_disabled' });
  });

  it('separates a missing target, outdated PATH, and last sync failure', async () => {
    expect(await probe({ accessible: async (file) => {
      if (file.endsWith('/src/cli.ts')) throw new Error('missing file');
    } })).toEqual({ ready: false, code: 'background_entry_missing' });
    expect(await probe({ output: normal.replace(':/usr/local/bin:/opt/homebrew/bin', '') })).toEqual({ ready: false, code: 'background_cli_path_missing' });
    expect(await probe({ output: normal.replace('last exit code = 0', 'last exit code = 1') })).toEqual({ ready: false, code: 'background_last_exit_failed' });
  });

  it('recognizes an initial run and rejects a differently registered command', async () => {
    expect(await probe({ output: normal.replace('state = not running', 'state = running').replace('last exit code = 0', '') }))
      .toEqual({ ready: true, code: 'background_ready' });
    expect(await probe({ output: normal.replace('src/cli.ts', 'retired/cli.ts') }))
      .toEqual({ ready: false, code: 'background_registration_mismatch' });
  });
});
