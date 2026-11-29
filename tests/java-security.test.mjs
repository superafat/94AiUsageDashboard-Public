import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  REQUIRED_VENDOR,
  formatVerificationReport,
  parseExpectedMajor,
  parseJavaProperties,
  parseRuntimeVersion,
  verifyJavaSecurity,
} from '../scripts/verify-java-security.mjs';

const SCRIPT_PATH = fileURLToPath(new URL('../scripts/verify-java-security.mjs', import.meta.url));
const WORKFLOW_PATH = new URL('../.github/workflows/ci.yml', import.meta.url);

function makeSettingsOutput({
  vendor = REQUIRED_VENDOR,
  runtimeVersion = '21.0.13.1+2-LTS',
  javaHome = '/opt/temurin/21',
  includeHeader = true,
  extraLines = [],
} = {}) {
  const lines = [];
  if (includeHeader) {
    lines.push('Property settings:');
  }
  lines.push('    file.encoding = UTF-8');
  if (javaHome !== null) {
    lines.push(`    java.home = ${javaHome}`);
  }
  lines.push('    java.library.path = /usr/java/packages/lib');
  lines.push('        /usr/lib64');
  if (runtimeVersion !== null) {
    lines.push(`    java.runtime.version = ${runtimeVersion}`);
  }
  if (vendor !== null) {
    lines.push(`    java.vendor = ${vendor}`);
  }
  for (const line of extraLines) {
    lines.push(line);
  }
  lines.push('');
  lines.push('openjdk version "21.0.13.1" 2026-11-17 LTS');
  lines.push('OpenJDK Runtime Environment Temurin-21.0.13.1+2 (build 21.0.13.1+2-LTS)');
  return `${lines.join('\n')}\n`;
}

function makeFakeRunner(overrides = {}) {
  return () => ({
    status: 0,
    signal: null,
    stdout: '',
    stderr: makeSettingsOutput(),
    error: undefined,
    ...overrides,
  });
}

function makeRealpathMap(mapping) {
  return (inputPath) => {
    if (Object.prototype.hasOwnProperty.call(mapping, inputPath)) {
      const target = mapping[inputPath];
      if (target instanceof Error) {
        throw target;
      }
      return target;
    }
    return inputPath;
  };
}

test('accepts patched Temurin 17/21 GA runtimes (including -LTS) and future same-major GA updates', () => {
  const passingCases = [
    { expectedMajor: '17', runtimeVersion: '17.0.21.1+2' },
    { expectedMajor: '17', runtimeVersion: '17.0.21.1+2-LTS' },
    { expectedMajor: '17', runtimeVersion: '17.0.21.1+3' },
    { expectedMajor: '17', runtimeVersion: '17.0.21.2+1' },
    { expectedMajor: '17', runtimeVersion: '17.0.22+1' },
    { expectedMajor: '17', runtimeVersion: '17.0.22+1-LTS' },
    { expectedMajor: '17', runtimeVersion: '17.1+1' },
    { expectedMajor: '21', runtimeVersion: '21.0.13.1+2' },
    { expectedMajor: '21', runtimeVersion: '21.0.13.1+2-LTS' },
    { expectedMajor: '21', runtimeVersion: '21.0.13.1+9-LTS' },
    { expectedMajor: '21', runtimeVersion: '21.0.13.2+1' },
    { expectedMajor: '21', runtimeVersion: '21.0.14+1-LTS' },
    { expectedMajor: '21', runtimeVersion: '21.1+1-LTS' },
  ];

  for (const { expectedMajor, runtimeVersion } of passingCases) {
    const result = verifyJavaSecurity({
      expectedMajor,
      env: { JAVA_HOME: '/symlink/jdk' },
      runJava: makeFakeRunner({
        stderr: makeSettingsOutput({
          runtimeVersion,
          javaHome: '/real/jdk',
        }),
      }),
      realpathSync: makeRealpathMap({
        '/symlink/jdk': '/real/jdk',
        '/real/jdk': '/real/jdk',
      }),
    });

    assert.equal(result.ok, true, `expected ${runtimeVersion} (major ${expectedMajor}) to pass, got: ${result.reason}`);
    assert.equal(result.vendor, REQUIRED_VENDOR);
    assert.equal(result.runtimeVersion, runtimeVersion);
  }
});

