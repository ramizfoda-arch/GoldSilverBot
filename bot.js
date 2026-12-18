'use strict';
const fs=require('node:fs');
const path=require('node:path');
const {BAR,newState,clock,normalize,openBar,closeBar}=require('./engine');
const delay=ms=>new Promise(r=>setTimeout(r,ms));
const log=(...a)=>console.log(new Date().toISOString(),...a);
const cfg={
  timezone:process.env.DAY_TIMEZONE||'UTC',
  backupHour:8,
  spread:Number(process.env.EST_SPREAD||'.021'),
  maxLag:Number(process.env.MAX_ENTRY_LAG_SECONDS||'90')*1000,
  poll:Number(process.env.POLL_SECONDS||'20')*1000,
  statePath:path.resolve(process.env.STATE_FILE||'data/state.json')
};
const token=process.env.TELEGRAM_BOT_TOKEN;
const chat=process.env.TELEGRAM_CHAT_ID;
const settings={timezone:cfg.timezone,spread:cfg.spread,backupHour:cfg.backupHour};
function validate() {
  if(!token||!/^\d+:[A-Za-z0-9_-]+$/.test(token)||!chat||! /^-?\d+$/.test(chat))throw Error('Set valid TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID locally');
  if(!Number.isFinite(cfg.spread)||cfg.spread<0||cfg.poll<15000||!Number.isFinite(cfg.poll)||cfg.maxLag<0||cfg.maxLag>=BAR||!Number.isFinite(cfg.maxLag))throw Error('Invalid config');
  clock(Date.now(),cfg.timezone);
}
function save(s) {
  fs.mkdirSync(path.dirname(cfg.statePath),{recursive:true,mode:0o700});
  const tmp=cfg.statePath+'.tmp';
  fs.writeFileSync(tmp,JSON.stringify(s,null,2),{mode:0o600});
  fs.renameSync(tmp,cfg.statePath);
  if(process.env.GITHUB_ACTIONS==='true'){
    const cp=require('node:child_process');
    cp.execFileSync('git',['add','--',cfg.statePath]);
    if(cp.spawnSync('git',['diff','--cached','--quiet']).status===1){
      cp.execFileSync('git',['commit','-m','Update research monitor state'],{stdio:'ignore'});
      cp.execFileSync('git',['push','origin','HEAD:main'],{stdio:'ignore'});
    }
  }
}
function load() {
  if(!fs.existsSync(cfg.statePath))return {...newState(),settings};
  const s=JSON.parse(fs.readFileSync(cfg.statePath,'utf8'));
  if(s.version!==1||!Array.isArray(s.outbox)||!Array.isArray(s.attempted)||JSON.stringify(s.settings)!==JSON.stringify(settings))throw Error('State/config mismatch. Do not reset during an active trade; inspect data/state.json.');
  return s;
}
function addEvent(state,e) {
  if(!e||!e.notify)return;
  const id=e.trade.id+'-'+e.type;
  if(!state.attempted.includes(id)&&!state.outbox.some(q=>q.id===id))state.outbox.push({id,e,created:Date.now()});
}
function fmt(t){return new Date(t).toISOString().replace('T',' ').slice(0,16)+' UTC';}
function ist(t){return new Intl.DateTimeFormat('en-IN',{timeZone:'Asia/Kolkata',dateStyle:'medium',timeStyle:'short'}).format(t)+' IST';}
function message(e) {
  const x=e.trade,side=x.side===1?'BUY':'SELL',p=v=>v.toFixed(3);
  if(e.type==='entry')return ['🥈 XAGUSD M5 | '+side,'Rule: '+x.rule,'Entry: '+p(x.entry),'SL: '+p(x.sl),'TP: '+p(x.tp),'Risk distance: '+p(x.risk),'RR: 1:3','Candle open: '+ist(x.t),'UTC: '+fmt(x.t),'Research signal only. Dukascopy modeled prices; broker quote/fill may differ.'].join('\n');
  return ['XAGUSD M5 | MODELED '+(e.r>0?'TP':'SL'),'Trade: '+side+' '+p(x.entry),'Result: '+e.r.toFixed(2)+'R','Candle: '+ist(e.t),'Modeled close; broker execution may differ.'].join('\n');
}
async function telegram(body) {
  let res;
  try{res=await fetch('https://api.telegram.org/bot'+token+'/sendMessage',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({chat_id:chat,text:body}),signal:AbortSignal.timeout(15000)});}
  catch{return {ok:false,uncertain:true};}
  let result;try{result=await res.json();}catch{return {ok:false,uncertain:true};}
  return {ok:res.ok&&result.ok===true,code:res.status};
}
async function flush(state) {
  while(state.outbox.length) {
    const q=state.outbox.shift();state.attempted.push(q.id);state.attempted=state.attempted.slice(-1000);
    // Save before sending to avoid duplicate messages on an ambiguous response/crash.
    save(state);
    if(q.e.type==='entry'&&Date.now()-q.e.trade.t>cfg.maxLag){log('Expired entry alert skipped',q.id);continue;}
    const r=await telegram(message(q.e));
    log(r.ok?'Telegram delivered':'Telegram not confirmed (not retried to avoid duplicates)',q.id,r.code||'');
  }
}
let cache=[[],[]];
async function fetchBars() {
  const {getRealTimeRates}=require('dukascopy-node');
  const now=Date.now();
  const cached=cache.every(a=>a.length>=120);
  // Refresh recent bars only after initial bootstrap; use explicit dates to avoid
  // the package's five-times-lookback expansion on every 20-second poll.
  const earliest=cached?Math.min(now-45*60000, ...cache.map(a=>a.at(-1).t-2*BAR)):null;
  const opt=cached&&now-earliest<5*86400000?{dates:{from:new Date(earliest)}}:{last:600};
  const raw=await Promise.all(['xagusd','xauusd'].map(instrument=>getRealTimeRates({instrument,timeframe:'m5',format:'json',...opt})));
  const fresh=raw.map(normalize);
  cache=fresh.map((rows,i)=>[...new Map([...cache[i],...rows].map(b=>[b.t,b])).values()].sort((a,b)=>a.t-b.t).slice(-800));
  return cache;
}
async function poll(state) {
  const requestedAt=Date.now();
  const [s,g]=await fetchBars();
  if(!s.length||!g.length){log('Waiting for data');return;}
  if(state.cursor!==null&&s[0].t>state.cursor){log('History gap too large: paused; manual state review needed');return;}
  const nextIndex=state.cursor===null?-1:s.findIndex(x=>x.t>state.cursor);
  if(nextIndex>=0&&nextIndex<96){log('Not enough prior history at cursor; paused.');return;}
  const gm=new Map(g.map(x=>[x.t,x]));
  const gold=s.map(x=>gm.get(x.t)||null);
  const now=Date.now(),current=Math.floor(requestedAt/BAR)*BAR,prev=current-BAR;
  if(Math.floor(now/BAR)*BAR!==current){log('Fetch crossed candle boundary; retrying');return;}
  const boot=state.cursor===null;
  // Leave the initial incomplete calendar day out of setup generation.
  const warmupDay=s.length>96?clock(s[96].t,cfg.timezone).day:null;
  if(boot && (!warmupDay||clock(prev,cfg.timezone).day===warmupDay)){
    log('Insufficient day-level bootstrap history: need at least 96 candles before current broker day');return;
  }
  // When silver is ahead of gold, wait rather than process the last closed candle prematurely.
  const latestGold=g[g.length-1].t;
  let processed=0;
  for(let i=0;i<s.length;i++){
    const b=s[i];
    if(b.t>=current||b.t>latestGold || (state.cursor!==null&&b.t<=state.cursor))continue;
    if(b.t===prev&&!gold[i])break;
    const allowSetup=!boot||(i>=96&&clock(b.t,cfg.timezone).day!==warmupDay);
    const events=closeBar(state,s,gold,i,cfg,{allowSetup,notifyExit:!boot});
    for(const e of events)addEvent(state,e);
    processed++;
  }
  if(state.cursor===prev && state.pending && !state.active) {
    const b=s.find(x=>x.t===current);
    if(b&&gm.has(current)) {
      const timely=now-current<=cfg.maxLag;
      const e=openBar(state,b,cfg,{notify:timely});
      addEvent(state,e);
      if(e)log(timely?'New live signal':'Late model entry (no alert)',e.trade.rule,fmt(e.trade.t));
    }
  }
  save(state);
  if(processed||boot) log('Matched completed candles:',s.filter(x=>x.t<current&&gm.has(x.t)).length,'| processed:',processed,'| last closed:',state.cursor==null?'none':fmt(state.cursor),'| active:',state.active?.rule||'none','| pending:',state.pending?.rule||'none');
  await flush(state);
}
function acquireLock(){
  const lock=cfg.statePath+'.lock';
  fs.mkdirSync(path.dirname(lock),{recursive:true,mode:0o700});
  function create(){fs.writeFileSync(lock,String(process.pid),{flag:'wx',mode:0o600});}
  try{create();}catch(e){
    if(e.code!=='EEXIST')throw e;
    const old=Number(fs.readFileSync(lock,'utf8'));
    if(!Number.isInteger(old)||old<=0)throw Error('Invalid state lock: check that only one bot is running');
    try{if(old!==process.pid){process.kill(old,0);throw Error('Another bot process holds the state lock');}}catch(err){
      if(err.code!=='ESRCH')throw err;
    }
    fs.unlinkSync(lock);create();
  }
  process.on('exit',()=>{try{if(fs.readFileSync(lock,'utf8')===String(process.pid))fs.unlinkSync(lock);}catch{}});
  for(const sig of ['SIGTERM','SIGINT'])process.once(sig,()=>process.exit(0));
}
async function main(){
  validate();
  acquireLock();
  const state=load();
  log('Research-only monitor','day timezone',cfg.timezone,'estimated spread',cfg.spread);
  if(process.argv.includes('--once')){await flush(state);await poll(state);return;}
  // Startup notification verifies credentials without placing any orders.
  const start=await telegram('Gold-Silver M5 research monitor started. Signal only | RR 1:3 | Daily timezone: '+cfg.timezone+' | Waiting for valid closed-candle setup.');
  if(!start.ok){log('Telegram startup failed; verify credentials. No market monitoring started. Status:',start.code||'network error');process.exitCode=1;return;}
  await flush(state);
  while(true){
    try{await poll(state);}catch(e){log('Poll failed; will retry:',e?.code||e?.name||'error');}
    await delay(cfg.poll);
  }
}
async function checkFeed(){
  const [s,g]=await fetchBars();
  const gm=new Map(g.map(b=>[b.t,b])), gold=s.map(b=>gm.get(b.t)||null);
  const current=Math.floor(Date.now()/BAR)*BAR;
  const check=newState(), warmupDay=s.length>96?clock(s[96].t,cfg.timezone).day:null;
  if(!warmupDay||clock(current-BAR,cfg.timezone).day===warmupDay)throw Error('Insufficient bootstrap history');
  for(let i=0;i<s.length;i++){
    if(s[i].t>=current)break;
    closeBar(check,s,gold,i,cfg,{allowSetup:i>=96&&clock(s[i].t,cfg.timezone).day!==warmupDay});
  }
  const matched=s.filter(b=>b.t<current&&gm.has(b.t)).length;
  log('FEED CHECK: Silver',s.length,'Gold',g.length,'matched closed',matched,'last close',fmt(check.cursor),'active',check.active?.rule||'none','pending',check.pending?.rule||'none');
  if(check.cursor!==current-BAR||!gm.has(current-BAR))throw Error('Latest closed prices not fresh/matched at check time');
  log('PASS: Live data + strategy bootstrap. No Telegram messages or orders sent.');
}
if(require.main===module)(process.argv.includes('--check-feed')?checkFeed():main()).catch(e=>{log('Startup/check error:',e.message);process.exitCode=1;});
module.exports={message,settings};
