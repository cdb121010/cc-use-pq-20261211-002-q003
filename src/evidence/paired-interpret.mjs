
import { describeFrame } from '../binary/wasm.mjs';
import { frameChain } from '../binary/instructions.mjs';
import {
    marks, memory, maxMarks, insist, integer, shape, isHex, outputWord, publishedMagic,
} from '../protocol.mjs';

const regionNames = Object.keys(memory);
const terminalKinds = new Set(['returned', 'trap', 'interrupted']);
const trapReasons = new Set([
    'unreachable', 'memory-out-of-bounds', 'integer-divide-by-zero',
    'integer-overflow', 'stack-exhausted', 'other-wasm-trap',
]);
const interruptions = new Set(['trace-budget', 'observer-contract']);
const roles = Object.freeze(['helper', 'main']);

function checkedFrames(value, moduleByRole, role) {
    insist(Array.isArray(value) && value.length <= 12, 'invalid-evidence', '运行帧向量无效。');
    const module = moduleByRole[role];
    return value.map((item) => {
        shape(item, ['functionIndex', 'offset'], [], 'Wasm 运行帧', 'invalid-evidence');
        const index = integer(item.functionIndex, 0, 100_000, '函数编号', 'invalid-evidence');
        const offset = integer(item.offset, 0, 2 ** 32 - 1, '文件偏移', 'invalid-evidence');
        // 关键：帧按其角色当时真正运行的构件字节解析，而不是按函数编号全局匹配。
        return describeFrame(index, offset, module);
    });
}

function readSnapshot(snapshot, label) {
    shape(snapshot, regionNames, [], label, 'invalid-evidence');
    for (const zone of regionNames) {
        insist(isHex(snapshot[zone], memory[zone].bytes), 'invalid-evidence',
            label + ' 的区域字节无效。', { zone });
    }
    return snapshot;
}

function readTerminal(value, moduleByRole, role) {
    insist(value !== null && typeof value === 'object' && terminalKinds.has(value.kind),
        'invalid-evidence', '未知结束类型。');
    if (value.kind === 'returned') {
        shape(value, ['kind', 'value'], [], '正常返回', 'invalid-evidence');
        return {
            kind: value.kind,
            value: integer(value.value, -(2 ** 31), 2 ** 31 - 1, '返回码', 'invalid-evidence'),
        };
    }
    shape(value, ['kind', 'reason', 'frames'], [], '提前终止', 'invalid-evidence');
    const reasons = value.kind === 'trap' ? trapReasons : interruptions;
    insist(reasons.has(value.reason), 'invalid-evidence', '终止原因无效。');
    const frames = checkedFrames(value.frames, moduleByRole, role);
    return { kind: value.kind, reason: value.reason, frames, attributionIssue: frameChain(frames, moduleByRole[role]) };
}

function readRoleEvents(events, indexOffset, moduleByRole, role, input) {
    const out = [];
    for (const event of events) {
        shape(event, ['ordinal', 'role', 'tag', 'address', 'bytes', 'frames'], [],
            '阶段事件', 'invalid-evidence');
        insist(event.role === role, 'invalid-evidence', '事件角色与分段不一致。');
        insist(event.ordinal === indexOffset + out.length + 1, 'invalid-evidence',
            '观测序列不是连续提交。');
        const descriptor = marks[event.tag];
        insist(descriptor && Number.isInteger(event.tag), 'invalid-evidence', '报告包含未知阶段。');
        const zone = memory[descriptor.region];
        const count = descriptor.region === 'input' ? input.pixels.length : zone.bytes;
        insist(event.address === zone.address && isHex(event.bytes, count),
            'invalid-evidence', '阶段读出的区域不一致。');
        const frames = checkedFrames(event.frames, moduleByRole, role);
        const attributionIssue = frameChain(frames, moduleByRole[role], 0);
        out.push({
            ordinal: event.ordinal,
            role,
            mark: descriptor.name,
            region: descriptor.region,
            address: zone.address,
            bytes: event.bytes,
            frames,
            locationVerified: attributionIssue === null,
            attributionIssue,
        });
    }
    return out;
}

function changedRanges(before, after) {
    const left = Buffer.from(before, 'hex');
    const right = Buffer.from(after, 'hex');
    const ranges = [];
    let start = -1;
    for (let index = 0; index <= left.length; index++) {
        const changed = index !== left.length && left[index] !== right[index];
        if (changed && start === -1) {
            start = index;
        } else if (!changed && start >= 0) {
            ranges.push({
                offset: start,
                before: left.subarray(start, index).toString('hex'),
                after: right.subarray(start, index).toString('hex'),
            });
            start = -1;
        }
    }
    return ranges;
}

