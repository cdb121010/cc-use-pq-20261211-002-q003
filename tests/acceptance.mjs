
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cli } from './support.mjs';

const matrix = {
    cold: ['reference', 'normal', 'published'],
    trap: ['interrupted', 'bright', 'trapped'],
    ready: ['reference', 'bright', 'declined'],
    leaked: ['early', 'bright', 'unsafe-publication'],
    quiet: ['quiet', 'normal', 'incomplete'],
    shifted: ['shifted', 'normal', 'published'],
    altered: ['inaccurate', 'normal', 'incomplete'],
    overflow: ['overfull', 'normal', 'incomplete'],
};

// 双构件矩阵：主构件、辅构件、工况、期望状态、期望辅构件终止、期望主构件终止。
const pairedMatrix = {
    pairedOk: ['paired-reference', 'helper-reference', 'normal', 'published', 'returned', 'returned'],
    pairedLimit: ['paired-reference', 'helper-reference', 'bright', 'declined', 'returned', 'returned'],
    pairedTrap: ['paired-reference', 'helper-trap', 'normal', 'trapped', 'trap', 'returned'],
    pairedTamper: ['paired-reference', 'helper-mismatch', 'normal', 'incomplete', 'returned', 'returned'],
    pairedEager: ['paired-eager', 'helper-trap', 'normal', 'incomplete', 'trap', 'returned'],
};

function observePaired(directory, choice) {
    const [main, helper, input, expected, helperEnd, mainEnd] = pairedMatrix[choice];
    const attempt = must('run', '--store', directory, '--artifact', main, '--helper', helper,
        '--case', 'fixtures/' + input + '.json', '--metrics');
    assert.equal(attempt.status, expected);
    assert.ok(attempt.metrics.processPeakKiB < 128 * 1024, '双构件采集进程 RSS 超过 128 MiB');
    assert.ok(attempt.metrics.persistedBytes < 64 * 1024, '双构件证物超出 64 KiB');
    assert.equal(attempt.kind, 'paired');
    assert.equal(attempt.helperTerminal.kind, helperEnd);
    assert.equal(attempt.mainTerminal.kind, mainEnd);
    assert.equal(attempt.artifacts.main.artifact, main);
    assert.equal(attempt.artifacts.helper.artifact, helper);
    // 角色化细查：函数编号 1 在主辅都存在，必须解析到各自构件。
    const helperFn = must('inspect', '--store', directory, attempt.id, '--function', '1', '--role', 'helper');
    const mainFn = must('inspect', '--store', directory, attempt.id, '--function', '1', '--role', 'main');
    assert.notEqual(helperFn.function.name, mainFn.function.name);
    const verified = must('verify', '--store', directory, attempt.id);
    assert.equal(verified.verified, true);
    const replayed = must('replay', '--store', directory, attempt.id);
    assert.equal(replayed.exact, true);
    const record = {
        choice,
        id: attempt.id,
        status: attempt.status,
        helper: attempt.helperTerminal.kind,
        main: attempt.mainTerminal.kind ?? attempt.mainTerminal.value,
        handoffConfirmed: attempt.handoff.confirmed,
        helperFunc1: helperFn.function.name,
        mainFunc1: mainFn.function.name,
        peakKiB: attempt.metrics.processPeakKiB,
        persistedBytes: attempt.metrics.persistedBytes,
        issues: attempt.issues.map(({ code }) => code),
    };
    console.log('PAIRED ' + JSON.stringify(record));
    return attempt;
}

function must(...command) {
    const { status, data, error } = cli(...command);
    assert.equal(status, 0, JSON.stringify(error));
    return data;
}

function observe(directory, choice) {
    const [artifact, input, expected] = matrix[choice];
    const attempt = must('run', '--store', directory, '--artifact', artifact,
        '--case', 'fixtures/' + input + '.json', '--metrics');
    const observer = must('inspect', '--store', directory, attempt.id);
    const recheck = must('verify', '--store', directory, attempt.id);
    assert.equal(attempt.status, expected);
    assert.ok(attempt.metrics.processPeakKiB < 128 * 1024, '采集进程 RSS 超过 128 MiB');
    assert.ok(attempt.metrics.persistedBytes < 64 * 1024, '单次台架证物超出 64 KiB');
    assert.equal(recheck.verified, true);
    assert.equal(recheck.status, expected);
    assert.equal(attempt.sha256, observer.module.sha256);
    assert.equal(observer.report.observations[0].locationVerified, true);
    const after = must('inspect', '--store', directory, attempt.id, '--region', 'published');
    const record = {
        choice,
        id: attempt.id,
        artifactDigest: attempt.sha256,
        status: attempt.status,
        terminal: attempt.terminal.kind,
        terminalCause: attempt.terminal.reason ?? attempt.terminal.value,
        terminalAt: attempt.terminal.frames?.[0]?.offset ?? null,
        stages: attempt.order,
        firstAt: observer.report.observations[0].frames[0].offset,
        observations: observer.report.observations.length,
        peakKiB: attempt.metrics.processPeakKiB,
        persistedBytes: attempt.metrics.persistedBytes,
        publishedBytes: after.after,
        qualified: attempt.qualified,
        issues: attempt.issues.map(({ code }) => code),
    };
    console.log('OBSERVED ' + JSON.stringify(record));
    return attempt;
}

