
import { same } from './canonical.mjs';
import { verifyBundle } from './bundle.mjs';

function firstDifference(left, right, key) {
    for (let index = 0; index < Math.max(left.length, right.length); index++) {
        const a = left[index];
        const b = right[index];
        if (!a || !b || a[key] !== b[key]) {
            return { ordinal: index + 1, left: a?.[key] ?? null, right: b?.[key] ?? null };
        }
    }
    return null;
}

function firstDataChange(left, right) {
    for (let index = 0; index < Math.min(left.length, right.length); index++) {
        const a = left[index];
        const b = right[index];
        if (a.mark !== b.mark || a.role !== b.role) break;
        if (a.bytes !== b.bytes) {
            return { ordinal: index + 1, stage: a.mark, role: a.role, left: a.bytes, right: b.bytes };
        }
    }
    return null;
}

function site(point) {
    return point?.locationVerified ? point.frames[0] : null;
}

function stageSamples(left, right) {
    const result = [];
    for (let index = 0; index < Math.min(left.length, right.length); index++) {
        const a = left[index];
        const b = right[index];
        if (a.mark !== b.mark || a.role !== b.role) break;
        result.push({
            ordinal: index + 1, mark: a.mark, role: a.role, left: site(a), right: site(b),
        });
    }
    return result;
}

function terminalKey(terminal) {
    return terminal.kind === 'returned'
        ? { kind: terminal.kind, value: terminal.value }
        : { kind: terminal.kind, reason: terminal.reason };
}

function identityOf(bundle) {
    if (bundle.schema === 2) {
        return {
            kind: 'paired',
            main: { artifact: bundle.origins.main.artifact, sha256: bundle.origins.main.sha256 },
            helper: { artifact: bundle.origins.helper.artifact, sha256: bundle.origins.helper.sha256 },
        };
    }
    return { kind: 'single', artifact: bundle.origin.artifact, sha256: bundle.origin.sha256 };
}

function artifactChanged(left, right) {
    if (left.schema !== right.schema) return true;
    if (left.schema === 2) {
        return left.origins.main.sha256 !== right.origins.main.sha256
            || left.origins.helper.sha256 !== right.origins.helper.sha256;
    }
    return left.origin.sha256 !== right.origin.sha256;
}

function contextLabel(bundle) {
    return bundle.schema === 2
        ? { main: bundle.origins.main.artifact, helper: bundle.origins.helper.artifact }
        : { artifact: bundle.origin.artifact };
}

export function compareBundles(a, b) {
    const { bundle: left } = verifyBundle(a);
    const { bundle: right } = verifyBundle(b);
    const comparableInput = left.inputFingerprint === right.inputFingerprint;
    const comparableRuntime = same(left.runtime, right.runtime);
    const reasons = [];
    if (!comparableInput) reasons.push('different-input');
    if (!comparableRuntime) reasons.push('different-runtime');
    if (left.schema !== right.schema) reasons.push('different-evidence-kind');
    const context = {
        left: { id: left.id, ...contextLabel(left), status: left.report.status },
        right: { id: right.id, ...contextLabel(right), status: right.report.status },
        identity: { left: identityOf(left), right: identityOf(right) },
        artifactChanged: artifactChanged(left, right),
        comparable: reasons.length === 0,
        reasons,
    };
    if (reasons.length) return { ...context, result: null };
    const start = left.report.observations;
    const end = right.report.observations;
    const stage = firstDifference(start, end, 'mark');
    const content = firstDataChange(start, end);
    const terminal = !same(terminalKey(left.report.helper?.terminal ?? left.report.terminal),
        terminalKey(right.report.helper?.terminal ?? right.report.terminal));
    const publicationChanged = !same(left.report.afterPublication, right.report.afterPublication);
    const memoryChanged = !same(left.report.changes, right.report.changes);
    const fullEvidence = left.report.qualified && right.report.qualified;
    const locationChanged = stageSamples(start, end).some((item) => !same(item.left, item.right));
    return {
        ...context,
        result: {
            status: stage || content || terminal || publicationChanged || memoryChanged
                || left.report.status !== right.report.status
                ? 'diverged' : fullEvidence ? 'equivalent-observations' : 'insufficient-evidence',
            fullEvidence,
            stageDifference: stage,
            firstBytesDifference: content,
            terminalChanged: terminal,
            publicationChanged,
            memoryChanged,
            locationChanged,
            sharedStageSites: stageSamples(start, end),
        },
    };
}