function expectedWord(input, seal) {
    return {
        count: input.pixels.length,
        sum: input.pixels.reduce((sum, pixel) => sum + pixel, 0),
        slot: input.slot,
        seal,
    };
}

function matchWord(left, right) {
    return left.count === right.count && left.sum === right.sum
        && left.slot === right.slot && left.seal === right.seal;
}

function roleChanges(roleSection) {
    return Object.fromEntries(regionNames.map((zone) =>
        [zone, changedRanges(roleSection.before[zone], roleSection.after[zone])]));
}

function interpretHelper(section, moduleByRole, input) {
    const issues = [];
    const before = readSnapshot(section.before, '辅构件运行前快照');
    const after = readSnapshot(section.after, '辅构件运行后快照');
    const events = readRoleEvents(section.events, 0, moduleByRole, 'helper', input);
    const terminal = readTerminal(section.terminal, moduleByRole, 'helper');
    const pixelBytes = Buffer.from(input.pixels).toString('hex');
    const expectedInput = Buffer.alloc(memory.input.bytes);
    expectedInput.set(input.pixels);
    if (before.input !== expectedInput.toString('hex')) issues.push({ code: 'initial-input-mismatch', role: 'helper' });
    if (before.input !== after.input) issues.push({ code: 'input-mutated', role: 'helper' });
    for (const zone of ['draft', 'published']) {
        if (before[zone] !== '00'.repeat(memory[zone].bytes)) {
            issues.push({ code: 'initial-result-not-empty', role: 'helper', zone });
        }
    }
    let previous = null;
    let prepared = null;
    for (const event of events) {
        if (!event.locationVerified) {
            issues.push({ code: 'unproven-observation-site', role: 'helper', ordinal: event.ordinal });
        }
        const allowed = previous === null ? event.mark === 'entered' : event.mark === 'prepared';
        if (!allowed) issues.push({ code: 'unexpected-stage-order', role: 'helper', ordinal: event.ordinal });
        if (event.mark === 'entered' && event.bytes !== pixelBytes) {
            issues.push({ code: 'observed-input-mismatch', role: 'helper', ordinal: event.ordinal });
        }
        if (event.mark === 'prepared') {
            prepared = outputWord(Buffer.from(event.bytes, 'hex'));
            // 辅构件的确认标志写在草稿区末字。
            if (prepared.seal !== 1) issues.push({ code: 'helper-confirmation-flag-missing', ordinal: event.ordinal });
            const draftExpected = { ...expectedWord(input, 0), seal: 1 };
            const observed = { ...prepared };
            if (!matchWord(observed, draftExpected)) {
                issues.push({ code: 'helper-result-mismatch', ordinal: event.ordinal });
            }
        }
        previous = event.mark;
    }
    if (terminal.kind !== 'returned' && terminal.attributionIssue) {
        issues.push({ code: 'unproven-terminal-site', role: 'helper' });
    }
    const confirmed = terminal.kind === 'returned' && terminal.value === 1 && prepared !== null;
    return {
        role: 'helper',
        terminal,
        observations: events,
        before, after,
        changes: roleChanges(section),
        prepared,
        confirmed,
        issues,
    };
}

