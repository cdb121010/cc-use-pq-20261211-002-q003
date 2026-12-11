
import { inspectWasm } from '../binary/wasm.mjs';
import { normalizeCase, experimentalInput } from '../lab/case.mjs';
import { shape, insist, shaFormat, maxBinary, maxBundle } from '../protocol.mjs';
import { canonical, base64Bytes, digest, digestBytes, same } from './canonical.mjs';
import { interpretPaired } from './paired-interpret.mjs';

function runtimeInfo(value) {
    shape(value, ['node', 'v8', 'architecture'], [], '执行环境', 'invalid-evidence');
    for (const key of Object.keys(value)) {
        insist(typeof value[key] === 'string' && /^[A-Za-z0-9_.+-]{1,48}$/u.test(value[key]),
            'invalid-evidence', '执行环境字段无效。', { key });
    }
    return { node: value.node, v8: value.v8, architecture: value.architecture };
}

function artifactName(value) {
    insist(typeof value === 'string' && /^[a-z][a-z0-9-]{0,31}$/u.test(value),
        'invalid-evidence', '构件标签无效。');
    return value;
}

function originEntry(role, name, binary, module) {
    artifactName(name);
    insist(module.sha256 === digestBytes(binary), 'integrity-error', role + ' 构件指纹与字节不符。');
    return {
        role,
        artifact: name,
        wasm: binary.toString('base64'),
        sha256: module.sha256,
    };
}

export function buildPairedBundle({ main, helper, input, runtime, capture }) {
    const origins = {
        helper: originEntry('helper', helper.name, helper.binary, helper.module),
        main: originEntry('main', main.name, main.binary, main.module),
    };
    const payload = {
        schema: 2,
        kind: 'paired',
        origins,
        runtime: runtimeInfo(runtime),
        input,
        inputFingerprint: digest(experimentalInput(input)),
        capture,
    };
    const report = interpretPaired({
        capture,
        modules: { helper: helper.module, main: main.module },
        input,
    });
    const content = { ...payload, report };
    const bundle = { id: digest(content), ...content };
    insist(Buffer.byteLength(canonical(bundle)) <= maxBundle, 'invalid-evidence', '证物超过封存大小上限。');
    return bundle;
}

function decodeOrigin(entry, expectedRole) {
    shape(entry, ['role', 'artifact', 'wasm', 'sha256'], [], expectedRole + ' 构件凭证', 'invalid-evidence');
    insist(entry.role === expectedRole, 'invalid-evidence', '构件凭证角色错位。');
    artifactName(entry.artifact);
    const binary = base64Bytes(entry.wasm, maxBinary, expectedRole + ' 原始构件字节');
    const module = inspectWasm(binary);
    insist(module.sha256 === entry.sha256, 'integrity-error',
        expectedRole + ' 构件指纹与原始字节不符。');
    return { name: entry.artifact, binary, module };
}

export function verifyPairedBundle(value) {
    shape(value,
        ['id', 'schema', 'kind', 'origins', 'runtime', 'input', 'inputFingerprint', 'capture', 'report'],
        [], '封存双构件证物', 'invalid-evidence');
    insist(value.schema === 2 && value.kind === 'paired' && shaFormat(value.id),
        'invalid-evidence', '封存标识或版本无效。');
    const { id, ...content } = value;
    insist(digest(content) === id, 'integrity-error', '封存内容与标识不匹配。');
    shape(value.origins, ['helper', 'main'], [], '双构件凭证', 'invalid-evidence');
    const helper = decodeOrigin(value.origins.helper, 'helper');
    const main = decodeOrigin(value.origins.main, 'main');
    const input = normalizeCase(value.input);
    insist(same(input, value.input), 'invalid-evidence', '工况编码不是规范形式。');
    const computed = buildPairedBundle({
        main: { name: main.name, binary: main.binary, module: main.module },
        helper: { name: helper.name, binary: helper.binary, module: helper.module },
        capture: value.capture, input, runtime: value.runtime,
    });
    insist(computed.inputFingerprint === value.inputFingerprint, 'integrity-error', '工况指纹不符。');
    insist(same(computed.report, value.report), 'derivation-error', '封存结论与原始记录不一致。');
    insist(computed.id === id, 'integrity-error', '封存标识无法复算。');
    return {
        bundle: computed,
        modules: { helper: helper.module, main: main.module },
    };
}

export function summarizePaired(bundle) {
    const { id, runtime, origins, input, inputFingerprint, report } = bundle;
    return {
        id,
        kind: 'paired',
        artifacts: {
            main: { artifact: origins.main.artifact, sha256: origins.main.sha256 },
            helper: { artifact: origins.helper.artifact, sha256: origins.helper.sha256 },
        },
        runtime,
        scenario: input.name,
        inputFingerprint,
        status: report.status,
        qualified: report.qualified,
        helperTerminal: report.helper.terminal,
        mainTerminal: report.main.terminal,
        handoff: report.handoff,
        order: report.observations.map((point) => ({ role: point.role, mark: point.mark })),
        issues: report.issues,
        published: report.published,
        afterPublication: report.afterPublication,
    };
}