test('rejects vulnerable versions, insufficient builds, and SemVer-encoded non-runtime substitutes', () => {
  const failingCases = [
    { expectedMajor: '17', runtimeVersion: '17.0.20+1' },
    { expectedMajor: '17', runtimeVersion: '17.0.21+999' },
    { expectedMajor: '17', runtimeVersion: '17.0.21.1+1' },
    { expectedMajor: '21', runtimeVersion: '21.0.13+1' },
    { expectedMajor: '21', runtimeVersion: '21.0.13.1+1-LTS' },
    { expectedMajor: '21', runtimeVersion: '21.0.13+100000002' },
    { expectedMajor: '21', runtimeVersion: '21+35' },
  ];

  for (const { expectedMajor, runtimeVersion } of failingCases) {
    const result = verifyJavaSecurity({
      expectedMajor,
      env: { JAVA_HOME: '/opt/temurin/jdk' },
      runJava: makeFakeRunner({
        stderr: makeSettingsOutput({
          runtimeVersion,
          javaHome: '/opt/temurin/jdk',
        }),
      }),
      realpathSync: makeRealpathMap({}),
    });

    assert.equal(result.ok, false, `expected ${runtimeVersion} (major ${expectedMajor}) to be rejected`);
    const report = formatVerificationReport(result);
    assert.doesNotMatch(report, /pass/i);
  }
});

test('rejects early-access builds, malformed/empty strings, missing build, excess segments, unknown vendor, and wrong major', () => {
  const invalidVersions = [
    '',
    '   ',
    'unknown',
    '21.0.13.1',
    '21.0.13.1-LTS',
    '21.0.13.1+',
    '21.0.13.1+0',
    '21.0.13.1+02',
    '021.0.13.1+2',
    '21.00.13.1+2',
    '21.0.13.1+2e0',
    '21.0.13.1+2.0',
    '21.0.13.1-ea+2',
    '21.0.13.1-ea+2-LTS',
    '21.0.13.1+2-ea',
    '21.0.13.1+2-LTS-ea',
    '21.0.13.1+2-beta',
    '21.0.13.1+2-lts',
    '21.0.13.1.0+2',
    '21.0.13.1.1+2-LTS',
    '17.0.21.1.0+2',
    ' 21.0.13.1+2-LTS',
    '21.0.13.1+2-LTS ',
    'Temurin-21.0.13.1+2',
  ];

  for (const raw of invalidVersions) {
    assert.equal(parseRuntimeVersion(raw), null, `expected parseRuntimeVersion(${JSON.stringify(raw)}) to return null`);
  }

  for (const runtimeVersion of ['21.0.14-ea+1', '21.0.13.1', '21.0.13.1.0+2', '21.0.13.1+2-beta', 'not-a-version']) {
    const result = verifyJavaSecurity({
      expectedMajor: '21',
      env: { JAVA_HOME: '/opt/temurin/21' },
      runJava: makeFakeRunner({
        stderr: makeSettingsOutput({ runtimeVersion }),
      }),
      realpathSync: makeRealpathMap({}),
    });
    assert.equal(result.ok, false, `expected invalid runtime ${runtimeVersion} to fail`);
    assert.doesNotMatch(formatVerificationReport(result), /pass/i);
  }

  for (const vendor of ['Oracle Corporation', 'Amazon.com Inc.', 'Azul Systems, Inc.', 'Eclipse Adoptium ', 'AdoptOpenJDK']) {
    const result = verifyJavaSecurity({
      expectedMajor: '21',
      env: { JAVA_HOME: '/opt/other/21' },
      runJava: makeFakeRunner({
        stderr: makeSettingsOutput({
          vendor,
          runtimeVersion: '21.0.14+99-LTS',
          javaHome: '/opt/other/21',
        }),
      }),
      realpathSync: makeRealpathMap({}),
    });
    assert.equal(result.ok, false, `expected unknown vendor ${JSON.stringify(vendor)} to fail`);
    assert.match(result.reason, /vendor/i);
    assert.doesNotMatch(formatVerificationReport(result), /pass/i);
  }

  const wrongRuntimeMajors = [
    { expectedMajor: '21', runtimeVersion: '17.0.21.1+2' },
    { expectedMajor: '21', runtimeVersion: '22.0.1+1' },
    { expectedMajor: '17', runtimeVersion: '21.0.13.1+2-LTS' },
  ];
  for (const { expectedMajor, runtimeVersion } of wrongRuntimeMajors) {
    const result = verifyJavaSecurity({
      expectedMajor,
      env: { JAVA_HOME: '/opt/temurin/21' },
      runJava: makeFakeRunner({
        stderr: makeSettingsOutput({ runtimeVersion }),
      }),
      realpathSync: makeRealpathMap({}),
    });
    assert.equal(result.ok, false, `expected major mismatch (${expectedMajor} vs ${runtimeVersion}) to fail`);
    assert.match(result.reason, /major/i);
  }

  for (const badMajor of ['', '8', '11', '18', '22', '25', '21.0', '021', ' 21', '21a', null, undefined, 11]) {
    assert.equal(parseExpectedMajor(badMajor), null, `expected unsupported major ${JSON.stringify(badMajor)} to be rejected`);
    const result = verifyJavaSecurity({
      expectedMajor: badMajor,
      env: { JAVA_HOME: '/opt/temurin/21' },
      runJava: makeFakeRunner(),
      realpathSync: makeRealpathMap({}),
    });
    assert.equal(result.ok, false);
    assert.doesNotMatch(formatVerificationReport(result), /pass/i);
  }
});