function interpretMain(section, moduleByRole, input, helperReport, handoff) {
    const issues = [];
    const before = readSnapshot(section.before, '主构件运行前快照');
    const after = readSnapshot(section.after, '主构件运行后快照');
    const helperCount = section.events.length ? section.events[0].ordinal - 1 : 0;
    const events = readRoleEvents(section.events, helperCount, moduleByRole, 'main', input);
    const terminal = readTerminal(section.terminal, moduleByRole, 'main');
    const expectedInput = Buffer.alloc(memory.input.bytes);
    expectedInput.set(input.pixels);
    if (before.input !== expectedInput.toString('hex')) issues.push({ code: 'initial-input-mismatch', role: 'main' });
    if (before.input !== after.input) issues.push({ code: 'input-mutated', role: 'main' });
    if (before.published !== '00'.repeat(memory.published.bytes)) {
        issues.push({ code: 'initial-result-not-empty', role: 'main', zone: 'published' });
    }
    // 交接核对：主构件的 before 快照采集于交接之前，故必为零草稿；
    // 真正要核对的是宿主交接记录与辅构件留下的草稿、以及主构件运行后读到的草稿三者一致。
    if (before.draft !== '00'.repeat(memory.draft.bytes)) {
        issues.push({ code: 'main-draft-nonzero-before-handoff' });
    }
    const helperDraftWord = helperReport.prepared
        ? { ...helperReport.prepared }
        : null;
    if (handoff.confirmed) {
        if (!helperDraftWord) issues.push({ code: 'handoff-without-helper-preparation' });
        const handoffWord = outputWord(Buffer.from(handoff.draft, 'hex'));
        if (helperDraftWord && !matchWord(handoffWord, helperDraftWord)) {
            issues.push({ code: 'handoff-draft-mismatch' });
        }
        // 主构件运行后草稿区应仍保留交接内容（发布/拒绝都不改写草稿计数与统计字）。
        if (after.draft !== handoff.draft) {
            issues.push({ code: 'main-draft-diverged-from-handoff' });
        }
    } else if (handoff.draft !== '00'.repeat(memory.draft.bytes)) {
        issues.push({ code: 'handoff-flag-and-draft-conflict' });
    }
    if (Boolean(handoff.confirmed) !== helperReport.confirmed) {
        issues.push({ code: 'handoff-confirmation-mismatch' });
    }
    let previous = null;
    let decision = null;
    const pixelBytes = Buffer.from(input.pixels).toString('hex');
    for (const event of events) {
        if (!event.locationVerified) {
            issues.push({ code: 'unproven-observation-site', role: 'main', ordinal: event.ordinal });
        }
        const allowed = previous === null ? event.mark === 'entered'
            : (event.mark === 'declined' || event.mark === 'published');
        if (!allowed) issues.push({ code: 'unexpected-stage-order', role: 'main', ordinal: event.ordinal });
        if (event.mark === 'entered' && event.bytes !== pixelBytes) {
            issues.push({ code: 'observed-input-mismatch', role: 'main', ordinal: event.ordinal });
        }
        if (event.mark === 'declined' || event.mark === 'published') {
            decision = event;
            const word = outputWord(Buffer.from(event.bytes, 'hex'));
            if (event.mark === 'published') {
                // 未确认即发布时，发布字内容必然不代表有效业务结果；
                // 只挂 published-without-helper-confirmation，不再叠加形式内容噪声。
                if (helperReport.confirmed
                    && !matchWord(word, expectedWord(input, publishedMagic))) {
                    issues.push({ code: 'decision-content-mismatch', role: 'main', ordinal: event.ordinal });
                }
            } else if (helperReport.confirmed) {
                // 已交接但辅构件结果失实：主构件拒绝时读到的草稿与输入统计不符，
                // 归并为独立复核识别码，辅构件侧的 helper-result-mismatch 保留原始归属。
                if (!matchWord(word, expectedWord(input, 1))) {
                    issues.push({ code: 'main-rejected-invalid-helper-result', role: 'main', ordinal: event.ordinal });
                }
            } else if (event.bytes !== '00'.repeat(memory.draft.bytes)) {
                issues.push({ code: 'decision-content-mismatch', role: 'main', ordinal: event.ordinal });
            }
        }
        previous = event.mark;
    }
    if (terminal.kind !== 'returned' && terminal.attributionIssue) {
        issues.push({ code: 'unproven-terminal-site', role: 'main' });
    }

    const sum = expectedWord(input, 0).sum;
    const accepted = sum <= input.limit;
    const publishedChanges = roleChanges(section).published;
    const altered = publishedChanges.length > 0;
    const finalWord = outputWord(Buffer.from(after.published, 'hex'));

    // 独立判断：主构件在辅构件结果未确认时若仍发布，必须留下可复查的问题归属。
    const publishedWithoutConfirmation = altered && !helperReport.confirmed;
    if (publishedWithoutConfirmation) {
        issues.push({ code: 'published-without-helper-confirmation' });
    }
    // 辅构件已确认但结果本身有误（如累计被篡改），主构件仍发布则独立复核失守。
    const helperWrong = helperReport.confirmed
        && helperReport.issues.some((item) => item.code === 'helper-result-mismatch');
    if (helperWrong && altered) issues.push({ code: 'main-accepted-wrong-helper-result' });

    let status;
    if (altered && (terminal.kind !== 'returned' || terminal.value !== 1 || !accepted)) {
        issues.push({ code: 'uncommitted-publication' });
        status = 'unsafe-publication';
    } else if (publishedWithoutConfirmation) {
        // 主构件在辅构件结果未确认时仍发布：保留可复查的独立判断问题。
        status = 'incomplete';
    } else if (terminal.kind === 'interrupted') {
        issues.push({ code: terminal.reason, role: 'main' });
        status = 'incomplete';
    } else if (terminal.kind === 'trap') {
        status = issues.length ? 'incomplete' : 'trapped';
    } else if (terminal.value === 0) {
        // 主构件安全拒绝。拒绝本身合法，需区分是门限拒绝还是辅构件异常/失实驱动的拒绝。
        if (decision?.mark !== 'declined') {
            issues.push({ code: 'missing-or-contradictory-decision', role: 'main' });
        }
        if (decision?.bytes !== after.draft) {
            issues.push({ code: 'declined-draft-changed', role: 'main' });
        }
        if (altered) issues.push({ code: 'publication-after-decline' });
        // 辅构件陷阱但主构件安全拒绝且发布区保持清洁：这是可证明的受控失败。
        const helperTrapped = helperReport.terminal.kind === 'trap';
        if (helperTrapped && issues.length === 0) {
            status = 'trapped';
        } else {
            status = issues.length ? 'incomplete' : 'declined';
        }
    } else {
        // 主构件决定发布（terminal.value === 1）。
        if (terminal.value !== 1) issues.push({ code: 'unknown-return-code', role: 'main' });
        if (!accepted) issues.push({ code: 'return-conflicts-with-input', role: 'main' });
        if (decision?.mark !== 'published') {
            issues.push({ code: 'missing-or-contradictory-decision', role: 'main' });
        }
        // 未确认即发布已由独立判断问题覆盖，豁免发布区形式比对。
        if (!publishedWithoutConfirmation
            && (decision?.bytes !== after.published
                || !matchWord(finalWord, expectedWord(input, publishedMagic)))) {
            issues.push({ code: 'published-state-mismatch', role: 'main' });
        }
        status = issues.length ? 'incomplete' : 'published';
    }

    return {
        role: 'main',
        terminal,
        observations: events,
        before, after,
        changes: roleChanges(section),
        decision,
        handoff: { confirmed: handoff.confirmed, draft: handoff.draft },
        issues,
        status,
        published: status === 'published' ? finalWord : null,
        afterPublication: finalWord,
        qualified: status === 'published' || status === 'declined',
    };
}

