import { describe, it, expect } from 'vitest';
import { parseIniTemplate } from '../../functions/modules/subscription/template-parsers/ini-template-parser.js';
import { applySmartModelOptimizations } from '../../functions/modules/subscription/template-processor.js';

/**
 * 回归测试：注入的服务规则必须落在终结规则之前。
 *
 * 背景：模板通常用 `ruleset=<组>,[]FINAL` 或 `MATCH,<组>` 收尾。applySmartModel
 * 的 AI 规则注入原来是无条件 append 到 model.rules 末尾 —— 也就是排在 FINAL
 * 之后，永远不会命中。两边都不报错，只表现为「AI 分组不生效」。
 *
 * 2026-11-26 实测：自建 sing-box / Shadowrocket 模板 113 条规则里，match-all
 * 原本落在第 51 位，其后 61 条（含 27 条远端 rule-set）全是死规则。
 */

const NODES = ['US-01', 'HK-01'];

const INI_WITH_FINAL = `[custom]
ruleset=REJECT,https://example.com/AD.list
ruleset=🤖AI,https://example.com/AI.list
ruleset=🌏️Main Proxy,[]FINAL

custom_proxy_group=🌏️Main Proxy\`select\`.*
custom_proxy_group=🤖AI\`select\`[]🌏️Main Proxy
custom_proxy_group=♾️Auto Select\`url-test\`.*\`http://www.gstatic.com/generate_204\`300,,50
`;

const INI_WITH_MATCH = `[custom]
ruleset=REJECT,https://example.com/AD.list

custom_proxy_group=🌏️Main Proxy\`select\`.*
`;

function buildModel(ini, ruleLevel = 'std') {
    const model = parseIniTemplate(ini, {
        proxies: NODES.map((n) => ({ name: n, type: 'ss', server: 'x', port: 1 })),
        ruleLevel,
        targetFormat: 'surge',
    });
    return applySmartModelOptimizations(model);
}

function isTerminal(rule) {
    const t = String(rule.type || '').toLowerCase();
    return t === 'final' || t === 'match';
}

describe('applySmartModelOptimizations：注入规则不得排在终结规则之后', () => {
    it('ruleset=…,[]FINAL 收尾时，AI 规则插在 FINAL 之前', () => {
        const model = buildModel(INI_WITH_FINAL);
        const idx = model.rules.findIndex(isTerminal);
        expect(idx).toBeGreaterThan(-1);

        const injected = model.rules.filter(
            (r) => String(r.policy || '').startsWith('🤖 ') && !isTerminal(r)
        );
        expect(injected.length).toBeGreaterThan(0);

        for (const rule of injected) {
            expect(model.rules.indexOf(rule)).toBeLessThan(idx);
        }
        expect(model.rules.slice(idx + 1).filter((r) => !isTerminal(r))).toEqual([]);
    });

    it('而且终结规则仍是最后一条（注入不会把它挤到中间）', () => {
        const model = buildModel(INI_WITH_FINAL);
        const last = model.rules[model.rules.length - 1];
        expect(isTerminal(last)).toBe(true);
    });

    it('没有终结规则时退回 append（不丢规则）', () => {
        const model = buildModel(INI_WITH_MATCH);
        expect(model.rules.length).toBeGreaterThan(0);
        expect(model.rules.some((r) => String(r.policy || '').startsWith('🤖 '))).toBe(true);
    });

    it('ruleLevel=none 时不注入（纯自定义模板不受影响）', () => {
        const model = buildModel(INI_WITH_FINAL, 'none');
        const injected = model.rules.filter((r) => String(r.policy || '').startsWith('🤖 AI 平台'));
        expect(injected).toEqual([]);
    });
});
