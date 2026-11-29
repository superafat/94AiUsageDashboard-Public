import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REQUIRED_VENDOR = 'Eclipse Adoptium';

export const VENDOR_BASELINES = Object.freeze({
  [REQUIRED_VENDOR]: Object.freeze({
    17: Object.freeze({ version: Object.freeze([17, 0, 21, 1]), build: 2, label: '17.0.21.1+2' }),
    21: Object.freeze({ version: Object.freeze([21, 0, 13, 1]), build: 2, label: '21.0.13.1+2' }),
  }),
});

const REQUIRED_PROPERTIES = Object.freeze(['java.vendor', 'java.runtime.version', 'java.home']);
export const JAVA_PROBE_STRIPPED_ENV_VARS = Object.freeze([
  'JAVA_TOOL_OPTIONS',
  'JDK_JAVA_OPTIONS',
  '_JAVA_OPTIONS',
]);
const STRIPPED_PROBE_ENV_KEYS_UPPER = new Set(JAVA_PROBE_STRIPPED_ENV_VARS);
const MAX_VERSION_LENGTH = 128;
const MAX_VERSION_SEGMENTS = 4;
const GA_RUNTIME_VERSION_RE = /^([1-9][0-9]*(?:\.(?:0|[1-9][0-9]*)){0,3})\+([1-9][0-9]*)(?:-(LTS))?$/;
const SAFE_ERR_CODE_RE = /^[A-Z0-9_]+$/;
const JAVA_TIMEOUT_MS = 15_000;

export function parseExpectedMajor(input) {
  if (typeof input === 'number') {
    return Number.isInteger(input) && (input === 17 || input === 21) ? input : null;
  }
  if (typeof input === 'string') {
    if (input === '17') return 17;
    if (input === '21') return 21;
  }
  return null;
}

export function parseRuntimeVersion(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_VERSION_LENGTH) {
    return null;
  }

  const match = GA_RUNTIME_VERSION_RE.exec(raw);
  if (!match) {
    return null;
  }

  const [, versionPart, buildPart, ltsTag] = match;
  const rawSegments = versionPart.split('.');
  if (rawSegments.length < 1 || rawSegments.length > MAX_VERSION_SEGMENTS) {
    return null;
  }

  const segments = rawSegments.map((segment) => BigInt(segment));
  while (segments.length < MAX_VERSION_SEGMENTS) {
    segments.push(0n);
  }

  return {
    raw,
    majorBigInt: segments[0],
    segments,
    build: BigInt(buildPart),
    isLts: ltsTag === 'LTS',
  };
}

export function compareParsedVersionToBaseline(parsed, baseline) {
  for (let i = 0; i < MAX_VERSION_SEGMENTS; i += 1) {
    const actual = parsed.segments[i];
    const minimum = BigInt(baseline.version[i] ?? 0);
    if (actual !== minimum) {
      return actual > minimum ? 1 : -1;
    }
  }

  const minimumBuild = BigInt(baseline.build);
  if (parsed.build !== minimumBuild) {
    return parsed.build > minimumBuild ? 1 : -1;
  }

  return 0;
}

export function createJavaProbeEnv(env) {
  const probeEnv = {};
  if (!env || typeof env !== 'object') {
    return probeEnv;
  }

  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || STRIPPED_PROBE_ENV_KEYS_UPPER.has(key.toUpperCase())) {
      continue;
    }
    probeEnv[key] = value;
  }

  return probeEnv;
}

export function parseJavaProperties(output) {
  const properties = Object.create(null);
  const duplicates = [];

  if (typeof output !== 'string' || output.length === 0) {
    return { foundSection: false, sectionCount: 0, properties, duplicates };
  }

  const lines = output.split(/\r?\n|\r/);
  const sectionStarts = [];

  for (let i = 0; i < lines.length; i += 1) {
    if (/^Property settings:\s*$/.test(lines[i])) {
      sectionStarts.push(i);
    }
  }

  if (sectionStarts.length === 0) {
    return { foundSection: false, sectionCount: 0, properties, duplicates };
  }

  if (sectionStarts.length > 1) {
    return { foundSection: true, sectionCount: sectionStarts.length, properties, duplicates };
  }

  for (let i = sectionStarts[0] + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === '' || !/^[ \t]/.test(line)) {
      break;
    }

    const propMatch = /^ {4}([A-Za-z0-9._-]+) = (.*)$/.exec(line);
    if (!propMatch) {
      continue;
    }

    const [, key, value] = propMatch;
    if (Object.prototype.hasOwnProperty.call(properties, key)) {
      if (!duplicates.includes(key)) {
        duplicates.push(key);
      }
      continue;
    }
    properties[key] = value;
  }

  return { foundSection: true, sectionCount: 1, properties, duplicates };
}