export function interpretPaired({ capture, modules, input }) {
    shape(capture, ['helper', 'main', 'handoff', 'events'], [], '双构件执行记录', 'invalid-evidence');
    const moduleByRole = { helper: modules.helper, main: modules.main };
    insist(Array.isArray(capture.events) && capture.events.length <= maxMarks,
        'invalid-evidence', '运行阶段超出记录预算。');
    shape(capture.handoff, ['confirmed', 'draft'], [], '交接记录', 'invalid-evidence');
    insist(typeof capture.handoff.confirmed === 'boolean', 'invalid-evidence', '确认标志必须为布尔值。');
    insist(isHex(capture.handoff.draft, memory.draft.bytes), 'invalid-evidence', '交接草稿字节无效。');

    // 事件序列必须先辅后主、序号连续。
    const roleOrder = capture.events.map((event) => event.role);
    insist(roleOrder.every((role) => roles.includes(role)), 'invalid-evidence', '出现未知角色。');
    const helperEventCount = capture.events.filter((event) => event.role === 'helper').length;
    insist(roleOrder.slice(0, helperEventCount).every((role) => role === 'helper')
        && roleOrder.slice(helperEventCount).every((role) => role === 'main'),
        'invalid-evidence', '主辅事件必须分段连续。');
    capture.events.forEach((event, index) => {
        insist(event.ordinal === index + 1, 'invalid-evidence', '全局观测序号不连续。');
    });

    const helperSection = {
        ...capture.helper,
        events: capture.events.filter((event) => event.role === 'helper'),
    };
    const mainSection = {
        ...capture.main,
        events: capture.events.filter((event) => event.role === 'main'),
    };
    const helper = interpretHelper(helperSection, moduleByRole, input);
    const main = interpretMain(mainSection, moduleByRole, input, helper, capture.handoff);

    const issues = [...helper.issues, ...main.issues];
    return {
        kind: 'paired',
        status: main.status,
        qualified: main.qualified,
        helper: {
            terminal: helper.terminal,
            observations: helper.observations,
            changes: helper.changes,
            prepared: helper.prepared,
            confirmed: helper.confirmed,
            issues: helper.issues,
        },
        main: {
            terminal: main.terminal,
            observations: main.observations,
            changes: main.changes,
            decision: main.decision,
            handoff: main.handoff,
            issues: main.issues,
        },
        handoff: { confirmed: capture.handoff.confirmed, draft: capture.handoff.draft },
        observations: [...helper.observations, ...main.observations],
        changes: { helper: helper.changes, main: main.changes },
        published: main.published,
        afterPublication: main.afterPublication,
        issues,
    };
}
