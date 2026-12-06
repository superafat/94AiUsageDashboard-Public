import { access, lstat, mkdir, open, rename, rm, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { promisify } from 'node:util';
import lockfile from 'proper-lockfile';

export const BACKGROUND_LABEL = 'com.94ai.usage-dashboard.sync';
export const BACKGROUND_INTERVAL_SECONDS = 300;
const CLI_BIN_DIRECTORIES = ['/usr/local/bin', '/opt/homebrew/bin', '/Applications/OpenUsage.app/Contents/Helpers'];
const LAUNCH_AGENT_PATH = ['/usr/bin', '/bin', '/usr/sbin', '/sbin', ...CLI_BIN_DIRECTORIES].join(':');
const SYNC_ARGUMENTS = ['--env-file-if-exists=../../.env.local', '--import', 'tsx', 'src/cli.ts', 'sync'];

type LaunchctlRunner = (args: string[]) => Promise<string | void>;
const execFileAsync = promisify(execFile);
const NOT_LOADED = 'launchctl_service_not_loaded';

function xml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function buildLaunchAgentPlist(input: { nodePath: string; agentDir: string; rootDir: string }): string {
  const args = [input.nodePath, ...SYNC_ARGUMENTS];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${BACKGROUND_LABEL}</string>
<key>ProgramArguments</key><array>${args.map((arg) => `<string>${xml(arg)}</string>`).join('')}</array>
<key>WorkingDirectory</key><string>${xml(input.agentDir)}</string>
<key>EnvironmentVariables</key><dict><key>PATH</key><string>${LAUNCH_AGENT_PATH}</string></dict>
<key>RunAtLoad</key><true/>
<key>StartInterval</key><integer>${BACKGROUND_INTERVAL_SECONDS}</integer>
<key>ProcessType</key><string>Background</string>
<key>ThrottleInterval</key><integer>60</integer>
</dict></plist>\n`;
}

async function runLaunchctl(args: string[]): Promise<string> {
  try {
    return (await execFileAsync('/bin/launchctl', args, { timeout: 5_000, maxBuffer: 65_536 })).stdout;
  } catch (error) {
    if ((error as { code?: unknown }).code === 113 && ['print', 'bootout'].includes(args[0] ?? '')) {
      throw new Error(NOT_LOADED);
    }
    throw new Error(`launchctl_failed_${args[0] ?? 'unknown'}`);
  }
}

function isServiceDisabled(status: string | void): boolean {
  return Boolean(status?.split('\n').some((line) => {
    const [label, value] = line.split('=>').map((part) => part.trim());
    return label === `"${BACKGROUND_LABEL}"` && (value === 'true' || value === 'disabled');
  }));
}

async function readExistingPlist(file: string): Promise<{ data: Buffer; mode: number } | undefined> {
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return undefined;
    if (code === 'ELOOP') throw new Error('background_plist_not_regular');
    throw new Error('background_plist_unreadable');
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 65_536) throw new Error('background_plist_not_regular');
    return { data: await handle.readFile(), mode: stat.mode & 0o777 };
  } finally {
    await handle.close();
  }
}

async function loadedPlist(run: LaunchctlRunner, service: string): Promise<string | undefined> {
  try { return (await run(['print', service])) ?? ''; }
  catch (error) {
    if (error instanceof Error && error.message === NOT_LOADED) return undefined;
    throw error;
  }
}

async function unloadIfPresent(run: LaunchctlRunner, service: string): Promise<void> {
  try { await run(['bootout', service]); }
  catch (error) {
    if (!(error instanceof Error) || error.message !== NOT_LOADED) throw error;
  }
}

async function replaceLaunchAgent(plistPath: string, contents: string, domain: string, run: LaunchctlRunner): Promise<void> {
  const directory = path.dirname(plistPath);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (!(await lstat(directory)).isDirectory()) throw new Error('background_plist_directory_invalid');
  const release = await lockfile.lock(plistPath, {
    realpath: false,
    retries: 0,
    onCompromised: () => { throw new Error('background_install_lock_lost'); },
  });
  const service = `${domain}/${BACKGROUND_LABEL}`;
  const temporary = `${plistPath}.${randomUUID()}.tmp`;
  try {
    const previous = await readExistingPlist(plistPath);
    const registered = await loadedPlist(run, service);
    const wasLoaded = registered !== undefined;
    if (wasLoaded && (!previous || /^\s*path = (.+)$/m.exec(registered)?.[1] !== plistPath)) {
      throw new Error('background_registration_mismatch');
    }
    const wasDisabled = isServiceDisabled(await run(['print-disabled', domain]));
    await writeFile(temporary, contents, { mode: 0o644, flag: 'wx' });

    let unloaded = false;
    let replaced = false;
    try {
      if (wasLoaded) {
        await unloadIfPresent(run, service);
        unloaded = true;
      }
      await rename(temporary, plistPath);
      replaced = true;
      await run(['enable', service]);
      // RunAtLoad already starts one sync; a forced kickstart would kill that first run.
      await run(['bootstrap', domain, plistPath]);
    } catch (error) {
      let rollbackFailed = false;
      const attemptRollback = async (operation: () => Promise<unknown>) => {
        try { await operation(); }
        catch { rollbackFailed = true; }
      };
      if (replaced) {
        // A failed bootstrap may leave a partial registration. Restore the file even if launchd
        // cannot be queried or unloaded, so next login can read the previous configuration.
        await attemptRollback(async () => {
          const afterFailure = await loadedPlist(run, service);
          if (afterFailure === undefined) return;
          if (/^\s*path = (.+)$/m.exec(afterFailure)?.[1] !== plistPath) {
            throw new Error('background_registration_mismatch');
          }
          await unloadIfPresent(run, service);
        });
        await attemptRollback(async () => {
          if (previous) {
            await writeFile(temporary, previous.data, { mode: previous.mode, flag: 'wx' });
            await rename(temporary, plistPath);
          } else {
            await unlink(plistPath);
          }
        });
      }
      if (unloaded && !rollbackFailed) await attemptRollback(() => run(['bootstrap', domain, plistPath]));
      if (replaced && wasDisabled) await attemptRollback(() => run(['disable', service]));
      if (rollbackFailed) throw new Error('background_install_rollback_failed');
      throw error;
    }
  } finally {
    try { await rm(temporary, { force: true }); }
    finally { await release(); }
  }
}

export async function installBackgroundSync(options: {
  homeDir?: string;
  nodePath?: string;
  nodeVersion?: string;
  agentDir: string;
  rootDir: string;
  uid?: number;
  run?: LaunchctlRunner;
}): Promise<{ plistPath: string }> {
  const nodeVersion = options.nodeVersion ?? process.versions.node;
  if (Number.parseInt(nodeVersion.split('.')[0] ?? '', 10) !== 22) {
    throw new Error(`background sync requires Node.js 22; current runtime is ${nodeVersion}`);
  }
  const homeDir = options.homeDir ?? os.homedir();
  const uid = options.uid ?? process.getuid?.();
  if (uid === undefined) throw new Error('background sync requires a user session');
  const plistPath = path.join(homeDir, 'Library', 'LaunchAgents', `${BACKGROUND_LABEL}.plist`);
  const nodePath = options.nodePath ?? process.execPath;
  if (!path.isAbsolute(nodePath) || !path.isAbsolute(options.agentDir)) throw new Error('background_target_invalid');
  if (!options.run) {
    try {
      await access(nodePath, constants.X_OK);
      await access(path.join(options.agentDir, 'src', 'cli.ts'), constants.R_OK);
    } catch {
      throw new Error('background_entry_missing');
    }
  }
  await replaceLaunchAgent(
    plistPath,
    buildLaunchAgentPlist({ nodePath, agentDir: options.agentDir, rootDir: options.rootDir }),
    `gui/${uid}`,
    options.run ?? runLaunchctl,
  );
  return { plistPath };
}

export async function uninstallBackgroundSync(options: { homeDir?: string; uid?: number; run?: LaunchctlRunner } = {}): Promise<void> {
  const homeDir = options.homeDir ?? os.homedir();
  const uid = options.uid ?? process.getuid?.();
  if (uid === undefined) throw new Error('background sync requires a user session');
  const plistPath = path.join(homeDir, 'Library', 'LaunchAgents', `${BACKGROUND_LABEL}.plist`);
  const run = options.run ?? runLaunchctl;
  await run(['bootout', `gui/${uid}`, plistPath]).catch(() => undefined);
  await unlink(plistPath).catch(() => undefined);
}

export type BackgroundSyncHealth =
  | { ready: true; code: 'background_ready' }
  | { ready: false; code: 'background_missing' | 'background_not_loaded' | 'background_disabled'
      | 'background_entry_missing' | 'background_cli_path_missing' | 'background_registration_mismatch'
      | 'background_last_exit_failed' | 'background_pending' | 'background_probe_unavailable' };

interface BackgroundProbeDependencies {
  uid: number | undefined;
  inspect: (command: string, args: string[]) => Promise<string>;
  accessible: (file: string, mode?: number) => Promise<void>;
}

const statusBlock = (status: string, header: string) => {
  const rows = status.split('\n').map((row) => row.trim());
  const start = rows.indexOf(`${header} = {`);
  const end = rows.indexOf('}', start + 1);
  return start >= 0 && end > start ? rows.slice(start + 1, end) : [];
};

const missing = (code: Extract<BackgroundSyncHealth, { ready: false }>['code']): BackgroundSyncHealth => ({ ready: false, code });

export async function inspectBackgroundSync(
  homeDir = os.homedir(),
  deps: BackgroundProbeDependencies = {
    uid: process.getuid?.(),
    inspect: async (command, args) => (await execFileAsync(command, args, { timeout: 5_000, maxBuffer: 65_536 })).stdout,
    accessible: access,
  },
): Promise<BackgroundSyncHealth> {
  if (deps.uid === undefined) return missing('background_probe_unavailable');
  const target = `gui/${deps.uid}`;
  const plistPath = path.join(homeDir, 'Library', 'LaunchAgents', `${BACKGROUND_LABEL}.plist`);
  try { await deps.accessible(plistPath, constants.R_OK); }
  catch { return missing('background_missing'); }

  let plist: { Label?: unknown; WorkingDirectory?: unknown; ProgramArguments?: unknown };
  let disabled: string;
  try {
    plist = JSON.parse(await deps.inspect('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plistPath]));
    disabled = await deps.inspect('/bin/launchctl', ['print-disabled', target]);
  } catch {
    return missing('background_probe_unavailable');
  }
  if (isServiceDisabled(disabled)) return missing('background_disabled');

  if (!plist || plist.Label !== BACKGROUND_LABEL || typeof plist.WorkingDirectory !== 'string'
    || !path.isAbsolute(plist.WorkingDirectory) || !Array.isArray(plist.ProgramArguments)) {
    return missing('background_registration_mismatch');
  }
  const [nodePath, ...arguments_] = plist.ProgramArguments as unknown[];
  if (typeof nodePath !== 'string' || !path.isAbsolute(nodePath)
    || arguments_.length !== SYNC_ARGUMENTS.length || !arguments_.every((arg, index) => arg === SYNC_ARGUMENTS[index])) {
    return missing('background_registration_mismatch');
  }
  try {
    await deps.accessible(nodePath, constants.X_OK);
    await deps.accessible(path.join(plist.WorkingDirectory, 'src', 'cli.ts'), constants.R_OK);
  } catch {
    return missing('background_entry_missing');
  }

  let status: string;
  try { status = await deps.inspect('/bin/launchctl', ['print', `${target}/${BACKGROUND_LABEL}`]); }
  catch { return missing('background_not_loaded'); }
  const registeredProgram = /^\s*program = (.+)$/m.exec(status)?.[1];
  const registeredDirectory = /^\s*working directory = (.+)$/m.exec(status)?.[1];
  const registeredArguments = statusBlock(status, 'arguments');
  if (registeredProgram !== nodePath || registeredDirectory !== plist.WorkingDirectory
    || registeredArguments.length !== plist.ProgramArguments.length
    || !registeredArguments.every((arg, index) => arg === (plist.ProgramArguments as string[])[index])) {
    return missing('background_registration_mismatch');
  }
  const environments = ['environment', 'inherited environment', 'default environment'];
  const loadedPath = environments.flatMap((name) => statusBlock(status, name))
    .find((row) => row.startsWith('PATH => '))?.slice('PATH => '.length).split(':') ?? [];
  if (!CLI_BIN_DIRECTORIES.some((dir) => loadedPath.includes(dir))) return missing('background_cli_path_missing');
  if (/^\s*state = running$/m.test(status)) return { ready: true, code: 'background_ready' };
  const lastExit = /^\s*last exit code = (-?\d+)$/m.exec(status)?.[1];
  if (lastExit === '0') return { ready: true, code: 'background_ready' };
  if (lastExit !== undefined || /job state = spawn failed|last terminating signal =/.test(status)) {
    return missing('background_last_exit_failed');
  }
  return missing('background_pending');
}

export async function backgroundSyncInstalled(homeDir = os.homedir()): Promise<boolean> {
  return (await inspectBackgroundSync(homeDir)).ready;
}
