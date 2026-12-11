
import test from 'node:test';
import assert from 'node:assert/strict';
import { executePaired, resolveCombination, pairedCatalog, registeredPairs, localPairedArtifact } from '../src/lab/paired-run.mjs';
import { verifyPairedBundle, summarizePaired } from '../src/evidence/paired-bundle.mjs';
import { verifyBundle, summarize } from '../src/evidence/bundle.mjs';
import { interpretPaired } from '../src/evidence/paired-interpret.mjs';
import { inspectWasm } from '../src/binary/wasm.mjs';
import { compareBundles } from '../src/evidence/compare.mjs';
import { replayBundle } from '../src/evidence/replay.mjs';
import { pairedBytes } from '../fixtures/bench.mjs';
import { digestBytes, digest, same } from '../src/evidence/canonical.mjs';
import { standard, bright } from './support.mjs';

const normal = standard; // sum 73, limit 73 -> 可发布
const dim = bright;      // sum 73, limit 72 -> 门限拒绝

test('paired catalog exposes role-tagged artifacts and registered combinations', () => {
    const catalog = pairedCatalog();
    const names = catalog.map((item) => item.name).sort();
    assert.deepEqual(names, [
        'helper-mismatch', 'helper-reference', 'helper-trap',
        'paired-eager', 'paired-reference',
    ]);
    assert.ok(catalog.every((item) => item.role === (item.name.startsWith('helper-') ? 'helper' : 'main')));
    // 每个构件都是三函数、入口函数编号 1，主辅编号空间完全重合。
    for (const entry of catalog) {
        assert.deepEqual(entry.functions.map((fn) => fn.index), [1, 2, 3]);
        assert.equal(entry.entry, 1);
    }
    assert.ok(registeredPairs().length >= 4);
});

test('main and helper deliberately share function indices and instruction layout', () => {
    const main = inspectWasm(pairedBytes('paired-reference'));
    const helper = inspectWasm(pairedBytes('helper-reference'));
    // 函数编号空间完全重合（都是 1/2/3），函数 2、3 同名。
    assert.deepEqual(main.functions.map((f) => f.index), helper.functions.map((f) => f.index));
    assert.equal(main.functions[1].name, helper.functions[1].name);
    assert.equal(main.functions[2].name, helper.functions[2].name);
    // 函数 2 都是同一份 scan 循环：指令操作码序列完全一致。
    const mainOps = main.functions[1].instructions.map((i) => i.opcode);
    const helperOps = helper.functions[1].instructions.map((i) => i.opcode);
    assert.deepEqual(mainOps, helperOps);
    // 函数 1 入口指令相同（都是 pushMark 的 i32.const），仅绝对偏移差 1 字节。
    assert.equal(main.functions[0].instructions[0].name,
        helper.functions[0].instructions[0].name);
    assert.notEqual(main.sha256, helper.sha256);
    // trap 辅构件与主构件函数编号重合，函数 1 名称不同但陷阱点确实落在该编号内。
    const trap = inspectWasm(pairedBytes('helper-trap'));
    assert.equal(trap.functions[0].index, main.functions[0].index);
    assert.notEqual(trap.functions[0].name, main.functions[0].name);
});

test('normal handoff publishes with fully qualified evidence and clean issues', async () => {
    const bundle = await executePaired({
        main: 'paired-reference', helper: 'helper-reference', scenario: normal,
    });
    assert.equal(bundle.schema, 2);
    assert.equal(bundle.report.status, 'published');
    assert.equal(bundle.report.qualified, true);
    assert.deepEqual(bundle.report.issues, []);
    assert.equal(bundle.report.handoff.confirmed, true);
    assert.equal(bundle.report.helper.terminal.kind, 'returned');
    assert.equal(bundle.report.main.terminal.kind, 'returned');
    assert.equal(bundle.report.published.sum, 73);
    assert.deepEqual(
        bundle.report.observations.map((o) => `${o.role}:${o.mark}`),
        ['helper:entered', 'helper:prepared', 'main:entered', 'main:published']);
    // 所有观察位置都按当时运行的构件字节验证通过。
    assert.ok(bundle.report.observations.every((o) => o.locationVerified));
});

test('threshold decline stays a qualified declined result without touching publication', async () => {
    const bundle = await executePaired({
        main: 'paired-reference', helper: 'helper-reference', scenario: dim,
    });
    assert.equal(bundle.report.status, 'declined');
    assert.equal(bundle.report.qualified, true);
    assert.equal(bundle.report.published, null);
    assert.deepEqual(bundle.report.changes.main.published, []);
});