test('rejects subprocess errors, non-zero exit codes, missing/duplicate properties, JAVA_HOME mismatch, and realpath failures', () => {
  const spawnErrResult = verifyJavaSecurity({
    expectedMajor: '21',
    env: { JAVA_HOME: '/opt/temurin/21' },
    runJava: makeFakeRunner({
      status: null,
      error: Object.assign(new Error('spawn java ENOENT /secret/path'), { code: 'ENOENT' }),
      stderr: '',
    }),
    realpathSync: makeRealpathMap({}),
  });
  assert.equal(spawnErrResult.ok, false);
  assert.doesNotMatch(formatVerificationReport(spawnErrResult), /\/secret\/path/);

  const nonZeroResult = verifyJavaSecurity({
    expectedMajor: '21',
    env: { JAVA_HOME: '/opt/temurin/21' },
    runJava: makeFakeRunner({ status: 1, stderr: makeSettingsOutput() }),
    realpathSync: makeRealpathMap({}),
  });
  assert.equal(nonZeroResult.ok, false);

  const signalResult = verifyJavaSecurity({
    expectedMajor: '21',
    env: { JAVA_HOME: '/opt/temurin/21' },
    runJava: makeFakeRunner({ status: null, signal: 'SIGKILL', stderr: '' }),
    realpathSync: makeRealpathMap({}),
  });
  assert.equal(signalResult.ok, false);

  const missingPropCases = [
    { label: 'no header', stderr: makeSettingsOutput({ includeHeader: false }) },
    { label: 'missing vendor', stderr: makeSettingsOutput({ vendor: null }) },
    { label: 'empty vendor', stderr: makeSettingsOutput({ vendor: '' }) },
    { label: 'missing runtime version', stderr: makeSettingsOutput({ runtimeVersion: null }) },
    { label: 'empty runtime version', stderr: makeSettingsOutput({ runtimeVersion: '' }) },
    { label: 'missing java.home', stderr: makeSettingsOutput({ javaHome: null }) },
    { label: 'empty java.home', stderr: makeSettingsOutput({ javaHome: '' }) },
    {
      label: 'duplicate java.vendor',
      stderr: makeSettingsOutput({ extraLines: ['    java.vendor = Oracle Corporation'] }),
    },
  ];
  for (const { label, stderr } of missingPropCases) {
    const result = verifyJavaSecurity({
      expectedMajor: '21',
      env: { JAVA_HOME: '/opt/temurin/21' },
      runJava: makeFakeRunner({ stderr }),
      realpathSync: makeRealpathMap({}),
    });
    assert.equal(result.ok, false, `expected ${label} to fail`);
    assert.doesNotMatch(formatVerificationReport(result), /pass/i);
  }

  const missingHomeResult = verifyJavaSecurity({
    expectedMajor: '21',
    env: {},
    runJava: makeFakeRunner(),
    realpathSync: makeRealpathMap({}),
  });
  assert.equal(missingHomeResult.ok, false);

  const mismatchHomeResult = verifyJavaSecurity({
    expectedMajor: '21',
    env: { JAVA_HOME: '/opt/temurin/other' },
    runJava: makeFakeRunner({
      stderr: makeSettingsOutput({ javaHome: '/opt/temurin/21' }),
    }),
    realpathSync: makeRealpathMap({
      '/opt/temurin/other': '/real/temurin/other',
      '/opt/temurin/21': '/real/temurin/21',
    }),
  });
  assert.equal(mismatchHomeResult.ok, false);
  const mismatchReport = formatVerificationReport(mismatchHomeResult);
  assert.doesNotMatch(mismatchReport, /\/opt\/temurin|\/real\/temurin/);
  assert.doesNotMatch(mismatchReport, /pass/i);

  const realpathFailJavaHome = verifyJavaSecurity({
    expectedMajor: '21',
    env: { JAVA_HOME: '/opt/temurin/21' },
    runJava: makeFakeRunner({
      stderr: makeSettingsOutput({ javaHome: '/broken/java/home' }),
    }),
    realpathSync: makeRealpathMap({
      '/broken/java/home': Object.assign(new Error('ENOENT: no such file /broken/java/home'), { code: 'ENOENT' }),
    }),
  });
  assert.equal(realpathFailJavaHome.ok, false);
  assert.doesNotMatch(formatVerificationReport(realpathFailJavaHome), /\/broken\/java\/home/);

  const realpathFailEnvHome = verifyJavaSecurity({
    expectedMajor: '21',
    env: { JAVA_HOME: '/broken/env/home' },
    runJava: makeFakeRunner({
      stderr: makeSettingsOutput({ javaHome: '/opt/temurin/21' }),
    }),
    realpathSync: makeRealpathMap({
      '/broken/env/home': Object.assign(new Error('ENOENT: no such file /broken/env/home'), { code: 'ENOENT' }),
    }),
  });
  assert.equal(realpathFailEnvHome.ok, false);
  assert.doesNotMatch(formatVerificationReport(realpathFailEnvHome), /\/broken\/env\/home/);
});

