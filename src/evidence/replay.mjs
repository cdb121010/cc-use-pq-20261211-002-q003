
import { localArtifact, execute } from '../lab/run.mjs';
import { localPairedArtifact, executePaired } from '../lab/paired-run.mjs';
import { verifyBundle, summarize } from './bundle.mjs';
import { compareBundles } from './compare.mjs';
import { digestBytes, same } from './canonical.mjs';
import { insist } from '../protocol.mjs';

async function replaySingle(stored, timeoutMs) {
    const available = localArtifact(stored.origin.artifact);
    insist(digestBytes(available) === stored.origin.sha256, 'artifact-changed',
        '当前台架构件与归档原件不同，无法代替该原件运行。', { role: 'main' });
    return execute({ artifact: stored.origin.artifact, scenario: stored.input, timeoutMs });
}

async function replayPaired(stored, timeoutMs) {
    for (const role of ['helper', 'main']) {
        const entry = stored.origins[role];
        const available = localPairedArtifact(role, entry.artifact);
        insist(digestBytes(available) === entry.sha256, 'artifact-changed',
            '当前台架' + role + ' 构件与归档原件不同，无法代替该原件运行。',
            { role, artifact: entry.artifact });
    }
    return executePaired({
        main: stored.origins.main.artifact,
        helper: stored.origins.helper.artifact,
        scenario: stored.input,
        timeoutMs,
    });
}

export async function replayBundle(value, { timeoutMs } = {}) {
    const { bundle: stored } = verifyBundle(value);
    const runtime = {
        node: process.versions.node,
        v8: process.versions.v8,
        architecture: process.arch,
    };
    insist(same(runtime, stored.runtime), 'runtime-changed', '当前运行时与归档所用版本不一致。');
    const rerun = stored.schema === 2
        ? await replayPaired(stored, timeoutMs)
        : await replaySingle(stored, timeoutMs);
    return {
        exact: rerun.id === stored.id,
        stored: summarize(stored),
        rerun: summarize(rerun),
        comparison: compareBundles(stored, rerun),
    };
}
