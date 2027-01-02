import assert from 'node:assert/strict';
import test from 'node:test';
import {usageTracker} from '../harnesses/antigravity/usage.mjs';

test('cumulative usage and resumed history do not inflate context size',()=>{
 const first=usageTracker();
 first.add({input_tokens:50000,cache_read_input_tokens:950000,output_tokens:900},true);
 assert.equal(first.summarize(null,10).contextTokens,100000);
 const next=usageTracker();
 next.add({input_tokens:52000,cached_tokens:1048000,output_tokens:1000});
 next.add({input_tokens:55000,cached_tokens:1150000,output_tokens:2000});
 next.add({input_tokens:55000,cached_tokens:1150000,output_tokens:2000});
 next.add({input_tokens:70000,cached_tokens:1830000,output_tokens:3000},true);
 const {contextTokens,total}=next.summarize(first.latest,9);
 assert.equal(contextTokens,105000);
 assert.deepEqual(total,{input_tokens:20000,cache_read_tokens:880000,cache_creation_input_tokens:0,output_tokens:2100,total_tokens:902100});
});

test('explicit context wins and a reset restarts all counters together',()=>{
 const meter=usageTracker();
 assert.deepEqual(meter.summarize(null,0),{});
 meter.add({input_tokens:6000,output_tokens:20,current_context_tokens:6400},true);
 const result=meter.summarize({input_tokens:1000,cached_tokens:90000,output_tokens:10},1);
 assert.equal(result.contextTokens,6400);
 assert.equal(result.total.input_tokens,6000);
 assert.equal(result.total.output_tokens,20);
 assert.equal(result.total.total_tokens,6020);
});

test('a reset remains visible when the final counter overtakes the old baseline',()=>{
 const meter=usageTracker();
 meter.add({input_tokens:100});
 meter.add({input_tokens:800});
 meter.add({input_tokens:1100},true);
 const result=meter.summarize({input_tokens:1000},3);
 assert.equal(result.total.input_tokens,1100);
 assert.equal(result.total.total_tokens,1100);
 assert.equal(result.contextTokens,700);
});

test('context-only feedback is usable without creating a new billing baseline',()=>{
 const meter=usageTracker();
 meter.add({current_context_tokens:42000},true);
 assert.deepEqual(meter.summarize({input_tokens:1000},1),{contextTokens:42000});
 assert.equal(meter.latest,undefined);
});