test('output contains only vendor, runtime version, and reason without leaking env, tokens, or local paths', () => {
  const secretToken = 'example-secret-token-never-print-123456';
  const secretPath = ['', 'Users', 'private-user', 'Library', 'Java', 'temurin-21'].join('/');

  const passResult = verifyJavaSecurity({
    expectedMajor: '21',
    env: {
      JAVA_HOME: secretPath,
      GITHUB_TOKEN: secretToken,
    },
    runJava: makeFakeRunner({
      stderr: makeSettingsOutput({ javaHome: secretPath }),
    }),
    realpathSync: makeRealpathMap({}),
  });
  assert.equal(passResult.ok, true);
  const passReport = formatVerificationReport(passResult);
  assert.match(passReport, /Eclipse Adoptium/);
  assert.match(passReport, /21\.0\.13\.1\+2-LTS/);
  assert.doesNotMatch(passReport, new RegExp(secretToken));
  assert.doesNotMatch(passReport, /\/Users\/private-user/);
  assert.doesNotMatch(passReport, /GITHUB_TOKEN/);
});

test('parseJavaProperties ignores non-property banner lines and continuation lines', () => {
  const parsed = parseJavaProperties(makeSettingsOutput());
  assert.equal(parsed.foundSection, true);
  assert.equal(parsed.sectionCount, 1);
  assert.equal(parsed.properties['java.vendor'], REQUIRED_VENDOR);
  assert.equal(parsed.properties['java.runtime.version'], '21.0.13.1+2-LTS');
  assert.equal(parsed.properties['java.home'], '/opt/temurin/21');
  assert.deepEqual(parsed.duplicates, []);
});