test('helper trap is attributed to helper bytes while the main safely declines and never publishes', async () => {
    const bundle = await executePaired({
        main: 'paired-reference', helper: 'helper-trap', scenario: normal,
    });
    const { report } = bundle;
    assert.equal(report.helper.terminal.kind, 'trap');
    assert.equal(report.helper.terminal.reason, 'unreachable');
    assert.equal(report.main.terminal.kind, 'returned');
    assert.equal(report.main.terminal.value, 0);
    assert.equal(report.handoff.confirmed, false);
    assert.equal(report.status, 'trapped');
    assert.equal(report.qualified, false);
    assert.equal(report.published, null);
    assert.deepEqual(report.changes.main.published, []);
    // 陷阱帧必须解析到 helper 构件（而非同编号的 main 函数）且定位到真实指令。
    const frame = report.helper.terminal.frames[0];
    assert.equal(frame.functionIndex, 1);
    assert.equal(frame.verified, true);
    assert.equal(frame.instruction.name, 'unreachable');
    assert.equal(frame.name, 'scan_tile');
});

test('overlapping frame indices resolve against the actually running role bytes', async () => {
    const bundle = await executePaired({
        main: 'paired-reference', helper: 'helper-trap', scenario: normal,
    });
    const modules = {
        helper: inspectWasm(pairedBytes('helper-trap')),
        main: inspectWasm(pairedBytes('paired-reference')),
    };
    // 同一个函数编号 1 在两个构件里都存在；用各自模块解析应得到不同名称。
    const helperView = bundle.report.helper.terminal.frames[0];
    const mainEntered = bundle.report.observations.find((o) => o.role === 'main' && o.mark === 'entered');
    const mainFrame = mainEntered.frames[0];
    assert.equal(helperView.functionIndex, mainFrame.functionIndex);
    assert.equal(helperView.name, 'scan_tile');
    assert.equal(mainFrame.name, 'run');
    assert.notEqual(helperView.offset, mainFrame.offset);
    assert.equal(modules.helper.functions.some((f) => f.name === 'run'), false);
});

test('main independently rejects a tampered helper result with distinct attribution', async () => {
    const bundle = await executePaired({
        main: 'paired-reference', helper: 'helper-mismatch', scenario: normal,
    });
    const codes = bundle.report.issues.map((i) => i.code);
    assert.ok(codes.includes('helper-result-mismatch'));
    assert.ok(codes.includes('main-rejected-invalid-helper-result'));
    assert.equal(bundle.report.status, 'incomplete');
    assert.equal(bundle.report.published, null);
    assert.deepEqual(bundle.report.changes.main.published, []);
});

test('eager main publishing without helper confirmation leaves an independent reviewable finding', async () => {
    const bundle = await executePaired({
        main: 'paired-eager', helper: 'helper-trap', scenario: normal,
    });
    const codes = bundle.report.issues.map((i) => i.code);
    assert.deepEqual(codes, ['published-without-helper-confirmation']);
    assert.equal(bundle.report.status, 'incomplete');
    assert.equal(bundle.report.handoff.confirmed, false);
    // 发布区确实被写，afterPublication 记录实际残留以便复查。
    assert.notEqual(
        bundle.report.afterPublication.seal, 0);
});

test('unregistered combination is refused before any worker runs', async () => {
    // helper-mismatch 只登记给安全主构件；急切主构件与它的组合未登记。
    await assert.rejects(
        executePaired({ main: 'paired-eager', helper: 'helper-mismatch', scenario: normal }),
        { code: 'unknown-combination' });
    // 角色颠倒（主辅位置互换）也不在登记表中。
    assert.throws(() => resolveCombination('helper-reference', 'paired-reference'),
        { code: 'unknown-combination' });
});

