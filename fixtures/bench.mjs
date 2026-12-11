
import { publishedMagic } from '../src/protocol.mjs';

const flavors = Object.freeze({
    reference: { names: true },
    early: { names: true, early: true },
    interrupted: { names: true, trap: true },
    quiet: { names: true, quiet: true },
    shifted: { relocate: true },
    inaccurate: { names: true, mismatch: true },
    stalled: { names: true, stalled: true },
    overfull: { names: true, overfull: true },
});

const I32 = 0x7f;
const VOID = 0x40;
const END = 0x0b;

function leb(n) {
    const bytes = [];
    do {
        const byte = n & 127;
        n >>>= 7;
        bytes.push(byte | (n ? 128 : 0));
    } while (n);
    return bytes;
}

function signed(n) {
    const bytes = [];
    while (true) {
        const byte = n & 127;
        n >>= 7;
        const last = (n === 0 && (byte & 64) === 0) || (n === -1 && (byte & 64) !== 0);
        bytes.push(byte | (last ? 0 : 128));
        if (last) return bytes;
    }
}

const str = (s) => {
    const bytes = [...Buffer.from(s)];
    return [...leb(bytes.length), ...bytes];
};
const vec = (...items) => [...leb(items.length), ...items.flat()];
const chunk = (bytes) => [...leb(bytes.length), ...bytes];
const section = (n, body) => [n, ...chunk(body)];
const type = (args, results) => [0x60, ...vec(...args), ...vec(...results)];
const local = (i) => [0x20, ...leb(i)];
const set = (i) => [0x21, ...leb(i)];
const constant = (n) => [0x41, ...signed(n)];
const call = (i) => [0x10, ...leb(i)];
const pushMark = (tag, address, length) =>
    [...constant(tag), ...constant(address), ...length, ...call(0)];
const i32Store = (address, value) => [...constant(address), ...value, 0x36, 2, 0];
const emitBody = (locals, instructions) => chunk([
    ...(locals === 0 ? [0] : [1, locals, I32]),
    ...instructions,
    END,
]);

function scan() {
    // count and index are unsigned. The host only supplies one tile's input region.
    return emitBody(2, [
        0x02, VOID,
        0x03, VOID,
        ...local(1), ...local(0), 0x4f, 0x0d, 1,
        ...local(2), ...constant(16), ...local(1), 0x6a, 0x2d, 0, 0, 0x6a, ...set(2),
        ...local(1), ...constant(1), 0x6a, ...set(1),
        0x0c, 0,
        END, END,
        ...local(2),
    ]);
}

function publish(flavor) {
    return emitBody(0, [
        ...i32Store(256, local(0)),
        ...i32Store(260, flavor.mismatch ? [...local(1), ...constant(1), 0x6a] : local(1)),
        ...i32Store(264, local(2)),
        ...i32Store(268, constant(publishedMagic)),
        ...pushMark(3, 256, constant(16)),
    ]);
}

// 双构件主构件的发布函数：只写字节，观察标记由 run 在调用后统一发出，避免重复。
function pairedPublish() {
    return emitBody(0, [
        ...i32Store(256, local(0)),
        ...i32Store(260, local(1)),
        ...i32Store(264, local(2)),
        ...i32Store(268, constant(publishedMagic)),
    ]);
}

function run(flavor) {
    const prepare = [
        ...i32Store(128, local(0)),
        ...i32Store(132, local(3)),
        ...i32Store(136, local(2)),
        ...i32Store(140, constant(0)),
    ];
    const commit = [...local(0), ...local(3), ...local(2), ...call(3)];
    let refusal;
    if (flavor.early) refusal = [...commit, 0x00];
    else if (flavor.trap) refusal = [0x00];
    else refusal = [...pushMark(4, 128, constant(16)), ...constant(0), 0x0f];
    return emitBody(1, [
        ...(flavor.relocate ? Array(24).fill(0x01) : []),
        ...pushMark(1, 16, local(0)),
        ...(flavor.overfull ? Array.from({length: 18}, () => pushMark(1, 16, local(0))).flat() : []),
        ...(flavor.stalled ? [0x03, VOID, 0x0c, 0, END] : []),
        ...local(0), ...call(2), ...set(3),
        ...prepare,
        ...(flavor.quiet ? [] : pushMark(2, 128, constant(16))),
        ...local(3), ...local(1), 0x4b, 0x04, VOID,
        ...refusal, END,
        ...commit,
        ...constant(1),
    ]);
}

