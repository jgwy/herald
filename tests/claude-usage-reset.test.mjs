// Claude Code's usage-limit messages → the reset time (harnesses/claude-code/harness.ts usageReset).
// The weekly form ("resets Dec 12, 6am") was not recognised before 12-10, so no other harness took over.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, writeFileSync} from 'node:fs';
import {randomBytes} from 'node:crypto';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

const dir = mkdtempSync(join(tmpdir(), 'herald-usage-reset-'));
process.env.HERALD_DATA = dir;
process.env.HERALD_KEY = join(dir, 'test.key');
writeFileSync(process.env.HERALD_KEY, randomBytes(32));
const {usageReset} = await import('../harnesses/claude-code/harness.ts');
const {tzOffset} = await import('../core/profile.mjs');
// Times in the deployment's own zone, whatever it is.
const local = (y, mo, d, h, mi = 0) => Date.UTC(y, mo - 1, d, h, mi) - tzOffset() * 60e3;
const sgt = (iso) => new Date(Date.parse(iso) + tzOffset() * 60e3).toISOString().slice(0, 16);
const NOW = local(2026, 12, 10, 10);   // 10:00 local

test('weekly limit with a date', () => {
 const r = usageReset("Claude Code 未完成本轮：You've hit your weekly limit · resets Dec 12, 6am (Asia/Shanghai)", NOW);
 assert.ok(r);
 assert.equal(sgt(r), '2026-12-12T06:02');
});

test('five-hour limit without a date rolls to the next day when the hour has passed', () => {
 assert.equal(sgt(usageReset("You've hit your limit · resets 6am (Asia/Shanghai)", NOW)), '2026-12-11T06:02');
 assert.equal(sgt(usageReset("You've hit your limit · resets 3:30pm (Asia/Shanghai)", NOW)), '2026-12-10T15:32');
});

test('a January date seen in December is next year', () => {
 const r = usageReset("You've hit your weekly limit · resets Jan 2, 6am (Asia/Shanghai)", local(2026, 12, 30, 10));
 assert.equal(sgt(r), '2027-01-02T06:02');
});

test('other errors are not limits', () => {
 assert.equal(usageReset('Claude Code 未完成本轮：network error', NOW), null);
});
