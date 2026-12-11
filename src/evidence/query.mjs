
import { Buffer } from 'node:buffer';
import { insist, memory, integer } from '../protocol.mjs';
import { summarize } from './bundle.mjs';
import { instructionWindow } from '../binary/instructions.mjs';

function parseNumber(value, name, min, max) {
    insist(typeof value === 'string' && /^(?:0|[1-9]\d{0,9})$/u.test(value), 'usage',
        name + ' 须为十进制整数。');
    return integer(Number(value), min, max, name, 'usage');
}

export function actualOptions(values) {
    const options = {};
    if (values['timeout-ms'] !== undefined) {
        options.timeoutMs = parseNumber(values['timeout-ms'], '超时', 100, 5000);
    }
    if (values.radius !== undefined) options.radius = parseNumber(values.radius, '扫描半径', 1, 4);
    if (values.limit !== undefined) options.limit = parseNumber(values.limit, '每页条数', 1, 50);
    if (values.after !== undefined) options.after = values.after;
    return options;
}

// 双构件证物携带两个模块；单构件只有一个。统一为按角色取模块与原始字节。
function moduleView(source, role) {
    if (source.bundle.schema === 2) {
        const selected = role ?? 'main';
        insist(selected === 'main' || selected === 'helper', 'usage',
            '角色只能是 main 或 helper。');
        return {
            module: source.modules[selected],
            bytes: Buffer.from(source.bundle.origins[selected].wasm, 'base64'),
            role: selected,
        };
    }
    insist(role === undefined, 'usage', '单构件证物没有角色维度。');
    return { module: source.module, bytes: Buffer.from(source.bundle.origin.wasm, 'base64'), role: null };
}

function stageDetails(source, stringIndex, role) {
    const choice = parseNumber(stringIndex, '阶段序号', 1, 16);
    const event = source.bundle.report.observations.find((item) => item.ordinal === choice);
    insist(event, 'not-found', '找不到相应阶段。', { choice });
    const view = moduleView(source, role ?? event.role);
    const sites = event.frames.map((site) => {
        if (!site.verified) return { site, nearby: null };
        const range = view.module.functions.find((item) => item.index === site.functionIndex);
        const low = Math.max(range.instructionStart, site.offset - 4);
        const high = Math.min(range.end, site.offset + 5);
        return {
            site,
            nearby: { fileOffset: low, hex: view.bytes.subarray(low, high).toString('hex') },
            instructions: instructionWindow(range.instructions, site.offset),
        };
    });
    return {
        id: source.bundle.id,
        eventRole: event.role,
        resolvedRole: view.role,
        event,
        sites,
    };
}

function functionDetails(source, stringIndex, role) {
    const index = parseNumber(stringIndex, '函数索引', 1, 64);
    const view = moduleView(source, role);
    const selected = view.module.functions.find((entry) => entry.index === index);
    insist(selected, 'not-found', '该构件没有相应的本地函数。', { index, role: view.role });
    const observations = source.bundle.report.observations
        .filter((point) => point.role === (view.role ?? point.role)
            || view.role === null)
        .filter((point) => point.frames.some((site) => site.functionIndex === index && site.verified))
        .map(({ ordinal, mark, role: pointRole }) => ({ ordinal, mark, role: pointRole }));
    const terminalSource = view.role === 'helper'
        ? source.bundle.report.helper.terminal
        : source.bundle.report.main?.terminal ?? source.bundle.report.terminal;
    const terminal = terminalSource.frames?.filter((site) =>
        site.functionIndex === index && site.verified) ?? [];
    const origin = source.bundle.schema === 2
        ? source.bundle.origins[view.role].sha256
        : source.bundle.origin.sha256;
    return {
        id: source.bundle.id,
        role: view.role,
        originSha256: origin,
        function: selected,
        observations,
        terminal,
    };
}

function regionDetails({ bundle }, region) {
    insist(Object.hasOwn(memory, region), 'usage', '未知的内存区域。', { regions: Object.keys(memory) });
    if (bundle.schema === 2) {
        // 双构件分别给出两个角色运行前后的区域快照与连续变化区间。
        const pick = (role) => {
            const section = bundle.capture[role];
            return {
                role,
                before: section.before[region],
                after: section.after[region],
                changes: bundle.report.changes[role][region],
                seenAt: bundle.report.observations.filter((entry) =>
                    entry.role === role && entry.region === region)
                    .map(({ ordinal, mark }) => ({ ordinal, mark })),
            };
        };
        return {
            id: bundle.id,
            kind: 'paired',
            zone: region,
            address: memory[region].address,
            handoff: region === 'draft' ? bundle.report.handoff : undefined,
            roles: { helper: pick('helper'), main: pick('main') },
        };
    }
    return {
        id: bundle.id,
        zone: region,
        address: memory[region].address,
        before: bundle.capture.before[region],
        after: bundle.capture.after[region],
        changes: bundle.report.changes[region],
        seenAt: bundle.report.observations.filter((entry) =>
            entry.region === region).map(({ ordinal, mark }) => ({ ordinal, mark })),
    };
}

export function selectors(source, values) {
    const choices = [values.stage, values.function, values.region].filter((item) => item !== undefined);
    insist(choices.length <= 1, 'usage', '一次查询只能选择一个细查视图。');
    // 角色维度只属于双构件证物；单构件传 --role 一律拒绝，避免静默忽略。
    if (values.role !== undefined) {
        insist(values.role === 'main' || values.role === 'helper', 'usage',
            '角色只能是 main 或 helper。');
        insist(source.bundle.schema === 2, 'usage', '单构件证物没有角色维度。');
    }
    if (values.stage !== undefined) return stageDetails(source, values.stage, values.role);
    if (values.function !== undefined) return functionDetails(source, values.function, values.role);
    if (values.region !== undefined) return regionDetails(source, values.region);
    const { bundle, module } = source;
    if (bundle.schema === 2) {
        return { summary: summarize(bundle), report: bundle.report, modules: source.modules };
    }
    return { summary: summarize(bundle), report: bundle.report, module };
}