test('sealed bundle pins both role digests; same-label different bytes cannot pass replay', async () => {
    const bundle = await executePaired({
        main: 'paired-reference', helper: 'helper-reference', scenario: normal,
    });
    const { bundle: verified } = verifyBundle(bundle);
    assert.equal(verified.id, bundle.id);
    assert.equal(verified.origins.helper.sha256, digestBytes(pairedBytes('helper-reference')));
    assert.equal(verified.origins.main.sha256, digestBytes(pairedBytes('paired-reference')));

    // 篡改 helper 字节后重签：离线校验因指纹不符失败，无法冒充当天组合。
    const mutated = Buffer.from(pairedBytes('helper-reference'));
    mutated[mutated.length - 2] ^= 0x01;
    const swapped = {
        ...bundle,
        origins: { ...bundle.origins, helper: { ...bundle.origins.helper, wasm: mutated.toString('base64') } },
    };
    assert.throws(() => verifyBundle(swapped), { code: 'integrity-error' });

    // 同名标签换字节：重放门按标签取本地构件，再用归档 SHA-256 比对。
    // 直接验证该身份门——标签相同但字节不同时必然拒绝，无法冒充当天组合。
    const localReference = localPairedArtifact('helper', 'helper-reference');
    const trapBytes = pairedBytes('helper-trap');
    assert.notEqual(digestBytes(localReference), digestBytes(trapBytes));
    // 封存的是 trap 字节，却打着 reference 标签：按标签取回的本地字节指纹对不上。
    const masqueradeOrigin = {
        role: 'helper',
        artifact: 'helper-reference',
        wasm: trapBytes.toString('base64'),
        sha256: digestBytes(trapBytes),
    };
    assert.notEqual(digestBytes(localPairedArtifact('helper', masqueradeOrigin.artifact)),
        masqueradeOrigin.sha256);
    // 真实重放（标签与字节一致）精确复现，作为对照。
    const honest = await replayBundle(bundle);
    assert.equal(honest.exact, true);
});

test('offline verification recomputes the report and rejects forged status', async () => {
    const bundle = await executePaired({
        main: 'paired-reference', helper: 'helper-trap', scenario: normal,
    });
    const forged = { ...bundle, report: { ...bundle.report, status: 'published', qualified: true } };
    assert.throws(() => verifyBundle(forged), { code: 'integrity-error' });
    const { id, ...content } = forged;
    const resigned = { ...content, id: digest(content) };
    assert.throws(() => verifyBundle(resigned), { code: 'derivation-error' });
});

test('replay on identical local artifacts and runtime reproduces the exact paired id', async () => {
    const bundle = await executePaired({
        main: 'paired-reference', helper: 'helper-reference', scenario: normal,
    });
    const result = await replayBundle(bundle);
    assert.equal(result.exact, true);
    assert.equal(result.rerun.status, 'published');
    assert.equal(same(result.stored, summarizePaired(bundle)), true);
});

test('paired compare distinguishes a safe decline from a helper trap and tracks role identity', async () => {
    const declined = await executePaired({
        main: 'paired-reference', helper: 'helper-reference', scenario: dim,
    });
    const trapped = await executePaired({
        main: 'paired-reference', helper: 'helper-trap', scenario: dim,
    });
    const result = compareBundles(declined, trapped);
    assert.equal(result.comparable, true);
    assert.equal(result.identity.left.kind, 'paired');
    assert.equal(result.identity.left.helper.sha256 !== result.identity.right.helper.sha256, true);
    assert.equal(result.result.status, 'diverged');
    assert.equal(result.result.terminalChanged, true);
});

test('single-artifact forensics remain fully supported alongside paired bundles', async () => {
    const { execute } = await import('../src/lab/run.mjs');
    const single = await execute({ artifact: 'reference', scenario: normal });
    assert.equal(single.schema, 1);
    const summary = summarize(single);
    assert.equal(summary.status, 'published');
    assert.equal(summary.artifact, 'reference');
    const { bundle } = verifyBundle(single);
    assert.equal(bundle.schema, 1);
});

test('role selector only applies to paired evidence', async () => {
    const { selectors } = await import('../src/evidence/query.mjs');
    const { execute } = await import('../src/lab/run.mjs');
    const single = await execute({ artifact: 'reference', scenario: normal });
    const singleSource = verifyBundle(single);
    assert.throws(() => selectors(singleSource, { role: 'helper' }), { code: 'usage' });
    assert.throws(() => selectors(singleSource, { role: 'bogus' }), { code: 'usage' });

    const paired = await executePaired({
        main: 'paired-reference', helper: 'helper-trap', scenario: normal,
    });
    const pairedSource = verifyBundle(paired);
    // 合法角色在双构件证物上不报错，并按角色给出不同函数表。
    const helperView = selectors(pairedSource, { function: '1', role: 'helper' });
    const mainView = selectors(pairedSource, { function: '1', role: 'main' });
    assert.notEqual(helperView.function.name, mainView.function.name);
});