test('rejects JVM option-echo spoofed Property settings before real non-Temurin/unpatched section', () => {
  const realHome = '/usr/lib/jvm/java-21-openjdk-amd64';
  const spoofedPayload = [
    '-Dreview.payload="',
    'Property settings:',
    `    java.home = ${realHome}`,
    '    java.runtime.version = 21.0.13.1+2-LTS',
    `    java.vendor = ${REQUIRED_VENDOR}`,
    '"',
  ].join('\n');

  const realSection = makeSettingsOutput({
    vendor: 'Debian',
    runtimeVersion: '21.0.13+9-1-deb13u2-Debian',
    javaHome: realHome,
  });

  for (const optionVar of ['JAVA_TOOL_OPTIONS', 'JDK_JAVA_OPTIONS', '_JAVA_OPTIONS']) {
    const spoofedStderr = `Picked up ${optionVar}: ${spoofedPayload}\n${realSection}`;
    const result = verifyJavaSecurity({
      expectedMajor: '21',
      env: {
        PATH: '/usr/bin',
        JAVA_HOME: realHome,
        [optionVar]: spoofedPayload,
      },
      runJava: makeFakeRunner({ stderr: spoofedStderr }),
      realpathSync: makeRealpathMap({}),
    });

    assert.equal(result.ok, false, `expected ${optionVar} option-echo spoof to be rejected`);
    assert.equal(result.vendor, null);
    assert.equal(result.runtimeVersion, null);
    assert.match(result.reason, /ambiguous|multiple/i);

    const report = formatVerificationReport(result);
    assert.doesNotMatch(report, /pass/i);
    assert.doesNotMatch(report, /review\.payload/);
    assert.doesNotMatch(report, /Eclipse Adoptium/);
    assert.doesNotMatch(report, /\/usr\/lib\/jvm/);
    assert.doesNotMatch(report, new RegExp(optionVar));
  }
});

test('rejects ambiguous multiple Property settings sections in same stream or across stdout and stderr', () => {
  const validSection = makeSettingsOutput({
    vendor: REQUIRED_VENDOR,
    runtimeVersion: '21.0.13.1+2-LTS',
    javaHome: '/opt/temurin/21',
  });
  const staleSection = makeSettingsOutput({
    vendor: 'Homebrew',
    runtimeVersion: '21.0.13+1',
    javaHome: '/opt/temurin/21',
  });

  const multiParsed = parseJavaProperties(`${validSection}\n${staleSection}`);
  assert.equal(multiParsed.sectionCount, 2);
  assert.equal(Object.keys(multiParsed.properties).length, 0);

  const ambiguousCases = [
    { label: 'two sections in stderr (valid then stale)', stderr: `${validSection}\n${staleSection}`, stdout: '' },
    { label: 'two sections in stderr (stale then valid)', stderr: `${staleSection}\n${validSection}`, stdout: '' },
    { label: 'two sections in stderr (both valid)', stderr: `${validSection}\n${validSection}`, stdout: '' },
    { label: 'two sections in stdout', stderr: '', stdout: `${validSection}\n${staleSection}` },
    { label: 'one section in stderr and one in stdout (valid stderr, stale stdout)', stderr: validSection, stdout: staleSection },
    { label: 'one section in stderr and one in stdout (stale stderr, valid stdout)', stderr: staleSection, stdout: validSection },
    { label: 'one section in stderr and one in stdout (both valid)', stderr: validSection, stdout: validSection },
  ];

  for (const { label, stderr, stdout } of ambiguousCases) {
    const result = verifyJavaSecurity({
      expectedMajor: '21',
      env: { JAVA_HOME: '/opt/temurin/21' },
      runJava: makeFakeRunner({ stderr, stdout }),
      realpathSync: makeRealpathMap({}),
    });
    assert.equal(result.ok, false, `expected "${label}" to be rejected`);
    assert.match(result.reason, /ambiguous|multiple/i);
    assert.doesNotMatch(formatVerificationReport(result), /pass/i);
  }

  const uniqueStdoutResult = verifyJavaSecurity({
    expectedMajor: '21',
    env: { JAVA_HOME: '/opt/temurin/21' },
    runJava: makeFakeRunner({ stderr: '', stdout: validSection }),
    realpathSync: makeRealpathMap({}),
  });
  assert.equal(uniqueStdoutResult.ok, true, 'single unambiguous Property settings section in stdout should still pass');
});