function defaultRunJava(env) {
  return spawnSync('java', ['-XshowSettings:properties', '-version'], {
    encoding: 'utf8',
    env: createJavaProbeEnv(env),
    shell: false,
    timeout: JAVA_TIMEOUT_MS,
  });
}

function safeErrorCode(err) {
  if (err && typeof err.code === 'string' && SAFE_ERR_CODE_RE.test(err.code)) {
    return err.code;
  }
  return null;
}

function sanitizeOutputValue(value) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    return '(unavailable)';
  }
  let cleaned = '';
  let prevControl = false;
  for (let i = 0; i < value.length && cleaned.length < 200; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      if (!prevControl) {
        cleaned += ' ';
        prevControl = true;
      }
    } else {
      cleaned += value[i];
      prevControl = false;
    }
  }
  return cleaned;
}

function failResult(reason, vendor = null, runtimeVersion = null) {
  return {
    ok: false,
    vendor,
    runtimeVersion,
    reason,
  };
}

export function verifyJavaSecurity({
  expectedMajor,
  env = process.env,
  runJava = defaultRunJava,
  realpathSync = fs.realpathSync,
} = {}) {
  const major = parseExpectedMajor(expectedMajor);
  if (major === null) {
    return failResult('Invalid expected Java major version; supported majors are 17 and 21');
  }

  const envJavaHome = env && typeof env.JAVA_HOME === 'string' ? env.JAVA_HOME : '';
  if (envJavaHome.trim().length === 0) {
    return failResult('JAVA_HOME is not set');
  }

  const probeEnv = createJavaProbeEnv(env);

  let runResult;
  try {
    runResult = runJava(probeEnv);
  } catch (err) {
    const code = safeErrorCode(err);
    return failResult(code ? `Failed to start java from PATH (${code})` : 'Failed to start java from PATH');
  }

  if (!runResult || typeof runResult !== 'object') {
    return failResult('java runner returned an invalid result');
  }

  if (runResult.error) {
    const code = safeErrorCode(runResult.error);
    return failResult(code ? `Failed to start java from PATH (${code})` : 'Failed to start java from PATH');
  }

  if (runResult.signal) {
    return failResult(`java process terminated by signal ${String(runResult.signal)}`);
  }

  if (runResult.status !== 0) {
    return failResult(`java exited with non-zero status ${String(runResult.status)}`);
  }

  const parsedStderr = parseJavaProperties(typeof runResult.stderr === 'string' ? runResult.stderr : '');
  const parsedStdout = parseJavaProperties(typeof runResult.stdout === 'string' ? runResult.stdout : '');
  const totalSections = parsedStderr.sectionCount + parsedStdout.sectionCount;

  if (totalSections === 0) {
    return failResult('Java output did not include a Property settings section');
  }

  if (totalSections > 1) {
    return failResult('Ambiguous Java output: multiple Property settings sections detected');
  }

  const parsedProps = parsedStderr.sectionCount === 1 ? parsedStderr : parsedStdout;

  const duplicateRequired = REQUIRED_PROPERTIES.filter((key) => parsedProps.duplicates.includes(key));
  if (duplicateRequired.length > 0) {
    return failResult(`Duplicate required Java properties: ${duplicateRequired.join(', ')}`);
  }

  const vendor = parsedProps.properties['java.vendor'] ?? null;
  const runtimeVersion = parsedProps.properties['java.runtime.version'] ?? null;
  const javaHome = parsedProps.properties['java.home'] ?? null;

  const missingRequired = REQUIRED_PROPERTIES.filter((key) => {
    const value = parsedProps.properties[key];
    return typeof value !== 'string' || value.trim().length === 0;
  });
  if (missingRequired.length > 0) {
    return failResult(`Missing required Java properties: ${missingRequired.join(', ')}`, vendor, runtimeVersion);
  }

  let resolvedJavaHome;
  try {
    resolvedJavaHome = realpathSync(javaHome);
  } catch (err) {
    const code = safeErrorCode(err);
    return failResult(
      code ? `Failed to resolve realpath for java.home (${code})` : 'Failed to resolve realpath for java.home',
      vendor,
      runtimeVersion,
    );
  }

  let resolvedEnvJavaHome;
  try {
    resolvedEnvJavaHome = realpathSync(envJavaHome);
  } catch (err) {
    const code = safeErrorCode(err);
    return failResult(
      code ? `Failed to resolve realpath for JAVA_HOME (${code})` : 'Failed to resolve realpath for JAVA_HOME',
      vendor,
      runtimeVersion,
    );
  }

  if (typeof resolvedJavaHome !== 'string' || typeof resolvedEnvJavaHome !== 'string' || resolvedJavaHome !== resolvedEnvJavaHome) {
    return failResult('java.home realpath does not match JAVA_HOME realpath', vendor, runtimeVersion);
  }

  if (vendor !== REQUIRED_VENDOR) {
    return failResult(`Unsupported java.vendor; expected ${REQUIRED_VENDOR}`, vendor, runtimeVersion);
  }

  const vendorBaselines = VENDOR_BASELINES[vendor];
  const baseline = vendorBaselines ? vendorBaselines[major] : null;
  if (!baseline) {
    return failResult(`No security baseline configured for vendor and Java major ${major}`, vendor, runtimeVersion);
  }

  const parsedVersion = parseRuntimeVersion(runtimeVersion);
  if (!parsedVersion) {
    return failResult('Unsupported or non-GA java.runtime.version format', vendor, runtimeVersion);
  }

  if (parsedVersion.majorBigInt !== BigInt(major)) {
    return failResult(
      `Java major version mismatch (expected ${major}, got ${parsedVersion.majorBigInt.toString()})`,
      vendor,
      runtimeVersion,
    );
  }

  if (compareParsedVersionToBaseline(parsedVersion, baseline) < 0) {
    return failResult(
      `Java runtime version is below required ${REQUIRED_VENDOR} Java ${major} security baseline (>= ${baseline.label})`,
      vendor,
      runtimeVersion,
    );
  }

  return {
    ok: true,
    vendor,
    runtimeVersion,
    reason: `Meets ${REQUIRED_VENDOR} Java ${major} security baseline (>= ${baseline.label})`,
  };
}

