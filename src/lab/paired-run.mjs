
import { Worker } from 'node:worker_threads';
import { inspectWasm } from '../binary/wasm.mjs';
import {
    pairedBytes, pairedAvailable, registeredCombinations,
} from '../../fixtures/bench.mjs';
import { normalizeCase } from './case.mjs';
import { EvidenceError, insist, integer } from '../protocol.mjs';
import { buildPairedBundle } from '../evidence/paired-bundle.mjs';
import { digestBytes } from '../evidence/canonical.mjs';

export function pairedCatalog() {
    return pairedAvailable.map((name) => {
        const bytes = pairedBytes(name);
        return { name, role: name.startsWith('helper-') ? 'helper' : 'main', ...inspectWasm(bytes) };
    });
}

export function registeredPairs() {
    return registeredCombinations.map((combo) => ({ ...combo }));
}

export function localPairedArtifact(role, name) {
    insist(role === 'main' || role === 'helper', 'unknown-artifact', '构件角色必须是 main 或 helper。');
    insist(typeof name === 'string' && pairedAvailable.includes(name), 'unknown-artifact',
        '只接受台架自带的双构件。', { names: pairedAvailable });
    const expectedRole = name.startsWith('helper-') ? 'helper' : 'main';
    insist(expectedRole === role, 'unknown-artifact', '构件标签与所请求的角色不一致。', { role, name });
    return pairedBytes(name);
}

function findRegistration(main, helper) {
    return registeredCombinations.find(
        (combo) => combo.main === main && combo.helper === helper);
}

// 登记的是"标签对 + 实际字节指纹"。换了字节却沿用同名标签的构件，其 SHA-256
// 与登记不符，不能被当作封存当天使用过的组合。
export function resolveCombination(mainName, helperName) {
    const registration = findRegistration(mainName, helperName);
    insist(registration, 'unknown-combination',
        '该主/辅构件组合没有在台架登记，禁止执行。', { main: mainName, helper: helperName });
    const mainBytes = localPairedArtifact('main', mainName);
    const helperBytes = localPairedArtifact('helper', helperName);
    const mainModule = inspectWasm(mainBytes);
    const helperModule = inspectWasm(helperBytes);
    return { registration, mainBytes, helperBytes, mainModule, helperModule };
}

function capturePairedRuntime(mainBinary, helperBinary, input, timeoutMs) {
    return new Promise((resolve, reject) => {
        let finished = false;
        const worker = new Worker(new URL('./paired-worker.mjs', import.meta.url), {
            workerData: { mainBinary, helperBinary, input },
            resourceLimits: { maxOldGenerationSizeMb: 32, maxYoungGenerationSizeMb: 8, stackSizeMb: 2 },
        });
        const finish = (error, capture) => {
            if (finished) return;
            finished = true;
            clearTimeout(deadline);
            worker.terminate().catch(() => {});
            if (error) reject(error);
            else resolve(capture);
        };
        const deadline = setTimeout(() => {
            finish(new EvidenceError('execution-timeout', '双构件执行超过单轮时间预算。', { timeoutMs }));
        }, timeoutMs);
        worker.once('message', (message) => {
            if (message.error) finish(new EvidenceError(message.error.code, message.error.message));
            else finish(null, message.capture);
        });
        worker.once('error', (error) => finish(new EvidenceError('runtime-failure', error.message)));
        worker.once('exit', (exitCode) =>
            finish(new EvidenceError('runtime-failure', '采集端提前退出。', { exitCode })));
    });
}

export async function executePaired({ main, helper, scenario, timeoutMs = 1200 }) {
    integer(timeoutMs, 100, 5000, '单轮时间预算');
    const input = normalizeCase(scenario);
    const { mainBytes, helperBytes, mainModule, helperModule } = resolveCombination(main, helper);
    // 双保险：登记标签解析出的字节，其指纹必须与再次独立读取的结果一致。
    insist(digestBytes(mainBytes) === mainModule.sha256
        && digestBytes(helperBytes) === helperModule.sha256,
        'integrity-error', '登记构件的字节指纹无法自洽。');
    const runtime = {
        node: process.versions.node,
        v8: process.versions.v8,
        architecture: process.arch,
    };
    const capture = await capturePairedRuntime(mainBytes, helperBytes, input, timeoutMs);
    return buildPairedBundle({
        main: { name: main, module: mainModule, binary: mainBytes },
        helper: { name: helper, module: helperModule, binary: helperBytes },
        input, runtime, capture,
    });
}
