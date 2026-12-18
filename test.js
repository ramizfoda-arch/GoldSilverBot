'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {BAR,newState,normalize,candidate,openBar,closeBar}=require('./engine');
const cfg={timezone:'UTC',spread:.021,backupHour:8};
const t=Date.UTC(2026,0,5,10);
const candle=(t,o,h,l,c)=>({t,o,h,l,c});
const pending=(s,side=1)=>{s.pending={t,side,sl:side===1?99:101,rule:'TEST'};return s;};
test('sort, deduplicate, reject invalid OHLC',()=>{
  const rows=normalize([[t+BAR,100,101,99,100],[t,100,101,99,100],[t,100,103,99,102],[t+2*BAR,100,99,98,100]]);
  assert.equal(rows.length,2);assert.equal(rows[0].c,102);
});
test('next-open entry and exact 1:3; cannot repeat',()=>{
  const s=pending(newState());const b=candle(t+BAR,100,100.5,99.5,100);
  const e=openBar(s,b,cfg,{notify:true});assert.equal(e.trade.tp,103);assert.equal(e.trade.sl,99);assert.equal(e.notify,true);assert.equal(openBar(s,b,cfg),null);
});
test('gap or invalid SL cancels pending',()=>{
  const a=pending(newState());assert.equal(openBar(a,candle(t+2*BAR,100,101,99,100),cfg),null);assert.equal(a.pending,null);
  const b=pending(newState());assert.equal(openBar(b,candle(t+BAR,98,100,97,99),cfg),null);
});
test('both price levels intrabar: SL first, alerted position gets exit',()=>{
  const s=pending(newState());const b=candle(t+BAR,100,104,98,102);openBar(s,b,cfg,{notify:true});
  const e=closeBar(s,[b],[b],0,cfg,{notifyExit:true});assert.equal(e[0].r,-1);assert.equal(e[0].notify,true);assert.equal(s.active,null);assert.equal(s.losses,1);
  assert.equal(closeBar(s,[b],[b],0,cfg).length,0);
});
test('adverse opening gap can exceed -1R',()=>{
  const s=pending(newState());openBar(s,candle(t+BAR,100,100,100,100),cfg);
  const b=candle(t+2*BAR,97,104,96,100);const e=closeBar(s,[b],[b],0,cfg);assert.equal(e[0].r,-3);
});
test('missing aligned gold invalidates candidate',()=>{
  const s=Array.from({length:100},(_,i)=>candle(t+i*BAR,100,101,99,100));
  const g=s.map(b=>({...b}));g[99]=null;assert.equal(candidate(s,g,99,cfg),null);
});
test('one entry per date even if a second pending appears',()=>{
  const s=pending(newState());s.lastEntryDate='2026-01-05';assert.equal(openBar(s,candle(t+BAR,100,101,99,100),cfg),null);
});