test('isolates Java probe environment from JVM option vars without mutating caller env or blocking valid runs', () => {
  const privateHome = ['', 'Users', 'private-user', 'Library', 'Java', 'temurin-21'].join('/');
  const inputEnv = {
    PATH: '/opt/temurin/21/bin:/usr/bin',
    JAVA_HOME: privateHome,
    CUSTOM_KEEP: 'keep-probe-env',
    JAVA_TOOL_OPTIONS: '-Dreview.payload="\nProperty settings:\n    java.vendor = Eclipse Adoptium\n"',
    JDK_JAVA_OPTIONS: '-Djdk.secret=secret-jdk-opt-value',
    _JAVA_OPTIONS: '-Dunderscore.secret=secret-underscore-opt-value',
  };
  const beforeSnapshot = { ...inputEnv };
  let receivedEnv = null;

  const result = verifyJavaSecurity({
    expectedMajor: '21',
    env: inputEnv,
    runJava: (probeEnv) => {
      receivedEnv = probeEnv;
      return {
        status: 0,
        signal: null,
        stdout: '',
        stderr: makeSettingsOutput({ javaHome: privateHome }),
        error: undefined,
      };
    },
    realpathSync: makeRealpathMap({}),
  });

  assert.equal(result.ok, true, `expected valid Temurin runtime with sanitized probe env to pass, got: ${result.reason}`);
  assert.ok(receivedEnv && typeof receivedEnv === 'object');
  assert.notEqual(receivedEnv, inputEnv, 'probe runner must receive a copied env object');

  for (const strippedKey of ['JAVA_TOOL_OPTIONS', 'JDK_JAVA_OPTIONS', '_JAVA_OPTIONS']) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(receivedEnv, strippedKey),
      false,
      `probe env must exclude ${strippedKey}`,
    );
  }

  assert.equal(receivedEnv.PATH, inputEnv.PATH);
  assert.equal(receivedEnv.JAVA_HOME, privateHome);
  assert.equal(receivedEnv.CUSTOM_KEEP, 'keep-probe-env');
  assert.deepEqual(inputEnv, beforeSnapshot, 'caller env must not be mutated');

  const report = formatVerificationReport(result);
  assert.doesNotMatch(report, /review\.payload/);
  assert.doesNotMatch(report, /secret-jdk-opt-value/);
  assert.doesNotMatch(report, /secret-underscore-opt-value/);
  assert.doesNotMatch(report, /JAVA_TOOL_OPTIONS|JDK_JAVA_OPTIONS|_JAVA_OPTIONS/);
  assert.doesNotMatch(report, /\/Users\/private-user/);

  const benignEnv = {
    PATH: '/opt/temurin/21/bin:/usr/bin',
    JAVA_HOME: '/opt/temurin/21',
    JAVA_TOOL_OPTIONS: '-Xmx512m',
    JDK_JAVA_OPTIONS: '-Dfile.encoding=UTF-8',
    _JAVA_OPTIONS: '-Duser.timezone=UTC',
  };
  const benignBefore = { ...benignEnv };
  let benignProbeEnv = null;
  const benignResult = verifyJavaSecurity({
    expectedMajor: '21',
    env: benignEnv,
    runJava: (probeEnv) => {
      benignProbeEnv = probeEnv;
      return makeFakeRunner()();
    },
    realpathSync: makeRealpathMap({}),
  });
  assert.equal(benignResult.ok, true);
  assert.equal('JAVA_TOOL_OPTIONS' in benignProbeEnv, false);
  assert.equal('JDK_JAVA_OPTIONS' in benignProbeEnv, false);
  assert.equal('_JAVA_OPTIONS' in benignProbeEnv, false);
  assert.deepEqual(benignEnv, benignBefore);
});