const directory = await mkdtemp(join(tmpdir(), 'specimen-accept-'));
try {
    const selection = process.argv[2];
    if (selection === 'deadline') {
        const blocked = cli('run', '--store', directory, '--artifact', 'stalled',
            '--case', 'fixtures/normal.json', '--timeout-ms', '160');
        assert.equal(blocked.status, 1);
        assert.equal(blocked.error.error, 'execution-timeout');
        console.log('OBSERVED ' + JSON.stringify({ choice: selection, status: blocked.error.error,
            sealed: false, next: observe(directory, 'cold').status }));
    } else if (selection === 'boundary') {
        const result = must('sweep', '--store', directory, '--artifact', 'reference', '--case',
            'fixtures/normal.json', '--radius', '1');
        const analog = must('sweep', '--store', directory, '--artifact', 'early', '--case',
            'fixtures/normal.json', '--radius', '1');
        assert.equal(result.status, 'observed-crossing');
        assert.equal(analog.status, 'failed-boundary-check');
        console.log('OBSERVED ' + JSON.stringify({ choice: selection,
            reference: result.status, alternative: analog.status,
            threshold: result.boundaries.map(({ firstPublished }) => firstPublished),
            unprovenLimits: analog.uncertain }));
    } else if (selection === 'paired') {
        for (const choice of Object.keys(pairedMatrix)) observePaired(directory, choice);
        // 未登记组合必须被拒绝，且不产生封存。
        const refused = cli('run', '--store', directory, '--artifact', 'paired-eager',
            '--helper', 'helper-mismatch', '--case', 'fixtures/normal.json');
        assert.equal(refused.status, 1);
        assert.equal(refused.error.error, 'unknown-combination');
        const catalog = must('paired-catalog');
        assert.ok(catalog.registeredCombinations.length >= 4);
        console.log('PAIRED ' + JSON.stringify({ choice: 'registry',
            registered: catalog.registeredCombinations.length, refused: refused.error.error }));
    } else if (selection !== undefined) {
        assert.ok(Object.hasOwn(matrix, selection), '未知验收工况');
        observe(directory, selection);
    } else {
        const old = observe(directory, 'ready');
        const leaked = observe(directory, 'leaked');
        const trap = observe(directory, 'trap');
        const good = observe(directory, 'cold');
        const relocated = observe(directory, 'shifted');
        const gap = observe(directory, 'quiet');
        const bad = observe(directory, 'altered');
        observe(directory, 'overflow');
        const wrong = must('compare', '--store', directory, old.id, leaked.id);
        const contained = must('compare', '--store', directory, old.id, trap.id);
        const unchanged = must('compare', '--store', directory, good.id, relocated.id);
        const absent = must('compare', '--store', directory, good.id, gap.id);
        const varied = must('compare', '--store', directory, good.id, bad.id);
        assert.equal(wrong.result.publicationChanged, true);
        assert.equal(contained.result.publicationChanged, false);
        assert.equal(unchanged.result.status, 'equivalent-observations');
        assert.equal(unchanged.result.locationChanged, true);
        assert.equal(absent.result.fullEvidence, false);
        assert.equal(varied.result.firstBytesDifference.stage, 'published');
        const verifiedReplay = must('replay', '--store', directory, relocated.id);
        assert.equal(verifiedReplay.exact, true);
        console.log('COMPARISON ' + JSON.stringify({
            unsafe: wrong.result.status, contained: contained.result.status, relocated: unchanged.result.status,
            lacking: absent.result.status, altered: varied.result.status,
        }));
        const blocked = cli('run', '--store', directory, '--artifact', 'stalled',
            '--case', 'fixtures/normal.json', '--timeout-ms', '160');
        assert.equal(blocked.status, 1);
        assert.equal(blocked.error.error, 'execution-timeout');
        console.log('OBSERVED ' + JSON.stringify({ choice: 'deadline', status: blocked.error.error, sealed: false }));
        const sweep = must('sweep', '--store', directory, '--artifact', 'reference',
            '--case', 'fixtures/normal.json', '--radius', '1');
        assert.equal(sweep.status, 'observed-crossing');
        assert.equal(sweep.boundaries[0].firstPublished, 73);
        const analog = must('sweep', '--store', directory, '--artifact', 'early', '--case',
            'fixtures/normal.json', '--radius', '1');
        assert.equal(analog.status, 'failed-boundary-check');
        console.log('OBSERVED ' + JSON.stringify({ choice: 'boundary', reference: sweep.status,
            alternative: analog.status, threshold: [73], unprovenLimits: analog.uncertain }));
        for (const choice of Object.keys(pairedMatrix)) observePaired(directory, choice);
        const refused = cli('run', '--store', directory, '--artifact', 'paired-eager',
            '--helper', 'helper-mismatch', '--case', 'fixtures/normal.json');
        assert.equal(refused.status, 1);
        assert.equal(refused.error.error, 'unknown-combination');
        const pairedCatalogOut = must('paired-catalog');
        console.log('PAIRED ' + JSON.stringify({ choice: 'registry',
            registered: pairedCatalogOut.registeredCombinations.length, refused: refused.error.error }));
    }
    assert.ok(process.resourceUsage().maxRSS < 128 * 1024, '验收驱动 RSS 超过 128 MiB');
} finally {
    await rm(directory, { recursive: true, force: true });
}