export const flavorsAvailable = Object.freeze(Object.keys(flavors));

// 双构件台架：辅构件承担图块累计，主构件保留发布决定。两个角色都导出 run 且都
// 只有三个本地函数，编号 1–3 完全重合；辅构件默认保留与主构件相同的函数名称，
// 因此仅靠编号、名称或文件偏移无法区分角色，身份只能以实际字节的 SHA-256 绑定。
const helperNames = vec([0, ...str('observe')], [1, ...str('scan_tile')],
    [2, ...str('accumulate')], [3, ...str('install_result')]);

const mainNames = vec([0, ...str('observe')], [1, ...str('run')],
    [2, ...str('accumulate')], [3, ...str('install_result')]);

function helperScan() {
    // 与单构件 scan_tile 完全相同的循环体，保证主辅两构件在函数 1 的入口偏移一致。
    return scan();
}

function helperInstall() {
    // 与单构件 publish 相同的四条 i32.store，写入草稿区而非发布区。
    // 末字写 1 作为辅构件"已确认"标志；未交接时该字保持零，主构件据此拒绝。
    return emitBody(0, [
        ...i32Store(128, local(0)),
        ...i32Store(132, local(1)),
        ...i32Store(136, local(2)),
        ...i32Store(140, constant(1)),
    ]);
}

function helperRunOk() {
    return emitBody(1, [
        ...pushMark(1, 16, local(0)),
        ...local(0), ...call(2), ...set(3),
        ...local(0), ...local(3), ...local(2), ...call(3),
        ...pushMark(2, 128, constant(16)),
        ...constant(1),
    ]);
}

function helperRunTrap() {
    // 入口指令序列与主构件 run 的 pushMark 相同，使函数 1 的文件偏移跨构件重合，
    // 随后立即 unreachable，累计在确认前中止。
    return emitBody(1, [
        ...pushMark(1, 16, local(0)),
        0x00,
    ]);
}

function helperRunMismatch() {
    // 正常返回，但累计总量被加一，主构件的独立复核必须能识别。
    return emitBody(1, [
        ...pushMark(1, 16, local(0)),
        ...local(0), ...call(2), ...set(3),
        ...local(0), ...local(3), ...constant(1), 0x6a, ...local(2), ...call(3),
        ...pushMark(2, 128, constant(16)),
        ...constant(1),
    ]);
}

function pairedInstallDraft() {
    // 主构件自带的独立累计：与辅构件 scan_tile 相同的循环，函数编号同为 2，
    // 指令布局刻意保持一致，使两构件在函数 2 的文件偏移上也发生重合。
    return scan();
}

function pairedRun(flavor) {
    // 本地 3：主构件调用自身函数 2 独立重算的累计值；
    // 本地 4：从草稿区 132 读回的辅构件累计值；本地 5：140 的辅构件确认标志。
    // 每道检查都是独立、栈平衡的 void if 块，命中即 return 0。
    const recompute = [...local(0), ...call(2), ...set(3)];
    const receive = [...constant(132), 0x28, 2, 0, ...set(4),
        ...constant(140), 0x28, 2, 0, ...set(5)];
    const receiveSum = [...constant(132), 0x28, 2, 0, ...set(4)];
    const refuseBlock = [...pushMark(4, 128, constant(16)), ...constant(0), 0x0f, END];
    // 门限拒绝：先压独立累计值(a)再压门限(b)，gt_u 计算 a>b，即 sum 超过 limit。
    const overLimit = [...local(3), ...local(1), 0x4b, 0x04, VOID, ...refuseBlock];
    if (flavor === 'paired-eager') {
        // 不检查确认标志，也不复核辅构件结果，仅凭输入侧门限就发布——独立判断缺失。
        return emitBody(2, [
            ...pushMark(1, 16, local(0)),
            ...recompute,
            ...receiveSum,
            ...overLimit,
            ...local(0), ...local(4), ...local(2), ...call(3),
            ...pushMark(3, 256, constant(16)),
            ...constant(1),
        ]);
    }
    return emitBody(3, [
        ...pushMark(1, 16, local(0)),
        ...recompute,
        ...receive,
        ...local(5), 0x45, 0x04, VOID, ...refuseBlock,
        ...local(4), ...local(3), 0x47, 0x04, VOID, ...refuseBlock,
        ...overLimit,
        ...local(0), ...local(4), ...local(2), ...call(3),
        ...pushMark(3, 256, constant(16)),
        ...constant(1),
    ]);
}

