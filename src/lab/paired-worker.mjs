
import { parentPort, workerData } from 'node:worker_threads';
import { memory, marks, maxMarks, insist, EvidenceError } from '../protocol.mjs';
import { wasmFrames } from '../binary/wasm.mjs';

function recordMemory(access) {
    const result = {};
    for (const [name, { address, bytes }] of Object.entries(memory)) {
        result[name] = Buffer.from(new Uint8Array(access.buffer, address, bytes)).toString('hex');
    }
    return result;
}

function initialize(access, input) {
    const { address, bytes } = memory.input;
    const target = new Uint8Array(access.buffer, address, bytes);
    target.fill(0);
    target.set(input.pixels);
}

function recognizeTrap(error) {
    const candidates = [
        ['unreachable', /unreachable/u],
        ['memory-out-of-bounds', /memory access out of bounds/u],
        ['integer-divide-by-zero', /divide by zero/u],
        ['integer-overflow', /unrepresentable|integer overflow/u],
        ['stack-exhausted', /maximum call stack/u],
    ];
    const message = error.message.toLowerCase();
    return candidates.find(([, pattern]) => pattern.test(message))?.[0] ?? 'other-wasm-trap';
}

// 每个角色持有独立的 Wasm 实例与帧解析身份。函数编号和文件偏移在主辅之间重合，
// 因此观察与陷阱必须带着角色标签，回查时才能定位到当时真正运行的构件字节。
function makeObserver(role, instanceRef, events) {
    return function observe(tag, address, length) {
        insist(events.length < maxMarks, 'trace-budget', '采集超过台架阶段预算。');
        const point = marks[tag];
        insist(point && instanceRef.current, 'observer-contract', '组件发出未知阶段或过早观察。');
        const zone = memory[point.region];
        const expectedBytes = point.region === 'input' ? instanceRef.inputLength : zone.bytes;
        insist(address === zone.address && length === expectedBytes, 'observer-contract',
            '阶段读取的区域与台架协议不一致。', { role, tag, address, length });
        const bytes = Buffer.from(
            new Uint8Array(instanceRef.current.exports.memory.buffer, address, length));
        events.push({
            ordinal: events.length + 1,
            role,
            tag,
            address,
            bytes: bytes.toString('hex'),
            frames: wasmFrames(new Error().stack),
        });
    };
}

async function runRole({ role, binary, input }) {
    const instanceRef = { current: null, inputLength: input.pixels.length };
    const events = [];
    const linked = await WebAssembly.instantiate(binary, {
        lab: { observe: makeObserver(role, instanceRef, events) },
    });
    const instance = linked.instance;
    instanceRef.current = instance;
    initialize(instance.exports.memory, input);
    const before = recordMemory(instance.exports.memory);
    let terminal;
    try {
        const value = instance.exports.run(input.pixels.length, input.limit, input.slot);
        terminal = { kind: 'returned', value };
    } catch (error) {
        if (error instanceof WebAssembly.RuntimeError || error instanceof RangeError) {
            terminal = { kind: 'trap', reason: recognizeTrap(error), frames: wasmFrames(error.stack) };
        } else if (error instanceof EvidenceError) {
            terminal = { kind: 'interrupted', reason: error.code, frames: wasmFrames(error.stack) };
        } else {
            throw error;
        }
    }
    const after = recordMemory(instance.exports.memory);
    return { role, before, after, events, terminal, instance };
}

// 辅构件只把结果写在自己的草稿区。只有它正常返回时，宿主才把草稿区交接给主构件，
// 并写入确认标志；陷阱或中断时不交接，主构件读到的是零，确认标志保持未确认。
function handoff(from, to, helperTerminal) {
    const draft = memory.draft;
    const target = new Uint8Array(to.exports.memory.buffer, draft.address, draft.bytes);
    target.fill(0);
    let confirmed = false;
    if (helperTerminal.kind === 'returned') {
        target.set(new Uint8Array(from.exports.memory.buffer, draft.address, draft.bytes));
        confirmed = true;
    }
    return {
        confirmed,
        draft: Buffer.from(target).toString('hex'),
    };
}

async function capturePaired({ mainBinary, helperBinary, input }) {
    const helperState = await runRole({ role: 'helper', binary: helperBinary, input });

    const mainRef = { current: null, inputLength: input.pixels.length };
    const mainEvents = [];
    const mainLinked = await WebAssembly.instantiate(mainBinary, {
        lab: { observe: makeObserver('main', mainRef, mainEvents) },
    });
    const mainInstance = mainLinked.instance;
    mainRef.current = mainInstance;
    initialize(mainInstance.exports.memory, input);
    const mainBefore = recordMemory(mainInstance.exports.memory);
    const handoffRecord = handoff(helperState.instance, mainInstance, helperState.terminal);

    let mainTerminal;
    try {
        const value = mainInstance.exports.run(input.pixels.length, input.limit, input.slot);
        mainTerminal = { kind: 'returned', value };
    } catch (error) {
        if (error instanceof WebAssembly.RuntimeError || error instanceof RangeError) {
            mainTerminal = { kind: 'trap', reason: recognizeTrap(error), frames: wasmFrames(error.stack) };
        } else if (error instanceof EvidenceError) {
            mainTerminal = { kind: 'interrupted', reason: error.code, frames: wasmFrames(error.stack) };
        } else {
            throw error;
        }
    }
    const mainAfter = recordMemory(mainInstance.exports.memory);

    const helperEvents = helperState.events;
    // 两个角色各自从 1 编号；合并为一条全局连续序列，角色标签保留归属。
    const events = [...helperEvents, ...mainEvents].map((event, index) => ({
        ...event,
        ordinal: index + 1,
    }));
    return {
        helper: {
            before: helperState.before,
            after: helperState.after,
            events: helperEvents.map((event, index) => ({ ...event, ordinal: index + 1 })),
            terminal: helperState.terminal,
        },
        main: {
            before: mainBefore,
            after: mainAfter,
            events: mainEvents.map((event, index) => ({
                ...event, ordinal: helperEvents.length + index + 1,
            })),
            terminal: mainTerminal,
        },
        handoff: handoffRecord,
        events,
    };
}

try {
    parentPort.postMessage({ capture: await capturePaired(workerData) });
} catch (error) {
    parentPort.postMessage({ error: { code: 'runtime-failure', message: error.message } });
}