test('CLI rejects invalid arguments, missing JAVA_HOME, and missing java binary in real subprocess without fake pass', () => {
  const importCheck = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', `import ${JSON.stringify(new URL('../scripts/verify-java-security.mjs', import.meta.url).href)};`],
    { encoding: 'utf8', env: { PATH: '' } },
  );
  assert.equal(importCheck.status, 0, `importing module must not execute java: ${importCheck.stderr}`);
  assert.equal(importCheck.stdout, '');

  const cliCases = [
    {
      label: 'missing major argument',
      args: [SCRIPT_PATH],
      env: { PATH: process.env.PATH ?? '', JAVA_HOME: '/nonexistent/java-home' },
    },
    {
      label: 'unsupported major argument',
      args: [SCRIPT_PATH, '11'],
      env: { PATH: process.env.PATH ?? '', JAVA_HOME: '/nonexistent/java-home' },
    },
    {
      label: 'extra arguments',
      args: [SCRIPT_PATH, '21', '17'],
      env: { PATH: process.env.PATH ?? '', JAVA_HOME: '/nonexistent/java-home' },
    },
    {
      label: 'missing JAVA_HOME',
      args: [SCRIPT_PATH, '21'],
      env: { PATH: process.env.PATH ?? '' },
    },
    {
      label: 'java unavailable on empty PATH',
      args: [SCRIPT_PATH, '21'],
      env: { PATH: '', JAVA_HOME: '/nonexistent/secret-jdk-path' },
    },
  ];

  for (const { label, args, env } of cliCases) {
    const res = spawnSync(process.execPath, args, { encoding: 'utf8', env });
    assert.notEqual(res.status, 0, `CLI case "${label}" must exit non-zero`);
    assert.equal(res.stdout, '', `CLI case "${label}" must not print stdout on failure`);
    assert.doesNotMatch(`${res.stdout}\n${res.stderr}`, /pass/i, `CLI case "${label}" must not contain pass`);
    assert.doesNotMatch(`${res.stdout}\n${res.stderr}`, /\/nonexistent\//, `CLI case "${label}" must not leak local paths`);
  }
});

test('CI workflow keeps manual-only trigger, enables check-latest on setup-java v5, and runs Java security gate before npm ci', () => {
  const workflow = fs.readFileSync(WORKFLOW_PATH, 'utf8');

  assert.match(workflow, /workflow_dispatch:/);
  assert.doesNotMatch(workflow, /(^|\n)\s*push:/m);
  assert.doesNotMatch(workflow, /(^|\n)\s*pull_request:/m);
  assert.match(workflow, /permissions:\s*\n\s*contents:\s*read/);
  assert.match(workflow, /actions\/checkout@v5[\s\S]*?fetch-depth:\s*0/);
  assert.match(workflow, /actions\/setup-node@v5[\s\S]*?node-version:\s*22/);
  assert.match(
    workflow,
    /actions\/setup-java@v5[\s\S]*?with:\s*[\s\S]*?distribution:\s*temurin[\s\S]*?java-version:\s*'21'[\s\S]*?check-latest:\s*true/,
  );

  const setupJavaIdx = workflow.indexOf('actions/setup-java@v5');
  const gateIdx = workflow.indexOf('node scripts/verify-java-security.mjs 21');
  const npmCiIdx = workflow.indexOf('npm ci');

  assert.ok(setupJavaIdx >= 0, 'workflow must contain actions/setup-java@v5');
  assert.ok(gateIdx > setupJavaIdx, 'Java security gate must run after actions/setup-java@v5');
  assert.ok(npmCiIdx > gateIdx, 'Java security gate must run before npm ci');

  assert.match(
    workflow,
    /actions\/setup-java@v5[\s\S]*?check-latest:\s*true\r?\n\s*-\s*(?:name:[^\n]*\r?\n\s*)?run:\s*node scripts\/verify-java-security\.mjs 21\r?\n\s*-\s*run:\s*npm ci/,
    'Java security gate must run immediately after setup-java and before npm ci',
  );
});