function moduleBytes({ runBody, body2, body3, labels, functionTypes }) {
    const types = section(1, vec(
        type([I32, I32, I32], []),
        type([I32, I32, I32], [I32]),
        type([I32], [I32]),
    ));
    const imports = section(2, vec([...str('lab'), ...str('observe'), 0, 0]));
    const functions = section(3, vec(...functionTypes));
    const memory = section(5, vec([1, 1, 1]));
    const exports = section(7, vec([...str('memory'), 2, 0], [...str('run'), 0, 1]));
    const bodies = section(10, vec(runBody, body2, body3));
    const names = section(0, [...str('name'), 1, ...chunk(labels)]);
    return Buffer.from([0, 97, 115, 109, 1, 0, 0, 0,
        ...types, ...imports, ...functions, ...memory, ...exports, ...bodies, ...names]);
}

const pairedBuilders = Object.freeze({
    'helper-reference': () => moduleBytes({
        runBody: helperRunOk(), body2: helperScan(), body3: helperInstall(),
        labels: helperNames, functionTypes: [1, 2, 0],
    }),
    'helper-trap': () => moduleBytes({
        runBody: helperRunTrap(), body2: helperScan(), body3: helperInstall(),
        labels: helperNames, functionTypes: [1, 2, 0],
    }),
    'helper-mismatch': () => moduleBytes({
        runBody: helperRunMismatch(), body2: helperScan(), body3: helperInstall(),
        labels: helperNames, functionTypes: [1, 2, 0],
    }),
    'paired-reference': () => moduleBytes({
        runBody: pairedRun('paired-reference'), body2: pairedInstallDraft(),
        body3: pairedPublish(), labels: mainNames, functionTypes: [1, 2, 0],
    }),
    'paired-eager': () => moduleBytes({
        runBody: pairedRun('paired-eager'), body2: pairedInstallDraft(),
        body3: pairedPublish(), labels: mainNames, functionTypes: [1, 2, 0],
    }),
});

// 已登记的主/辅构件组合。只有出现在这里的成对 SHA-256 才允许进入双构件执行，
// 换了字节但沿用同名标签的构件无法冒充当天封存时使用的组合。
export const registeredCombinations = Object.freeze([
    Object.freeze({ main: 'paired-reference', helper: 'helper-reference' }),
    Object.freeze({ main: 'paired-reference', helper: 'helper-trap' }),
    Object.freeze({ main: 'paired-reference', helper: 'helper-mismatch' }),
    Object.freeze({ main: 'paired-eager', helper: 'helper-reference' }),
    Object.freeze({ main: 'paired-eager', helper: 'helper-trap' }),
]);

export const pairedAvailable = Object.freeze(Object.keys(pairedBuilders));

export function pairedBytes(name) {
    if (!Object.hasOwn(pairedBuilders, name)) return null;
    return pairedBuilders[name]();
}

export function fixtureBytes(flavorName) {
    if (Object.hasOwn(pairedBuilders, flavorName)) return pairedBuilders[flavorName]();
    if (!Object.hasOwn(flavors, flavorName)) return null;
    const flavor = flavors[flavorName];
    const types = section(1, vec(
        type([I32, I32, I32], []),
        type([I32, I32, I32], [I32]),
        type([I32], [I32]),
    ));
    const imports = section(2, vec([...str('lab'), ...str('observe'), 0, 0]));
    const functions = section(3, vec(1, 2, 0));
    const memory = section(5, vec([1, 1, 1]));
    const exports = section(7, vec([...str('memory'), 2, 0], [...str('run'), 0, 1]));
    const bodies = section(10, vec(run(flavor), scan(), publish(flavor)));
    const labels = vec([0, ...str('observe')], [1, ...str('scan_tile')],
        [2, ...str('accumulate')], [3, ...str('install_result')]);
    const names = flavor.names ? section(0, [...str('name'), 1, ...chunk(labels)]) : [];
    return Buffer.from([0, 97, 115, 109, 1, 0, 0, 0,
        ...types, ...imports, ...functions, ...memory, ...exports, ...bodies, ...names]);
}