export function formatVerificationReport(result) {
  const statusLine = result.ok ? 'Java security check PASSED' : 'Java security check FAILED';
  const vendorLine = `java.vendor: ${sanitizeOutputValue(result.vendor)}`;
  const versionLine = `java.runtime.version: ${sanitizeOutputValue(result.runtimeVersion)}`;
  const reasonLine = `reason: ${sanitizeOutputValue(result.reason)}`;
  return `${statusLine}\n${vendorLine}\n${versionLine}\n${reasonLine}`;
}

export function runCli(argv = process.argv.slice(2), options = {}) {
  const writeStdout = options.writeStdout ?? ((text) => process.stdout.write(`${text}\n`));
  const writeStderr = options.writeStderr ?? ((text) => process.stderr.write(`${text}\n`));

  let result;
  if (!Array.isArray(argv) || argv.length !== 1) {
    result = failResult('Usage error: provide exactly one Java major version (17 or 21)');
  } else {
    result = verifyJavaSecurity({
      expectedMajor: argv[0],
      env: options.env ?? process.env,
      runJava: options.runJava ?? defaultRunJava,
      realpathSync: options.realpathSync ?? fs.realpathSync,
    });
  }

  const report = formatVerificationReport(result);
  if (result.ok) {
    writeStdout(report);
    return 0;
  }

  writeStderr(report);
  return 1;
}

function isDirectExecution() {
  if (!process.argv[1]) {
    return false;
  }
  const modulePath = fileURLToPath(import.meta.url);
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(modulePath);
  } catch {
    return path.resolve(process.argv[1]) === modulePath;
  }
}

if (isDirectExecution()) {
  process.exitCode = runCli(process.argv.slice(2));
}
