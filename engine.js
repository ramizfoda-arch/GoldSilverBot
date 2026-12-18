'use strict';
const BAR = 300000;
function newState() {
  return {version:1, cursor:null, pending:null, active:null, lastEntryDate:null, wins:0, losses:0, netR:0, outbox:[], attempted:[]};
}
function clock(t, timezone='UTC') {
  const a = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',hourCycle:'h23'}).formatToParts(t).map(p=>[p.type,p.value]));
  return {day:a.year+'-'+a.month+'-'+a.day,hour:Number(a.hour)};
}
function normalize(data) {
  const rows = new Map();
  for (const c of data) {
    const v = Array.isArray(c) ? {timestamp:c[0],open:c[1],high:c[2],low:c[3],close:c[4]} : c;
    const t = Number(v.timestamp);
    const [o,h,l,cl] = [v.open,v.high,v.low,v.close].map(Number);
    if (![t,o,h,l,cl].every(Number.isFinite) || t%BAR || l<=0 || h<Math.max(o,cl,l) || l>Math.min(o,cl)) continue;
    rows.set(t,{t,o,h,l,c:cl,spread:v.spread==null?undefined:Number(v.spread)});
  }
  return [...rows.values()].sort((a,b)=>a.t-b.t);
}
function range(rows, n, i) {
  if (i<n) return null;
  const window=rows.slice(i-n,i);
  if (window.some(x=>!x)) return null;
  return [Math.max(...window.map(x=>x.h)),Math.min(...window.map(x=>x.l))];
}
function candidate(s,g,i,cfg) {
  const c=s[i], p=s[i-1];
  if (!p || !g[i] || i<6) return null;
  function metrics(n) {
    const sr=range(s,n,i),gr=range(g,n,i);
    if (!sr||!gr) return null;
    const [sh,sl]=sr,[gh,gl]=gr;
    const sp=(c.c-sl)/Math.max(sh-sl,.001);
    const gp=(g[i].c-gl)/Math.max(gh-gl,.001);
    return {d:gp-sp,gp,width:sh-sl};
  }
  const m6=metrics(6),m24=metrics(24),m96=metrics(96);
  if (!m6) return null;
  const spread=Number.isFinite(c.spread)?c.spread:cfg.spread;
  const gate=Math.max(.001,3*spread);
  const low=n=>Math.min(...s.slice(i-n+1,i+1).map(x=>x.l));
  const high=n=>Math.max(...s.slice(i-n+1,i+1).map(x=>x.h));
  const pick=(side,sl,rule)=>({t:c.t,side,sl,rule});
  const bsl=low(4),ssl=high(3);
  const risk=c.c-bsl;
  if (m96 && m96.d>.35 && m96.gp>.65 && m6.d>0 && c.c>p.h && risk>gate && m96.d*m96.width/Math.max(3*risk,.001)>=.30) return pick(1,bsl,'PRIMARY BUY 96');
  if (m24 && m24.d<-.45 && m24.gp<.35 && m6.d<0 && c.c<p.l && ssl-c.c>gate) return pick(-1,ssl,'PRIMARY SELL 24');
  if (m24 && clock(c.t,cfg.timezone).hour>=cfg.backupHour) {
    const bl=low(6),bh=high(6);
    if (m24.d>.25 && m24.gp>.55 && m6.d>0 && c.c>c.o && c.c-bl>gate) return pick(1,bl,'BACKUP BUY 24');
    if (m24.d<-.25 && m24.gp<.45 && m6.d<0 && c.c<c.o && bh-c.c>gate) return pick(-1,bh,'BACKUP SELL 24');
  }
  return null;
}
function openBar(state,b,cfg,{notify=false}={}) {
  if (!state.pending || state.active) return null;
  const p=state.pending;
  if (b.t<=p.t) return null;
  state.pending=null;
  const risk=p.side*(b.o-p.sl);
  const day=clock(b.t,cfg.timezone).day;
  // The original cap applies to entry date. Pending orders are generated only on an available signal date.
  if (b.t!==p.t+BAR || risk<.001 || state.lastEntryDate===day) return null;
  const trade={id:'GS-'+b.t,signal:p.t,t:b.t,side:p.side,entry:b.o,sl:p.sl,tp:b.o+p.side*3*risk,risk,rule:p.rule,alerted:notify};
  state.active=trade;
  state.lastEntryDate=day;
  return {type:'entry',trade:{...trade},notify};
}
function closeBar(state,s,g,i,cfg,{allowSetup=true,notifyExit=false}={}) {
  const b=s[i]; if (state.cursor!==null && b.t<=state.cursor) return [];
  const events=[];
  const entry=openBar(state,b,cfg);
  if(entry)events.push(entry);
  const x=state.active;
  if (x) {
    let r=null;
    if (b.t>x.t && x.side*(b.o-x.sl)<=0) r=x.side*(b.o-x.entry)/x.risk;
    else if (b.t>x.t && x.side*(b.o-x.tp)>=0) r=3;
    else if (x.side===1?b.l<=x.sl:b.h>=x.sl) r=-1;
    else if (x.side===1?b.h>=x.tp:b.l<=x.tp) r=3;
    if(r!==null){
      state.active=null;state.netR+=r; if(r>0)state.wins++;else state.losses++;
      events.push({type:'exit',trade:{...x},t:b.t,r,notify:notifyExit&&x.alerted});
    }
  }
  if (allowSetup && !state.active && !state.pending && state.lastEntryDate!==clock(b.t,cfg.timezone).day) state.pending=candidate(s,g,i,cfg);
  state.cursor=b.t;
  return events;
}
module.exports={BAR,newState,clock,normalize,candidate,openBar,closeBar};
