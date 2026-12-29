/* ============================================================
   FINANCIAL TRADING SYSTEM SIMULATOR
   Hedge fund trading simulation engine.
   Zero-dependency Node server.  Run:  node server.js

   Copyright (c) 2026 Tarush Bhusri. All rights reserved.

   This software and its accompanying materials are the exclusive property of
   Tarush Bhusri. Unauthorised use, reproduction, modification, distribution,
   public display or derivative work, in whole or in part, is strictly prohibited
   without the prior written permission of the copyright holder. Violations will be
   pursued to the fullest extent of applicable law, including civil action and
   criminal prosecution where available.
   ============================================================ */

const http = require('http');
const fs   = require('fs');
const path = require('path');
const os   = require('os');
const crypto = require('crypto');
const { SCENARIOS, CAMPAIGNS, NOISE, hintsFor } = require('./scenarios.js');
const SCEN = Object.fromEntries(SCENARIOS.map(s=>[s.id,s]));

const SEC = require('./security.js');
const { own, safeEqual, sha256, RateLimiter, FailTracker } = SEC;

const PORT        = process.env.PORT || 8080;

/* Admin passcode. Only an argon2id hash is ever kept, never the plaintext.
   Preferred: ADMIN_PASS_HASH = an argon2id hash (make one with
   `node scripts/hash-password.js`). Fallback: ADMIN_PASS (plaintext) is hashed
   with argon2id at boot and the plaintext is dropped from memory.
   Never ship a guessable default: if neither is usable, or ADMIN_PASS is a
   well-known placeholder, a strong random passcode is generated at boot and
   printed once to the server log so the facilitator can read it from the host
   dashboard. */
const WEAK_PASS = new Set(['','simulator','changeme','password','admin','123456']);
let ADMIN_PASS_GENERATED = '';          // the generated passcode, only to print it once at boot
let ADMIN_VERIFIER = null;              // {kind, hash|salt+dk}
let ADMIN_SOURCE = '';
const ADMIN_READY = (async ()=>{
  const envHash = (process.env.ADMIN_PASS_HASH || '').trim();
  let plain = process.env.ADMIN_PASS || '';
  delete process.env.ADMIN_PASS;        // do not keep the plaintext lying around in env
  if(envHash){
    try{ ADMIN_VERIFIER = await SEC.makeVerifier({ hash: envHash }); ADMIN_SOURCE = 'ADMIN_PASS_HASH, argon2id'; return; }
    catch(e){ console.error('  ERROR: ' + e.message + '. Falling back to ADMIN_PASS / a generated passcode.'); }
  }
  if(WEAK_PASS.has(String(plain).toLowerCase())){
    plain = crypto.randomBytes(9).toString('base64').replace(/[^A-Za-z0-9]/g,'').slice(0,12) || crypto.randomBytes(8).toString('hex');
    ADMIN_PASS_GENERATED = plain;
  }
  ADMIN_VERIFIER = await SEC.makeVerifier({ plain });
  ADMIN_SOURCE = ADMIN_PASS_GENERATED ? 'generated' : 'ADMIN_PASS, hashed at boot';
  plain = '';
  if(!SEC.ARGON2_AVAILABLE)
    console.error('  WARNING: the argon2 package is not installed (run `npm install`). The admin passcode is held as an scrypt digest until it is.');
})();

/* Players must present their team passcode to take a seat, so nobody can wander
   into another team book or squat its seats. Set ALLOW_OPEN_JOIN=1 to restore the
   old open-join behaviour (not recommended for a live competition). */
const ALLOW_OPEN_JOIN = process.env.ALLOW_OPEN_JOIN === '1';
const SECRET_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';   // no I/O/0/1
function genSecret(n=4){ let s=''; for(let i=0;i<n;i++) s+=SECRET_ALPHABET[crypto.randomBytes(1)[0]%SECRET_ALPHABET.length]; return s; }
function genId(){ return crypto.randomBytes(8).toString('hex'); }

const NUM_TEAMS   = 17;
const START_CAP   = 100_000_000;      // $100mm per fund
const SAVE_FILE   = process.env.STATE_FILE || path.join(__dirname, 'gamestate.json');

/* ------------------------------------------------------------
   MATH — Black-Scholes
   ------------------------------------------------------------ */
function erf(x){
  const s = x < 0 ? -1 : 1; x = Math.abs(x);
  const a1=0.254829592,a2=-0.284496736,a3=1.421413741,a4=-1.453152027,a5=1.061405429,p=0.3275911;
  const t = 1/(1+p*x);
  const y = 1 - (((((a5*t+a4)*t)+a3)*t+a2)*t+a1)*t*Math.exp(-x*x);
  return s*y;
}
const N  = x => 0.5*(1+erf(x/Math.SQRT2));
const np = x => Math.exp(-0.5*x*x)/Math.sqrt(2*Math.PI);

function bs(S,K,T,r,v,isCall){
  T = Math.max(T, 1/365); v = Math.max(v, 0.01);
  const sq = v*Math.sqrt(T);
  const d1 = (Math.log(S/K)+(r+0.5*v*v)*T)/sq;
  const d2 = d1 - sq;
  const df = Math.exp(-r*T);
  const price = isCall ? S*N(d1)-K*df*N(d2) : K*df*N(-d2)-S*N(-d1);
  return {
    price: Math.max(price, 0.01),
    delta: isCall ? N(d1) : N(d1)-1,
    gamma: np(d1)/(S*sq),
    vega : S*np(d1)*Math.sqrt(T)/100,
    theta: (-(S*np(d1)*v)/(2*Math.sqrt(T)) - (isCall?1:-1)*r*K*df*(isCall?N(d2):N(-d2)))/365
  };
}

/* ------------------------------------------------------------
   RNG — seeded so a session is reproducible if you want it
   ------------------------------------------------------------ */
let seed = 20260803;
function rnd(){ seed = (seed*1664525 + 1013904223) % 4294967296; return seed/4294967296; }
function gauss(){ let u=0,v=0; while(!u)u=rnd(); while(!v)v=rnd();
  return Math.sqrt(-2*Math.log(u))*Math.cos(2*Math.PI*v); }

/* ------------------------------------------------------------
   UNIVERSE
   ------------------------------------------------------------ */
/* Each company carries a business description and its sensitivities. Without
   these, a ticker and a sector label tell an analyst nothing, and they cannot
   reason about whether a given news event should hit their name or not. */
const EQUITIES = [
  { id:'HLX', name:'Helix Biosciences',  sector:'Healthcare', px:142.00, vol:0.42, beta:0.85, iv:0.44, shares:180,
    desc:'Mid-cap oncology biotech. Two approved drugs generate modest revenue, but most of the company\'s value sits in a single late-stage cancer therapy still awaiting trial results. It is a binary business: that asset works or it does not.',
    drivers:'Clinical trial outcomes · drug pricing regulation · patent expiry. Defensive in a downturn, since people do not stop taking cancer drugs in a recession.' },

  { id:'NVR', name:'Novara Semiconductor',sector:'Technology',px: 88.50, vol:0.38, beta:1.45, iv:0.40, shares:420,
    desc:'Designs high-performance chips for data centres and AI training. Owns no factories and depends on contract manufacturers overseas. Revenue is concentrated in a handful of very large cloud customers.',
    drivers:'AI and data-centre capital spending · export controls · chip inventory cycles · customer concentration. The highest-beta name here: it leads the market up and down.' },

  { id:'ATB', name:'Atlas Bancorp',      sector:'Financials', px: 54.25, vol:0.28, beta:1.20, iv:0.30, shares:600,
    desc:'Regional commercial bank. Lends heavily against office and retail property, and funds itself largely with uninsured corporate deposits. That combination is fine until it very suddenly is not.',
    drivers:'Interest rates and the shape of the curve · commercial property values · loan-loss provisions · deposit flight. The name most exposed to a credit event.' },

  { id:'ORC', name:'Orcus Energy',       sector:'Energy',     px: 71.80, vol:0.35, beta:0.95, iv:0.36, shares:340,
    desc:'Integrated oil and gas producer with its own refining arm. Cash flow tracks the crude price almost one-for-one. Carries a meaningful amount of high-yield debt, so it is sensitive to credit conditions as well as commodity prices.',
    drivers:'Crude prices · producer group supply decisions · refining margins · carbon policy and windfall taxes. Often the only thing that rises in a geopolitical shock.' },

  { id:'VDT', name:'Verdant Retail',     sector:'Consumer',   px: 33.10, vol:0.31, beta:1.05, iv:0.33, shares:520,
    desc:'Mid-market clothing and homeware chain with around 900 stores. Thin margins and a large fixed cost base mean small changes in sales translate into large changes in profit. Its customers are lower and middle income households.',
    drivers:'Consumer spending · real wages after inflation · inventory and discounting · the shift to online. First to feel a squeezed consumer.' },

  { id:'KYN', name:'Kynos Logistics',    sector:'Industrials',px: 46.90, vol:0.26, beta:0.90, iv:0.28, shares:290,
    desc:'Freight, trucking and warehousing operator moving goods for retailers and manufacturers. Fuel is its single largest variable cost, and volumes track industrial activity closely.',
    drivers:'Trade volumes and tariffs · fuel prices · port congestion and supply chains · manufacturing surveys. A read on the real economy rather than sentiment.' }
];

/* Context for the non-equity instruments, so nobody has to guess. */
const INSTRUMENT_NOTES = {
  GBX:'A futures contract on the Global 1000 index, which is the market-cap weighted basket of all six companies here. The standard way to take a view on the whole market, or to hedge one out.',
  CRD:'A futures contract on crude oil. Moves with global energy supply and demand. The natural hedge, or expression, for anything energy related.',
  IRS5:'A five-year interest rate swap. Going long means you receive a fixed rate and profit if interest rates fall. Roughly $4,600 of profit or loss per contract per basis point.',
  IRS2:'A two-year interest rate swap. Same idea as the five-year but shorter, so it responds to near-term policy decisions rather than long-run expectations.',
  'CDS-ORC':'Credit protection on Orcus Energy, a high-yield borrower. Buying it is insurance against Orcus failing to repay its debt: you profit if the market decides that is more likely.',
  'CDS-ATB':'Credit protection on Atlas Bancorp, an investment-grade borrower. Buying it profits if the bank\'s creditworthiness deteriorates. The cleanest way to be short a bank without shorting the shares.'
};

const STRIKE_OFFSETS = [-0.15, 0, 0.15];   // 15% OTM put-side, ATM, 15% OTM call-side
const OPT_EXPIRIES   = [3, 5, 7];          // fixed expiry rounds (short / mid / back month)

let M = {};   // market object, rebuilt each round

function initMarket(){
  M = {
    equities: {},
    rate5y  : 4.00,     // % — drives swaps
    rate2y  : 4.35,
    creditHY: 380,      // bp — drives CDS on ORC
    creditIG: 115,      // bp — drives CDS on ATB
    index   : 0,
    indexVol: 0.22,
    impact  : {},       // bounded, decaying price offset from team demand/supply
    flow    : {}        // signed pressure accumulated between ticks
  };
  EQUITIES.forEach(e => M.equities[e.id] = { ...e });
  M.index = computeIndex();
}
function computeIndex(){
  let mc=0, base=0;
  EQUITIES.forEach(e=>{ mc += M.equities[e.id].px*e.shares; base += e.px*e.shares; });
  return 1000 * mc/base;
}

/* ------------------------------------------------------------
   INSTRUMENT BOOK — rebuilt from market each tick
   settle 'cash'   : pay/receive full premium (equities, options)
   settle 'margin' : post initial margin, P&L from price move (futures, swaps, CDS)
   ------------------------------------------------------------ */
function buildBook(round){
  const book = {};
  const r = M.rate5y/100;

  // --- Equities
  EQUITIES.forEach(e=>{
    const m = M.equities[e.id];
    book[e.id] = {
      id:e.id, kind:'EQUITY', label:`${e.id} · ${e.name}`, sector:e.sector,
      name:e.name, desc:e.desc, drivers:e.drivers,
      px:m.px, mult:1, settle:'cash', spreadBps:8,
      delta:1, gamma:0, vega:0, theta:0, iv:m.iv, beta:e.beta,
      under:e.id, marginRate:0.30
    };
  });

  // --- Index future (quarterly, cash settled)
  book['GBX'] = {
    id:'GBX', kind:'FUTURE', label:'GBX · Global 1000 Index Future', sector:'Index',
    px: M.index*Math.exp(r*0.25), mult:50, settle:'margin', spreadBps:4,
    delta:1, gamma:0, vega:0, theta:0, iv:M.indexVol, beta:1.0,
    under:'IDX', marginRate:0.10
  };
  // --- Energy future
  book['CRD'] = {
    id:'CRD', kind:'FUTURE', label:'CRD — Crude Oil Future', sector:'Commodity',
    px: 78.40 + (M.equities.ORC.px-71.80)*0.9, mult:1000, settle:'margin', spreadBps:6,
    delta:1, gamma:0, vega:0, theta:0, iv:0.34, beta:0.4,
    under:'OIL', marginRate:0.12
  };

  // --- Options on each equity + index
  const chain = [...EQUITIES.map(e=>({u:e.id, S:M.equities[e.id].px, iv:M.equities[e.id].iv, mult:100})),
                 {u:'GBX', S:M.index, iv:M.indexVol, mult:20}];
  chain.forEach(c=>{
    OPT_EXPIRIES.forEach(expRound=>{
      if (expRound <= round) return;                      // expired, no longer listed
      const T = Math.max((expRound - round)/4, 1/365);     // 1 round = 1 quarter
      /* Strikes are fixed when the round opens, never recomputed on a tick.
         Otherwise every 2-second price move would regenerate the ladder, the
         instrument IDs would change underneath people, and the chain would
         flicker while they were trying to click it. */
      const ladder = (M.strikes && M.strikes[c.u]) ||
                     STRIKE_OFFSETS.map(off=>Math.round(c.S*(1+off)*4)/4);
      ladder.forEach(K=>{
        ['C','P'].forEach(cp=>{
          const isCall = cp==='C';
          // skew: OTM puts richer
          const mny = Math.log(K/c.S);
          const iv  = Math.max(0.08, c.iv * (1 - 0.9*mny) );
          const g   = bs(c.S,K,T,M.rate5y/100,iv,isCall);
          const id  = `${c.u}-${cp}${K}-E${expRound}`;
          book[id] = {
            id, kind:'OPTION', label:`${c.u} ${cp==='C'?'Call':'Put'} ${K} exp R${expRound}`,
            sector:'Derivative', px:g.price, mult:c.mult, settle:'cash', spreadBps:60,
            delta:g.delta, gamma:g.gamma, vega:g.vega, theta:g.theta, iv,
            under:c.u, strike:K, expiryRound:expRound, cp, marginRate:1.0
          };
        });
      });
    });
  });

  // --- Interest rate swaps (price in points; long = receive fixed, gains when rates fall)
  book['IRS5'] = {
    id:'IRS5', kind:'SWAP', label:'IRS5 — 5y Receive-Fixed Swap (long = receive fixed)',
    sector:'Rates', px: 100 + (4.00 - M.rate5y)*4.6, mult:10000, settle:'margin', spreadBps:3,
    delta:0, gamma:0, vega:0, theta:0, iv:0, beta:-0.15, under:'RATE5', marginRate:0.05,
    note:'DV01 ≈ $4,600 per contract'
  };
  book['IRS2'] = {
    id:'IRS2', kind:'SWAP', label:'IRS2 — 2y Receive-Fixed Swap',
    sector:'Rates', px: 100 + (4.35 - M.rate2y)*1.9, mult:10000, settle:'margin', spreadBps:3,
    delta:0, gamma:0, vega:0, theta:0, iv:0, beta:-0.06, under:'RATE2', marginRate:0.03,
    note:'DV01 ≈ $1,900 per contract'
  };

  // --- CDS (price = spread in bp; long = BUY protection, gains when spreads widen)
  book['CDS-ORC'] = {
    id:'CDS-ORC', kind:'CDS', label:'CDS-ORC — Buy Protection on Orcus Energy (HY)',
    sector:'Credit', px: M.creditHY, mult:500, settle:'margin', spreadBps:200,
    delta:0, gamma:0, vega:0, theta:0, iv:0, beta:-0.35, under:'ORC', marginRate:0.08,
    note:'$500 P&L per 1bp; long = short credit'
  };
  book['CDS-ATB'] = {
    id:'CDS-ATB', kind:'CDS', label:'CDS-ATB — Buy Protection on Atlas Bancorp (IG)',
    sector:'Credit', px: M.creditIG, mult:500, settle:'margin', spreadBps:150,
    delta:0, gamma:0, vega:0, theta:0, iv:0, beta:-0.30, under:'ATB', marginRate:0.05,
    note:'$500 P&L per 1bp; long = short credit'
  };

  // attach the plain-English context every instrument should carry
  for(const i of Object.values(book)){
    if(INSTRUMENT_NOTES[i.id]) i.desc = INSTRUMENT_NOTES[i.id];
    if(i.kind==='OPTION'){
      // deliberately short: the full company profile lives on the equity row, and
      // repeating it across 126 option lines would triple the size of the book
      const u = EQUITIES.find(e=>e.id===i.under);
      i.desc = u
        ? `${i.cp==='C'?'A call':'A put'} on ${u.name}. You profit if ${i.under} ` +
          `${i.cp==='C'?'rises above':'falls below'} ${i.strike}. The most you can lose is the premium you pay.`
        : `${i.cp==='C'?'A call':'A put'} on the Global 1000 index at ${i.strike}. ` +
          `A view on, or a hedge against, the whole market rather than one company.`;
    }
  }
  return book;
}

/* ------------------------------------------------------------
   ROUND SELECTION — campaign, random, or facilitator-picked
   The 100-event library lives in scenarios.js. A session draws seven of them.
   ------------------------------------------------------------ */
const MAX_ROUNDS = 7;
const ROUND_MINS = [6,5,5,6,6,5,4];      // longer windows where more happens

function buildRounds(mode, campaignId){
  if(mode === 'random'){
    // keep it coherent: open calm, finish with a mark, vary the middle
    const calm = SCENARIOS.filter(s=>['macro','consumer','industrial','tech'].includes(s.cat));
    const mid  = SCENARIOS.filter(s=>!['tail'].includes(s.cat));
    const tail = SCENARIOS.filter(s=>s.cat==='tail' && s.id!=='QUARTER_END');
    const pick = a => a[Math.floor(Math.random()*a.length)].id;
    const out = [pick(calm)];
    while(out.length < 4){ const c = pick(mid); if(!out.includes(c)) out.push(c); }
    out.push(pick(tail));
    while(out.length < 6){ const c = pick(mid); if(!out.includes(c)) out.push(c); }
    out.push('QUARTER_END');
    return out;
  }
  const c = CAMPAIGNS.find(x=>x.id===campaignId) || CAMPAIGNS[0];
  return c.rounds.slice();
}

function scenarioFor(round){
  const id = (S.rounds||[])[round-1];
  return SCEN[id] || SCEN['QUARTER_END'];
}

/* ------------------------------------------------------------
   PRIVATE INTEL — the reason analysts exist
   Each analyst seat privately receives notes the PM cannot see. Notes mostly
   foreshadow the NEXT round's event, so a desk that reads them well positions
   ahead of the news. Some are deliberate red herrings, because a research
   process that never has to judge reliability teaches nothing.
   s:'signal' = it will play out.  s:'noise' = it will not.
   ------------------------------------------------------------ */
const COVERS = { EQUITY:['HLX','NVR','ATB','VDT'], MACRO:['rates','oil'],
                 CREDIT:['credit'], DERIV:['index vol','single-name vol'] };

/* Private research. Real signals come from the NEXT round's scenario, so a desk
   that reads its analysts positions ahead of the news. Everything else is noise
   from the pool, which is the point: analysts must judge, not just relay.

   newsMode controls how much information asymmetry exists between DESKS:
     'same' every team identical · 'role' same per role, all teams
     'full' every team gets a different draw                                   */
function hashStr(s){ let h=0; for(let i=0;i<String(s).length;i++) h=(h*31+String(s).charCodeAt(i))|0; return Math.abs(h); }

function intelFor(roleKey, slot, round, teamCode){
  if(!COVERS[roleKey]) return null;
  const covers = COVERS[roleKey];
  const cover  = covers[slot % covers.length];
  const next   = scenarioFor(round+1);
  const mode   = S.newsMode || 'role';

  /* A real signal if the coming event touches what this seat covers. Hints are
     hand-written where they exist and derived from the event's market impact
     otherwise, so every scenario briefs the desks it actually affects. */
  const hints = hintsFor(next);
  if(hints.length){
    const match = hints.find(h=>h.r===roleKey && (h.re===cover || covers.length===1));
    if(match && (mode!=='full' || hashStr(teamCode+round)%4 !== 0))
      return { round, cover:match.re, text:match.t, live:true };
  }
  const pool = NOISE[roleKey] || NOISE.EQUITY;
  const seed = mode==='same' ? round*7
             : mode==='role' ? round*7 + slot*13
             :                 round*7 + slot*13 + hashStr(teamCode)*3;
  return { round, cover, text: pool[seed % pool.length], live:false };
}

/* ------------------------------------------------------------
   RISK LIMITS
   ------------------------------------------------------------ */
const LIMITS = {
  grossExposure : 4.0,     // x NAV
  netExposure   : 2.0,     // x NAV  (abs)
  singleName    : 0.40,    // x NAV, abs delta-adjusted per underlying
  netVega       : 750_000, // $ per vol point, abs
  minCash       : -0.25    // cash may go to -25% NAV (margin/leverage floor)
};

/* ------------------------------------------------------------
   STATE
   ------------------------------------------------------------ */
let S = null;

function freshTeam(code){
  return {
    code, name:'', joined:false, bot:false, strategy:null,
    teamSecret: genSecret(),   // required to take a seat on this team
    seats:{},            // token -> {role, person, lastSeen}
    roundLog:[],         // scribe's per-round decision log, separate from the memo
    ideas:[],            // the desk's ticket queue
    ideaSeq:1,
    cash: START_CAP, positions:{}, realized:0,
    navHistory:[START_CAP], breaches:[], trades:[], memo:'',
    lastSeen:0
  };
}

function freshState(){
  seed = crypto.randomBytes(4).readUInt32LE(0) >>> 0 || 1;   // fresh, unpredictable market path each new game
  initMarket();
  const teams = {};
  for(let i=1;i<=NUM_TEAMS;i++){
    const code = 'TEAM'+String(i).padStart(2,'0');
    teams[code] = freshTeam(code);
  }
  return {
    gameId: genId(),
    phase:'lobby', round:0, roundEndsAt:0, roundLengthSec:360, lengthOverride:false,
    mode:'campaign', campaignId:'CLASSIC', rounds: buildRounds('campaign','CLASSIC'),
    newsMode:'role', paused:false, chaosLo:0.45, chaosHi:2.2, impactOn:false, impactK:1, candles:{}, tickCount:0, priceVersion:0,
    book: buildBook(0), teams, news:[], log:[],
    startedAt: Date.now()
  };
}

/* ------------------------------------------------------------
   AUTH — one token per person, not per team
   Each member takes a named seat on their team's desk and gets a private token.
   Permissions follow the seat's role, so an analyst physically cannot execute.
   ------------------------------------------------------------ */
const newToken = () => crypto.randomBytes(24).toString('hex');

/* ------------------------------------------------------------
   DESK ROLES — 14 seats per team
   exec: 'full'    can execute anything, approves large tickets
         'limited' can execute below APPROVAL_THRESHOLD
         'none'    submits ideas only
   ------------------------------------------------------------ */
const APPROVAL_THRESHOLD = 0.10;   // fraction of NAV above which the PM must approve
const HOLD_SECS          = 45;     // a risk hold lapses after this, so it cannot deadlock

const ROLES = {
  PM:       { label:'Portfolio Manager',      cap:1, exec:'full',    poll:2000,
              desc:'Sole authority on large trades. Approves or rejects the queue.' },
  TRADER:   { label:'Execution Trader',       cap:2, exec:'limited', poll:2000,
              desc:'Executes tickets below the approval threshold. Works the blotter.' },
  RISK:     { label:'Risk Manager',           cap:1, exec:'none',    poll:2000, canHold:true,
              desc:'Owns the limit framework. Can hold any ticket with a written reason.' },
  RESEARCH: { label:'Head of Research',       cap:1, exec:'none',    poll:3000, canPromote:true,
              desc:'Triages analyst ideas. Only what you promote reaches the PM.' },
  EQUITY:   { label:'Equity Analyst',         cap:4, exec:'none',    poll:4000, focus:'EQUITY',
              desc:'Company research. Submit single-name ideas with a thesis.' },
  MACRO:    { label:'Macro & Rates Analyst',  cap:2, exec:'none',    poll:4000, focus:'RATES',
              desc:'Curve, swaps and futures. Submit macro expressions.' },
  CREDIT:   { label:'Credit Analyst',         cap:2, exec:'none',    poll:4000, focus:'CREDIT',
              desc:'CDS and spreads. Submit credit ideas.' },
  DERIV:    { label:'Derivatives Specialist', cap:2, exec:'none',    poll:4000, focus:'OPTION',
              desc:'Options chain and Greeks. Submit hedges and structures.' },
  SCRIBE:   { label:'Scribe',                 cap:1, exec:'none',    poll:5000,
              desc:'Writes the investment memo. Worth 15 points.' }
};
const SEATS_PER_TEAM = 15;   // hard per-team roster cap. TRADER and CREDIT each allow a 2nd
                             // seat, but only ONE of the two extras may be filled (15, not 16).

// Who acts as PM when the PM seat is empty. Also the order shown on the roster.
const SENIORITY = ['PM','TRADER','RESEARCH','RISK','DERIV','MACRO','CREDIT','EQUITY','SCRIBE'];
const FOCUS_KINDS = {
  EQUITY:['EQUITY'], RATES:['SWAP','FUTURE'],
  CREDIT:['CDS','EQUITY'], OPTION:['OPTION','EQUITY']
};

function seatRoles(s){ return s.roles || (s.role ? [s.role] : []); }

function seatCounts(t){
  const n = {};
  for(const k of Object.keys(ROLES)) n[k]=0;
  for(const s of Object.values(t.seats||{}))
    for(const r of seatRoles(s)) if(n[r]!=null) n[r]++;
  return n;
}

function rank(s){                                   // lower is more senior
  return Math.min(...seatRoles(s).map(r=>{
    const i = SENIORITY.indexOf(r); return i<0 ? 99 : i;
  }), 99);
}

/* ------------------------------------------------------------
   CAPABILITIES — permissions are the union of a person's seats,
   plus acting authority when the desk is short-staffed.
   A team of any size, down to one person, must be able to trade.
   ------------------------------------------------------------ */
function capabilities(t, seat){
  const roles = seatRoles(seat);
  let exec='none', canHold=false, canPromote=false, poll=5000;
  const labels=[], focuses=[];

  for(const k of roles){
    const r = ROLES[k]; if(!r) continue;
    if(r.exec==='full') exec='full';
    else if(r.exec==='limited' && exec!=='full') exec='limited';
    canHold    = canHold    || !!r.canHold;
    canPromote = canPromote || !!r.canPromote;
    poll = Math.min(poll, r.poll);
    labels.push(r.label);
    focuses.push(r.focus || null);
  }

  const all = Object.values(t.seats||{});
  const acting = [];

  // Nobody holds full execution authority: the most senior person acts as PM.
  // Without this a desk with no PM could never fill a large ticket.
  const hasPM = all.some(s=>seatRoles(s).some(k=>ROLES[k] && ROLES[k].exec==='full'));
  if(!hasPM && all.length){
    const best = Math.min(...all.map(rank));
    const contenders = all.filter(s=>rank(s)===best)
                          .sort((a,b)=>(a.joinedAt||0)-(b.joinedAt||0));
    if(contenders[0] === seat){ exec='full'; acting.push('Acting PM'); }
  }

  // Nobody triages: anyone who can execute may also promote. A full-exec seat
  // could always promote, so only flag this for the limited-authority case.
  const hasResearch = all.some(s=>seatRoles(s).some(k=>ROLES[k] && ROLES[k].canPromote));
  if(!hasResearch && exec!=='none' && !canPromote){
    canPromote = true;
    if(exec !== 'full') acting.push('Acting Head of Research');
  }

  // Book scope: any seat without a focus (PM, trader, risk, scribe) sees everything.
  let kinds = null;
  if(focuses.length && !focuses.includes(null)){
    kinds = [...new Set(focuses.flatMap(f=>FOCUS_KINDS[f]||[]))];
  }
  if(exec==='full') kinds = null;      // an acting PM needs the whole market

  return { exec, canHold, canPromote, poll, labels, kinds, acting, roles };
}

function auth(q){
  const t = own(S.teams, String(q.code||'').toUpperCase());
  if(!t) return {err:'Invalid team code'};
  const s = typeof q.token === 'string' ? own(t.seats, q.token) : undefined;
  if(!s) return {err:'Your seat is no longer active. Log in again.'};
  s.lastSeen = Date.now();
  t.lastSeen = Date.now();
  return {t, seat:s, cap:capabilities(t,s)};
}

/* ------------------------------------------------------------
   PER-ROUND TASK — nobody gets to spectate
   Every seat owns one obligation each round. It takes seconds, but it means
   there is never a person on the desk with nothing to do.
   ------------------------------------------------------------ */
function taskFor(t, seat, cap){
  const r = S.round;
  if(!r) return null;
  const done = (seat.tasks||{})[r];
  const roles = seatRoles(seat);
  const analyst = roles.find(k=>COVERS[k]);

  if(analyst){
    const cover = COVERS[analyst][(seat.slot||0) % COVERS[analyst].length];
    return { kind:'call', cover, done:!!done,
      label:`Submit your call on ${cover}`,
      help:'Up, down or flat by the end of this round. You are scored on whether you were right.' };
  }
  if(cap.canHold)   return { kind:'riskcheck', done:!!done,
      label:'File this round\'s risk check',
      help:'Review the limit meters and either flag a concern or sign off as all clear.' };
  if(cap.canPromote)return { kind:'triage', done:!!done,
      label:'Clear the ticket queue',
      help:'Promote or reject at least one ticket so the PM sees a filtered list.' };
  if(roles.includes('SCRIBE')) return { kind:'log', done:!!done,
      label:'Log one decision from this round',
      help:'One line on what the desk did and why. This becomes your memo.' };
  return null;   // PM and trader are busy enough
}

function markTask(seat){
  seat.tasks = seat.tasks || {};
  seat.tasks[S.round] = true;
}

/* Score analyst calls once the next round's prices are known. */
/* What each analyst seat is actually calling. Macro, credit and derivatives
   analysts cover markets rather than companies, so their calls cannot be read
   off M.equities. Each cover needs its own current value and its own idea of
   what counts as a move, since 2% of a rate is not comparable to 2% of a share. */
function coverValue(id){
  switch(id){
    case 'rates':            return M.rate5y;
    case 'oil':              return 78.40 + (M.equities.ORC.px - 71.80) * 0.9;
    case 'credit':           return M.creditHY;
    case 'index vol':        return M.indexVol;
    case 'single-name vol':  return EQUITIES.reduce((a,e)=>a + M.equities[e.id].iv, 0) / EQUITIES.length;
    default:                 return M.equities[id] ? M.equities[id].px : null;
  }
}
// a move smaller than this counts as FLAT
const COVER_BAND = { rates:0.025, credit:0.03, 'index vol':0.04, 'single-name vol':0.04 };

function snapshotCovers(){
  const p = Object.fromEntries(EQUITIES.map(e=>[e.id, M.equities[e.id].px]));
  ['rates','oil','credit','index vol','single-name vol'].forEach(k=>{ p[k] = coverValue(k); });
  return p;
}

function scoreCalls(prevPx){
  for(const t of Object.values(S.teams)){
    for(const seat of Object.values(t.seats||{})){
      const c = (seat.calls||{})[S.round-1];
      if(!c || c.scored) continue;
      const before = prevPx[c.cover], after = coverValue(c.cover);
      // never mark a call scored unless it genuinely could be judged, or the
      // terminal ends up reporting "undefined (NaN%)" and docking points for it
      if(before == null || after == null || !isFinite(before) || !isFinite(after) || before === 0) continue;

      const move = (after - before) / Math.abs(before);
      const band = COVER_BAND[c.cover] != null ? COVER_BAND[c.cover] : 0.02;
      const actual = move > band ? 'UP' : move < -band ? 'DOWN' : 'FLAT';
      c.actual = actual; c.move = move; c.scored = true;
      c.right = (c.dir === actual);
      seat.score = seat.score || { right:0, wrong:0, filled:0, holds:0 };
      if(c.right) seat.score.right++; else seat.score.wrong++;
    }
  }
}

function personalPoints(seat){
  const s = seat.score || {};
  return (s.right||0)*10 - (s.wrong||0)*2 + (s.filled||0)*4 + (s.holds||0)*6;
}

/* Persistence is throttled + async: a mutation marks the state dirty and a single
   coalesced write lands at most ~once per second, written to a temp file then
   atomically renamed. This stops heavy trading from blocking the event loop with
   dozens of full-state writes per second. Worst case on a crash is losing under a
   second of activity, which the 10s interval, the SIGTERM flush and manual BACKUP
   all cover. State is served from memory, so no request depends on the file. */
let _saveDirty=false, _saveTimer=null, _saving=false;
function flushSave(){
  _saveTimer=null;
  if(!_saveDirty || _saving) return;
  _saveDirty=false; _saving=true;
  let data; try{ data=JSON.stringify({S,M,seed}); }catch(e){ _saving=false; return; }
  fs.writeFile(SAVE_FILE+'.tmp', data, err=>{
    if(!err){ try{ fs.renameSync(SAVE_FILE+'.tmp', SAVE_FILE); }catch(e){} }
    _saving=false;
    if(_saveDirty && !_saveTimer) _saveTimer=setTimeout(flushSave, 1000);
  });
}
function save(){ _saveDirty=true; if(!_saveTimer && !_saving) _saveTimer=setTimeout(flushSave, 1000); }
function saveSync(){ try{ fs.writeFileSync(SAVE_FILE, JSON.stringify({S,M,seed})); }catch(e){} }
/* Saved state from an earlier build can have the old shape: `seats` as a counter
   and a single `token` per team. Normalise on load so a redeploy over a live
   service degrades to "everyone logs in again" rather than breaking seating. */
function migrate(st){
  if(!st || !st.teams) return st;
  for(const t of Object.values(st.teams)){
    if(typeof t.seats !== 'object' || t.seats === null) t.seats = {};
    for(const [tok,s] of Object.entries(t.seats)){
      if(!s || typeof s !== 'object'){ delete t.seats[tok]; continue; }
      if(!s.roles) s.roles = s.role ? [s.role] : ['PM'];
      if(!s.joinedAt) s.joinedAt = Date.now();
    }
    delete t.token;
    if(!t.teamSecret) t.teamSecret = genSecret();
    if(!Array.isArray(t.ideas)) t.ideas = [];
    if(!t.ideaSeq) t.ideaSeq = (t.ideas.reduce((a,i)=>Math.max(a,i.id||0),0)) + 1;
    if(!Array.isArray(t.navHistory) || !t.navHistory.length) t.navHistory = [START_CAP];
    if(!Array.isArray(t.pushed)) t.pushed = [];
    if(!Array.isArray(t.roundLog)) t.roundLog = [];
  }
  if(!st.gameId) st.gameId = genId();
  if(st.chaosLo==null) st.chaosLo = 0.45;
  if(st.chaosHi==null) st.chaosHi = 2.2;
  if(st.impactOn==null) st.impactOn = false;
  if(st.impactK==null)  st.impactK = 1;
  if(!st.bookVersion) st.bookVersion = 1;
  if(!st.rounds || !st.rounds.length) st.rounds = buildRounds('campaign','CLASSIC');
  if(!st.candles) st.candles = {};
  if(!st.newsMode) st.newsMode = 'role';
  return st;
}

function load(){
  try{
    const d = JSON.parse(fs.readFileSync(SAVE_FILE,'utf8'));
    S = migrate(d.S); M = d.M; seed = d.seed;
    if(!S || !S.teams) return false;
    S.book = buildBook(S.round || 0);      // rebuild against the running code
    retainHeldOptions(S.book, S.round || 0);
    return true;
  }catch(e){ return false; }
}

/* ------------------------------------------------------------
   PORTFOLIO ANALYTICS
   ------------------------------------------------------------ */
function markToMarket(t){
  let mv=0, marginUsed=0, gross=0, net=0, vega=0, gamma=0, theta=0;
  const byUnder = {};
  const rows = [];

  for(const [id,p] of Object.entries(t.positions)){
    if(!p.qty) continue;
    const inst = S.book[id];
    if(!inst) continue;
    const notional = inst.px * p.qty * inst.mult;
    const deltaNotional = (inst.kind==='OPTION')
      ? inst.delta * p.qty * inst.mult * (S.book[inst.under] ? S.book[inst.under].px : inst.strike)
      : (inst.kind==='SWAP'||inst.kind==='CDS') ? notional * 0.25 : notional;

    let value=0, upl=0;
    if(inst.settle==='cash'){ value = notional; mv += value; }
    else { upl = (inst.px - p.avg) * p.qty * inst.mult; mv += upl;
           marginUsed += Math.abs(notional) * inst.marginRate; }

    gross += Math.abs(deltaNotional);
    net   += deltaNotional;
    vega  += (inst.vega||0) * p.qty * inst.mult;
    gamma += (inst.gamma||0) * p.qty * inst.mult;
    theta += (inst.theta||0) * p.qty * inst.mult;
    byUnder[inst.under] = (byUnder[inst.under]||0) + deltaNotional;

    rows.push({ id, label:inst.label, kind:inst.kind, qty:p.qty, avg:p.avg, px:inst.px,
                mult:inst.mult, settle:inst.settle, value, upl,
                pnl: inst.settle==='cash' ? (inst.px-p.avg)*p.qty*inst.mult : upl,
                delta:deltaNotional, vega:(inst.vega||0)*p.qty*inst.mult });
  }
  const nav = t.cash + mv;
  return { nav, mv, marginUsed, gross, net, vega, gamma, theta, byUnder, rows };
}

function checkLimits(t, a){
  const b = [];
  if(a.nav<=0) { b.push('INSOLVENT'); return b; }
  if(a.gross/a.nav > LIMITS.grossExposure)        b.push(`Gross exposure ${(a.gross/a.nav).toFixed(2)}x > ${LIMITS.grossExposure}x`);
  if(Math.abs(a.net)/a.nav > LIMITS.netExposure)  b.push(`Net exposure ${(a.net/a.nav).toFixed(2)}x > ±${LIMITS.netExposure}x`);
  if(Math.abs(a.vega) > LIMITS.netVega)           b.push(`Net vega $${Math.round(a.vega).toLocaleString()} > ±$${LIMITS.netVega.toLocaleString()}`);
  for(const [u,d] of Object.entries(a.byUnder)){
    if(Math.abs(d)/a.nav > LIMITS.singleName)     b.push(`${u} concentration ${(Math.abs(d)/a.nav*100).toFixed(0)}% > ${LIMITS.singleName*100}%`);
  }
  if(t.cash/a.nav < LIMITS.minCash)               b.push(`Cash ${(t.cash/a.nav*100).toFixed(0)}% of NAV below ${LIMITS.minCash*100}% floor`);
  return b;
}

/* ------------------------------------------------------------
   TRADING
   ------------------------------------------------------------ */
function executeTrade(team, instId, qty){
  if(S.phase!=='open') return {ok:false, msg:'Market is closed.'};
  const inst = own(S.book, instId);
  if(!inst) return {ok:false, msg:'Unknown instrument.'};
  qty = Math.round(Number(qty));
  if(!qty || !isFinite(qty)) return {ok:false, msg:'Invalid quantity.'};
  if(Math.abs(qty) > MAX_ORDER)
    return {ok:false, msg:`Maximum ${MAX_ORDER.toLocaleString()} units per order. Split it into two tickets.`};

  // cross the spread
  const half = inst.spreadBps/10000;
  const fill = inst.px * (1 + (qty>0? half : -half));

  const p = team.positions[instId] || {qty:0, avg:0};
  const before = p.qty;

  if(inst.settle==='cash'){
    const cost = fill*qty*inst.mult;
    if(team.cash - cost < -0.30*Math.max(markToMarket(team).nav,1))
      return {ok:false, msg:'Insufficient cash / borrow capacity for this trade.'};
    team.cash -= cost;
  } else {
    const analytics = markToMarket(team);
    const addMargin = Math.abs(fill*qty*inst.mult)*inst.marginRate;
    if(analytics.nav - analytics.marginUsed - addMargin < 0)
      return {ok:false, msg:'Insufficient margin capacity for this trade.'};
    // realise P&L on the closing portion
    if(before !== 0 && Math.sign(qty) !== Math.sign(before)){
      const closed = Math.min(Math.abs(qty), Math.abs(before)) * Math.sign(before);
      const r = (fill - p.avg) * closed * inst.mult;
      team.cash += r; team.realized += r;
    }
  }

  // weighted average entry
  if(before === 0 || Math.sign(qty) === Math.sign(before)){
    p.avg = (p.avg*Math.abs(before) + fill*Math.abs(qty)) / (Math.abs(before)+Math.abs(qty));
  } else if(Math.abs(qty) > Math.abs(before)){
    p.avg = fill;
  }
  p.qty = before + qty;
  if(p.qty === 0){ delete team.positions[instId]; } else { team.positions[instId] = p; }

  const rec = { t:Date.now(), round:S.round, inst:instId, label:inst.label, qty, px:fill,
                notional: fill*qty*inst.mult };
  team.trades.push(rec);
  S.log.unshift({ t:Date.now(), team:team.code, name:team.name,
                  msg:`${qty>0?'BUY':'SELL'} ${Math.abs(qty)} ${instId} @ ${fill.toFixed(2)}` });
  S.log = S.log.slice(0,300);
  if(!team.bot && S.impactOn) addFlow(inst, qty, fill);   // human demand/supply moves the market
  return {ok:true, msg:`Filled ${qty>0?'BUY':'SELL'} ${Math.abs(qty)} ${instId} @ ${fill.toFixed(2)}`, fill};
}

/* ------------------------------------------------------------
   IDEA QUEUE — the desk workflow
   Analyst submits → Head of Research promotes → PM approves → fills.
   Small tickets can be filled by the Execution Trader without the PM.
   Risk can hold anything, but a hold lapses so it cannot jam a round.
   ------------------------------------------------------------ */
function ticketNotional(t, inst, qty){
  const i = own(S.book, inst);
  if(!i) return 0;
  return Math.abs(i.px * qty * i.mult);
}
function isLarge(t, inst, qty){
  const nav = Math.max(markToMarket(t).nav, 1);
  return ticketNotional(t, inst, qty) / nav >= APPROVAL_THRESHOLD;
}
function liveHold(idea){
  return idea.heldAt && (Date.now() - idea.heldAt) < HOLD_SECS*1000;
}
function ideaView(t){
  return (t.ideas||[]).slice(-40).reverse().map(i=>({
    ...i,
    held: liveHold(i),
    holdSecsLeft: liveHold(i) ? Math.ceil(HOLD_SECS - (Date.now()-i.heldAt)/1000) : 0
  }));
}

function submitIdea(t, seat, cap, inst, qty, thesis){
  if(!own(S.book, inst)) return {ok:false, msg:'Unknown instrument.'};
  qty = Math.round(Number(qty));
  if(!qty || !isFinite(qty)) return {ok:false, msg:'Enter a quantity.'};
  if(!thesis || String(thesis).trim().length < 15)
    return {ok:false, msg:'Give the PM a one-line thesis, at least 15 characters.'};
  const open = (t.ideas||[]).filter(i=>i.status==='pending'||i.status==='promoted').length;
  if(open >= 25) return {ok:false, msg:'The queue is full. Wait for the desk to clear some.'};

  const idea = {
    id: t.ideaSeq++, inst, qty,
    label: S.book[inst].label,
    thesis: String(thesis).slice(0,240),
    from: seat.person, role: seatRoles(seat)[0] || 'EQUITY',
    large: isLarge(t, inst, qty),
    status: 'pending', t: Date.now(),
    heldAt: null, holdNote: '', note: ''
  };
  t.ideas.push(idea);
  return {ok:true, msg:`Ticket #${idea.id} submitted to the desk.`, id:idea.id};
}

function actOnIdea(t, seat, cap, id, action, note){
  const idea = (t.ideas||[]).find(i=>i.id === Number(id));
  if(!idea) return {ok:false, msg:'Ticket not found.'};
  if(idea.status==='filled' || idea.status==='rejected')
    return {ok:false, msg:'That ticket is already closed.'};

  const role = cap;

  if(action==='hold'){
    if(!role.canHold) return {ok:false, msg:'Only the Risk Manager can hold a ticket.'};
    idea.heldAt = Date.now();
    idea.holdNote = String(note||'').slice(0,140) || 'Held by risk.';
    idea.status = 'held';
    idea.heldBy = seat.person;
    // a hold on a ticket that would have breached a limit is the job done well
    const a = markToMarket(t);
    if(isLarge(t, idea.inst, idea.qty) || checkLimits(t,a).length){
      seat.score = seat.score||{right:0,wrong:0,filled:0,holds:0}; seat.score.holds++;
    }
    return {ok:true, msg:`Ticket #${idea.id} held for ${HOLD_SECS}s.`};
  }
  if(action==='unhold'){
    if(!role.canHold) return {ok:false, msg:'Only the Risk Manager can lift a hold.'};
    idea.heldAt = null; idea.status = idea.note ? 'promoted' : 'pending';
    return {ok:true, msg:`Hold lifted on #${idea.id}.`};
  }
  if(action==='promote'){
    if(!role.canPromote && role.exec!=='full')
      return {ok:false, msg:'Only the Head of Research or the PM can promote a ticket.'};
    if(idea.from === seat.person && !role.canPromote && role.exec!=='full')
      return {ok:false, msg:'You cannot promote your own idea.'};
    idea.status = 'promoted';
    idea.note = String(note||'').slice(0,140);
    return {ok:true, msg:`Ticket #${idea.id} promoted to the PM.`};
  }
  if(action==='reject'){
    if(role.exec==='none' && !role.canPromote)
      return {ok:false, msg:'You cannot reject tickets.'};
    idea.status = 'rejected';
    idea.note = String(note||'').slice(0,140);
    return {ok:true, msg:`Ticket #${idea.id} rejected.`};
  }
  if(action==='approve'){
    if(role.exec==='none') return {ok:false, msg:'You cannot execute. Ask the PM or the trader.'};
    if(liveHold(idea))
      return {ok:false, msg:`Risk is holding this ticket: ${idea.holdNote}`};
    if(role.exec==='limited' && isLarge(t, idea.inst, idea.qty))
      return {ok:false, msg:`Above ${APPROVAL_THRESHOLD*100}% of NAV. This one needs the PM.`};

    const r = executeTrade(t, idea.inst, idea.qty);
    if(!r.ok) return r;
    idea.status = 'filled';
    idea.filledBy = seat.person;
    idea.fillPx = r.fill;
    // credit the analyst whose idea it was, not the person who clicked fill
    for(const s of Object.values(t.seats||{})){
      if(s.person === idea.from){ s.score = s.score||{right:0,wrong:0,filled:0,holds:0}; s.score.filled++; }
    }
    return {ok:true, msg:`#${idea.id} ${r.msg}`};
  }
  return {ok:false, msg:'Unknown action.'};
}

/* ------------------------------------------------------------
   DEMO MODE — 16 bot funds so you can rehearse with a real leaderboard
   Each bot runs a distinct archetype and trades every round. They exist to make
   the monitor, leaderboard and scorecard look like a live session while you play
   TEAM01 yourself. They use their own RNG so adding them never changes the
   market path.
   ------------------------------------------------------------ */
let botSeed = 987654321;
function brnd(){ botSeed = (botSeed*1664525 + 1013904223) % 4294967296; return botSeed/4294967296; }
const bpick = a => a[Math.floor(brnd()*a.length)];

const BOT_FUNDS = [
  ['Ridgeline Partners','hedged_equity'], ['Blackvane Capital','long_beta'],
  ['Kestrel Asset Mgmt','tail_hedge'],    ['Perihelion Fund','vol_seller'],
  ['Ironwood Global','rates_carry'],      ['Saxon Ridge','credit_short'],
  ['Halcyon Alpha','momentum'],           ['Cairnstone LP','mean_revert'],
  ['Northgate Macro','rates_carry'],      ['Vellum Partners','hedged_equity'],
  ['Drayton Capital','long_beta'],        ['Ashgrove Fund','vol_seller'],
  ['Lattice Point','tail_hedge'],         ['Bellweather LP','momentum'],
  ['Quarry Lane','credit_short'],         ['Sable Ridge Capital','levered_directional']
];

const BOT_MEMOS = {
  hedged_equity:'Core long book in quality names with an index futures overlay sized to keep net exposure near one turn. The overlay cost us on the way up but meant we carried risk through the drawdown without breaching limits. Would size the hedge dynamically off realised vol rather than holding it static across the whole quarter.',
  long_beta:'Straight directional long book, concentrated in high-beta names on the view that policy support arrives before fundamentals break. No hedge. That was the call and it cut both ways: full participation in the rally and full participation in the drawdown. In hindsight a cheap put spread would have cost little and bought optionality.',
  tail_hedge:'Long equity funded partly by carry, with out-of-the-money index puts held as a standing tail hedge. The hedge bled premium for the first half and paid for itself several times over in the cascade. Key mistake was not monetising the puts at the low, we held them into the reversal and gave back most of the gain.',
  vol_seller:'Systematic short volatility, selling out-of-the-money strangles for premium against a modest long delta. Worked cleanly while realised vol stayed under implied, then the correlation event repriced the whole surface against us. Position sizing off vega rather than notional would have limited the damage materially.',
  rates_carry:'Expressed the macro view through the curve rather than equities: receive fixed at the five year point, funded flat, sized to a DV01 budget. The inflation print hurt initially but the policy response validated the trade. Modest equity sleeve alongside for beta. Cleanest risk-adjusted return of anything we looked at.',
  credit_short:'Bought protection on the weakest balance sheet in the coverage set and paired it with a modest equity short in the same name. Capital structure expression of a single thesis. Provisioning news validated it and spreads did the work. Should have taken profit into the widening rather than holding through the policy response.',
  momentum:'Rules-based: add to whatever outperformed the prior quarter, cut whatever lagged. Captured the biotech and semiconductor moves cleanly. The weakness is well known and showed up here too, the strategy is structurally long at the top and short at the bottom, so the reversal round was expensive.',
  mean_revert:'Bought the biggest decliners each quarter on the assumption that dislocation creates value. Worked on the idiosyncratic selloffs where the move was sentiment, failed badly on the bank where the move was a genuine impairment. The lesson is that mean reversion needs a solvency filter before it is safe to run.',
  levered_directional:'Maximum permitted gross, concentrated directional risk, no hedge. The objective was to test the limit framework rather than to run a survivable book. It breached concentration and gross repeatedly and the drawdown penalty reflects that. Instructive as a demonstration of why the limits exist.'
};

const MAX_ORDER = 500000;      // also enforced in executeTrade
function botQty(nav, px, mult, frac){
  // Clamp to the order-size cap. A 45% position in a $33 stock needs 1.7m
  // shares, which the cap rejects, and the bot would silently do nothing.
  const q = Math.floor((nav*frac)/(px*mult));
  return Math.min(MAX_ORDER, Math.max(1, q));
}

function runBots(){
  const B = S.book;
  const eqIds = EQUITIES.map(e=>e.id);
  const prev = S.prevPx || {};

  for(const t of Object.values(S.teams)){
    if(!t.bot) continue;
    const a0 = markToMarket(t);
    const nav = a0.nav;
    if(nav <= 5_000_000) continue;                 // effectively blown up, stop trading

    const strat = t.strategy;
    const jitter = 0.7 + brnd()*0.6;               // no two bots size identically
    const eqPick = () => bpick(eqIds);
    const put  = u => Object.values(B).find(i=>i.kind==='OPTION'&&i.under===u&&i.cp==='P'&&i.expiryRound>S.round);
    const call = u => Object.values(B).find(i=>i.kind==='OPTION'&&i.under===u&&i.cp==='C'&&i.expiryRound>S.round);
    const go = (id, frac) => { const i=B[id]; if(!i) return;
      executeTrade(t, id, Math.sign(frac)*botQty(nav, i.px, i.mult, Math.abs(frac)*jitter)); };

    switch(strat){
      case 'hedged_equity':
        go(eqPick(), 0.30); go(eqPick(), 0.25);
        go('GBX', -0.35);
        break;

      case 'long_beta':
        go(eqPick(), 0.40); go(eqPick(), 0.30); go(eqPick(), 0.20);
        break;

      case 'tail_hedge': {
        go(eqPick(), 0.35); go(eqPick(), 0.25);
        const p = put('GBX'); if(p) go(p.id, 0.02);
        break;
      }

      case 'vol_seller': {
        const c = call(eqPick()), p = put(eqPick());
        if(c) go(c.id, -0.012);
        if(p) go(p.id, -0.012);
        go(eqPick(), 0.20);
        break;
      }

      case 'rates_carry':
        go('IRS5', 0.55); go(eqPick(), 0.20);
        if(brnd()<0.4) go('IRS2', 0.25);
        break;

      case 'credit_short':
        go('CDS-ORC', 0.25);
        if(brnd()<0.5) go('CDS-ATB', 0.20);
        go(eqPick(), -0.15);
        break;

      case 'momentum': {
        const ranked = eqIds.slice().sort((x,y)=>
          ((B[y].px/(prev[y]||B[y].px))-1) - ((B[x].px/(prev[x]||B[x].px))-1));
        const spread = Math.abs((B[ranked[0]].px/(prev[ranked[0]]||B[ranked[0]].px)) -
                                (B[ranked[5]].px/(prev[ranked[5]]||B[ranked[5]].px)));
        // round one has no prior move to rank on, so open a starter book instead
        if(spread < 0.001){ go(eqPick(), 0.30); go(eqPick(), 0.20); }
        else go(ranked[0], 0.45);
        break;
      }

      case 'mean_revert': {
        const ranked = eqIds.slice().sort((x,y)=>
          ((B[x].px/(prev[x]||B[x].px))-1) - ((B[y].px/(prev[y]||B[y].px))-1));
        const spread = Math.abs((B[ranked[0]].px/(prev[ranked[0]]||B[ranked[0]].px)) -
                                (B[ranked[5]].px/(prev[ranked[5]]||B[ranked[5]].px)));
        if(spread < 0.001){ go(eqPick(), 0.30); go(eqPick(), 0.20); }
        else go(ranked[0], 0.45);
        break;
      }

      case 'levered_directional':
        go('GBX', 1.60); go(eqPick(), 0.60);
        break;
    }

    // occasional profit-taking so blotters and realised P&L look lived-in
    if(brnd() < 0.35){
      const open = Object.entries(t.positions).filter(([,p])=>p.qty);
      if(open.length){
        const [id,p] = bpick(open);
        executeTrade(t, id, -Math.round(p.qty*(0.3+brnd()*0.4)) || -Math.sign(p.qty));
      }
    }
  }
}

function fillDemoTeams(){
  let n = 0;
  for(let i=2;i<=NUM_TEAMS;i++){                   // TEAM01 left free for you
    const code = 'TEAM'+String(i).padStart(2,'0');
    const t = S.teams[code];
    if(!t || t.joined) continue;                   // never overwrite a real team
    const [name, strat] = BOT_FUNDS[n % BOT_FUNDS.length];
    t.name = name; t.joined = true; t.bot = true; t.strategy = strat;
    t.seats = {};                                  // no person occupies a bot desk
    t.memo = BOT_MEMOS[strat] || '';
    n++;
  }
  // bots trade immediately if the market is already open
  if(S.phase === 'open') runBots();
  return n;
}

/* ------------------------------------------------------------
   ROUND ENGINE
   ------------------------------------------------------------ */
/* Options are struck off the prevailing spot each round, so a strike that existed
   last round may not be regenerated. Any option a team still holds must survive in
   the book (repriced) until it expires, or the position would be stranded. */
function retainHeldOptions(book, round){
  const held = new Set();
  for(const t of Object.values(S.teams))
    for(const [id,p] of Object.entries(t.positions)) if(p.qty) held.add(id);

  for(const id of held){
    if(book[id]) continue;
    const m = /^(.+)-([CP])([\d.]+)-E(\d+)$/.exec(id);
    if(!m) continue;
    const [,under,cp,kStr,eStr] = m;
    const K = Number(kStr), expiryRound = Number(eStr);
    const isCall = cp==='C';
    const S0   = under==='GBX' ? M.index : (M.equities[under] ? M.equities[under].px : K);
    const bIv  = under==='GBX' ? M.indexVol : (M.equities[under] ? M.equities[under].iv : 0.30);
    const mult = under==='GBX' ? 20 : 100;
    const T    = Math.max((expiryRound - round)/4, 1/365);
    const iv   = Math.max(0.08, bIv * (1 - 0.9*Math.log(K/S0)));
    const g    = bs(S0, K, T, M.rate5y/100, iv, isCall);
    book[id] = {
      id, kind:'OPTION', label:`${under} ${isCall?'Call':'Put'} ${K} exp R${expiryRound}`,
      sector:'Derivative', px:g.price, mult, settle:'cash', spreadBps:60,
      delta:g.delta, gamma:g.gamma, vega:g.vega, theta:g.theta, iv,
      under, strike:K, expiryRound, cp, marginRate:1.0, legacy:true
    };
  }
}

function expireOptions(){
  for(const t of Object.values(S.teams)){
    for(const [id,p] of Object.entries({...t.positions})){
      const inst = S.book[id];
      if(!inst || inst.kind!=='OPTION') continue;
      if(inst.expiryRound > S.round) continue;
      const u = inst.under==='GBX' ? M.index : M.equities[inst.under].px;
      const intr = inst.cp==='C' ? Math.max(u-inst.strike,0) : Math.max(inst.strike-u,0);
      t.cash += intr * p.qty * inst.mult;
      delete t.positions[id];
      S.log.unshift({ t:Date.now(), team:t.code, name:t.name,
        msg:`EXPIRY ${id} settled at ${intr.toFixed(2)} (${p.qty} lots)` });
    }
  }
}

/* ------------------------------------------------------------
   LIVE TICK ENGINE
   Prices move every TICK_MS toward the round's target with noise on top, so
   the market is alive between rounds rather than frozen. Candles are recorded
   for charting and streamed to clients as deltas.
   ------------------------------------------------------------ */
const TICK_MS      = 2000;
const CANDLE_TICKS = 3;        // one candle per 6 seconds
const MAX_CANDLES  = 400;
const SERIES = ['HLX','NVR','ATB','ORC','VDT','KYN','IDX'];

function seriesPx(id){
  return id==='IDX' ? M.index : (M.equities[id] ? M.equities[id].px : 0);
}
/* Freeze the option strike ladder for the round. Called when a round opens. */
function setStrikes(){
  M.strikes = {};
  EQUITIES.forEach(e=>{
    const S0 = M.equities[e.id].px;
    M.strikes[e.id] = STRIKE_OFFSETS.map(o=>Math.round(S0*(1+o)*4)/4);
  });
  M.strikes['GBX'] = STRIKE_OFFSETS.map(o=>Math.round(M.index*(1+o)*4)/4);
}

function openCandles(){
  S.candles = S.candles || {};
  SERIES.forEach(id=>{
    S.candles[id] = S.candles[id] || [];
    const p = seriesPx(id);
    S.candles[id].push({ t:Date.now(), o:p, h:p, l:p, c:p, r:S.round });
    if(S.candles[id].length > MAX_CANDLES) S.candles[id].shift();
  });
  S.tickCount = 0;
}
function recordCandles(){
  S.candles = S.candles || {};
  const newBar = (S.tickCount % CANDLE_TICKS) === 0;
  SERIES.forEach(id=>{
    const arr = S.candles[id] = S.candles[id] || [];
    const p = seriesPx(id);
    if(newBar || !arr.length){
      arr.push({ t:Date.now(), o:p, h:p, l:p, c:p, r:S.round });
      if(arr.length > MAX_CANDLES) arr.shift();
    } else {
      const b = arr[arr.length-1];
      b.c = p; b.h = Math.max(b.h,p); b.l = Math.min(b.l,p);
    }
  });
}

/* ------------------------------------------------------------
   MARKET IMPACT (demand / supply across teams)
   Human trades add signed pressure per underlying to M.flow. Once per tick that
   pressure is folded into a small, decaying, hard-capped offset on the round's
   price target (M.impact): buying lifts a price, selling lowers it, for everyone.
   Every cap sits BELOW the scenario's "material move", so the news direction (and
   the analyst scoring that rides on it) always wins; the offset fades when trading
   stops. Off by default; bots never contribute. Uses no RNG, so with the feature
   off the market path is byte-for-byte identical to before. */
const IMPACT_REF   = 100_000_000;   // $ notional that counts as one unit of pressure
const IMPACT_BASE  = 0.9;           // base responsiveness (scaled by the admin strength)
const IMPACT_DECAY = 0.88;          // per-tick fade of the standing offset
const IMPACT_KEYS  = ['HLX','NVR','ATB','ORC','VDT','KYN','rate5y','rate2y','creditHY','creditIG'];
const EQ = ['HLX','NVR','ATB','ORC','VDT','KYN'];
// absolute caps per key, each deliberately below the scenario material-move floor
const IMPACT_CAP  = { HLX:0.009,NVR:0.009,ATB:0.009,ORC:0.009,VDT:0.009,KYN:0.009,
                      rate5y:0.015, rate2y:0.015, creditHY:7, creditIG:7 };
// converts normalised pressure into each key's offset units (fraction / rate pts / bp)
const IMPACT_UNIT = { HLX:0.0125,NVR:0.0125,ATB:0.0125,ORC:0.0125,VDT:0.0125,KYN:0.0125,
                      rate5y:0.03, rate2y:0.03, creditHY:80, creditIG:80 };

function addFlow(inst, qty, px){
  if(!inst) return;
  M.flow = M.flow || {};
  const bump=(k,v)=>{ if(k && IMPACT_CAP[k]!=null && isFinite(v)) M.flow[k]=(M.flow[k]||0)+v; };
  const dn = px*qty*inst.mult;                               // signed $ notional
  switch(inst.kind){
    case 'EQUITY': bump(inst.under, dn); break;              // under === id for equities
    case 'FUTURE':
      if(inst.id==='CRD') bump('ORC', dn);                  // crude -> the oil name
      else EQ.forEach(e=>bump(e, dn/6));                    // index future -> whole basket
      break;
    case 'OPTION': {
      const u=inst.under;
      const spot = M.equities[u] ? M.equities[u].px : (u==='GBX'?M.index:px);
      const ddn = (inst.delta||0)*qty*inst.mult*spot;        // delta-notional, signed (put buy -> underlier down)
      if(u==='GBX') EQ.forEach(e=>bump(e, ddn/6)); else bump(u, ddn);
      break;
    }
    case 'SWAP': bump(inst.under==='RATE2'?'rate2y':'rate5y', -dn*0.25); break;  // buy receive-fixed -> rate down
    case 'CDS':  bump(inst.under==='ATB'?'creditIG':'creditHY', dn*0.25); break; // buy protection -> spread up
  }
}

function stepImpact(){
  M.impact = M.impact || {};
  const flow = M.flow || {};
  const K = IMPACT_BASE * (S.impactK || 1);
  for(const k of IMPACT_KEYS){
    let off = (M.impact[k]||0) * IMPACT_DECAY;                       // fade the standing offset
    if(S.impactOn) off += K * (flow[k]||0) / IMPACT_REF * IMPACT_UNIT[k];
    const cap = IMPACT_CAP[k];
    M.impact[k] = Math.max(-cap, Math.min(cap, off));
  }
  M.flow = {};                                                       // pressure consumed this tick
}

function tickMarket(){
  if(S.phase !== 'open') return;
  if(S.roundEndsAt && Date.now() > S.roundEndsAt){ S.phase='closed'; return; }
  const T = M.target || {};
  const pull = 0.045;                       // convergence speed toward target
  stepImpact();                             // fold team demand/supply into bounded, decaying target offsets

  EQUITIES.forEach(e=>{
    const m = M.equities[e.id];
    const base = T[e.id] != null ? T[e.id] : m.px;
    const tgt = base * (1 + (M.impact[e.id]||0));    // demand/supply nudges the target (0 when off)
    const drift = (tgt - m.px) * pull;
    const noise = m.px * gauss() * m.vol * 0.010;   // per-tick jitter
    m.px = Math.max(0.5, m.px + drift + noise);
  });
  const step = (cur, tgt, sd) =>
    tgt == null ? cur : cur + (tgt-cur)*pull + gauss()*sd;
  M.rate5y   = step(M.rate5y,   T.rate5y  !=null ? T.rate5y  +(M.impact.rate5y  ||0) : null, 0.004);
  M.rate2y   = step(M.rate2y,   T.rate2y  !=null ? T.rate2y  +(M.impact.rate2y  ||0) : null, 0.005);
  M.creditHY = Math.max(60, step(M.creditHY, T.creditHY!=null ? T.creditHY+(M.impact.creditHY||0) : null, 0.8));
  M.creditIG = Math.max(25, step(M.creditIG, T.creditIG!=null ? T.creditIG+(M.impact.creditIG||0) : null, 0.4));
  M.index    = computeIndex();

  // reprice the traded book off the new levels
  const held = S.book;
  S.book = buildBook(S.round);
  retainHeldOptions(S.book, S.round);
  if(held) for(const id of Object.keys(held)) if(!S.book[id] && held[id].legacy) S.book[id]=held[id];

  S.tickCount = (S.tickCount||0) + 1;
  recordCandles();
  S.priceVersion = (S.priceVersion||0) + 1;
}

/* Compact price map: the only thing that has to travel every poll. Scoped to
   what this seat can actually see, so an equity analyst is not paged 126 option
   prices they have no use for. */
function priceMap(visible){
  const p = {};
  const list = visible || Object.values(S.book);
  for(const i of list) p[i.id] = Math.round(i.px*100)/100;
  return p;
}

const CHAOS_LO = 0.45, CHAOS_HI = 2.2;   // per-round intensity band (geometric, ~centred on 1x)
const CHAOS_JITTER = 0.15;               // independent per-driver wobble, clamped so the sign never flips

function advanceRound(){
  if(S.round >= MAX_ROUNDS){ endGame(); return; }
  // snapshot prices before the move so momentum bots have something to read
  S.prevPx = snapshotCovers();      // equities AND rates, oil, credit, vols
  const pricesBefore = { ...S.prevPx };
  S.round++;
  if(S.round === 1) S.gameStartedAt = Date.now();
  const sc = scenarioFor(S.round);
  const d  = sc.d || {};

  /* News gaps, then drifts. About 45% of the move lands immediately, the way a
     market reprices on a headline. The rest is set as a target and the tick
     engine walks prices there across the round, so charts have something real
     to show and reacting quickly is worth something. */
  const GAP = 0.45;
  M.target = M.target || {};

  /* ---- chaotic-but-fair sizing --------------------------------------------
     DIRECTION always matches the scenario and its private hints; only the SIZE
     is random. One intensity multiplier is drawn for the whole round (so the
     scenario's intended lead mover stays the lead, and the hints stay honest),
     with a small independent per-driver wobble on top. Effects large enough to
     brief a desk are floored so a hinted call always clearly lands; everything
     is sign-locked and capped so a move can never flip or balloon absurdly. */
  const clo = S.chaosLo || CHAOS_LO, chi = S.chaosHi || CHAOS_HI;     // facilitator-adjustable band
  const chaos = clo * Math.pow(chi/clo, rnd());                       // geometric, ~centred on 1x
  const wob   = () => Math.max(0.5, Math.min(1.5, 1 + CHAOS_JITTER*gauss()));
  const sized = v => v ? Math.sign(v)*Math.abs(v)*chaos*wob() : 0;    // keeps sign, random size
  const ivAdj = x => Math.max(0.2, 1 + (x-1)*chaos*wob());            // vol stays on its side of 1

  EQUITIES.forEach(e=>{
    const m = M.equities[e.id];
    const raw = d[e.id]||0;
    let shock = sized(raw);
    if(Math.abs(raw) >= 0.05) shock = Math.sign(raw)*Math.max(Math.abs(shock), 0.03); // hinted move must land
    shock = Math.sign(shock)*Math.min(Math.abs(shock), 0.60);                          // sane cap
    const idio  = gauss()*m.vol*0.20*Math.sqrt(0.25);
    const full  = m.px * (1 + shock + idio);
    m.px = Math.max(0.5, m.px + (full - m.px)*GAP);
    M.target[e.id] = Math.max(0.5, full);
    m.iv = Math.min(1.5, Math.max(0.08, m.iv * ivAdj(sc.iv) * (1 + gauss()*0.05)));
  });
  M.indexVol = Math.min(1.2, Math.max(0.07, M.indexVol*ivAdj(sc.iv)*(1+gauss()*0.04)));

  // Rates and credit: same sign as the scenario, random size, hinted moves floored.
  let r5m = sized(sc.r5), r2m = sized(sc.r2), hym = sized(sc.hy), igm = sized(sc.ig);
  if(Math.abs(sc.r5) >= 0.20) r5m = Math.sign(sc.r5)*Math.max(Math.abs(r5m), 0.12);
  if(Math.abs(sc.r2) >= 0.25) r2m = Math.sign(sc.r2)*Math.max(Math.abs(r2m), 0.15);
  if(Math.abs(sc.hy) >= 35)   hym = Math.sign(sc.hy)*Math.max(Math.abs(hym), 20);
  if(Math.abs(sc.ig) >= 15)   igm = Math.sign(sc.ig)*Math.max(Math.abs(igm), 10);
  const r5t = M.rate5y + r5m + gauss()*0.06;
  const r2t = M.rate2y + r2m + gauss()*0.08;
  const hyt = Math.max(80, M.creditHY + hym + gauss()*8);
  const igt = Math.max(30, M.creditIG + igm + gauss()*4);
  M.rate5y += (r5t-M.rate5y)*GAP;  M.target.rate5y = r5t;
  M.rate2y += (r2t-M.rate2y)*GAP;  M.target.rate2y = r2t;
  M.creditHY += (hyt-M.creditHY)*GAP; M.target.creditHY = hyt;
  M.creditIG += (igt-M.creditIG)*GAP; M.target.creditIG = igt;
  M.index = computeIndex();
  setStrikes();          // ladder fixed for this round before the book is built
  openCandles();

  S.book = buildBook(S.round);
  retainHeldOptions(S.book, S.round);
  expireOptions();
  S.bookVersion = (S.bookVersion || 0) + 1;   // invalidates every client's cached book

  // record NAV + breaches
  for(const t of Object.values(S.teams)){
    const a = markToMarket(t);
    t.navHistory.push(a.nav);
    const b = checkLimits(t,a);
    if(b.length) t.breaches.push({ round:S.round, items:b });
  }

  scoreCalls(pricesBefore);        // last round's analyst calls now have an answer
  S.news.unshift({ round:S.round, headline:sc.h, body:sc.b, cat:sc.cat, t:Date.now() });
  S.phase = 'open';
  // Each round carries its own window unless the facilitator has overridden timing.
  if(!S.lengthOverride) S.roundLengthSec = (ROUND_MINS[S.round-1]||5)*60;
  S.roundEndsAt = Date.now() + S.roundLengthSec*1000;
  runBots();                     // demo funds react to the new tape
  save();
}

function endGame(){ S.phase='ended'; S.roundEndsAt=0; save(); }

/* ------------------------------------------------------------
   SCORING
   ------------------------------------------------------------ */
function sharpe(h){
  if(h.length<3) return 0;
  const r=[]; for(let i=1;i<h.length;i++) r.push(h[i]/h[i-1]-1);
  const mu = r.reduce((a,b)=>a+b,0)/r.length;
  const sd = Math.sqrt(r.reduce((a,b)=>a+(b-mu)**2,0)/r.length) || 1e-9;
  return (mu/sd)*Math.sqrt(4);   // annualised, 4 rounds = 1 year
}
function maxDD(h){
  let peak=h[0], dd=0;
  h.forEach(v=>{ peak=Math.max(peak,v); dd=Math.max(dd,(peak-v)/peak); });
  return dd;
}
function scoreTeam(t){
  const a = markToMarket(t);
  const ret = a.nav/START_CAP - 1;
  const sh  = sharpe(t.navHistory);
  const dd  = maxDD(t.navHistory);
  const breachCount = t.breaches.reduce((s,b)=>s+b.items.length,0);

  // A fund that never trades should not score for prudent risk management.
  const engaged = Math.min(1, t.trades.length/6);

  const sPnl    = Math.max(0, Math.min(40, 20 + ret*130));            // 40 pts, 0% ret = 20
  const sSharpe = Math.max(0, Math.min(25, 12.5 + sh*6)) * (t.trades.length?1:0);
  const sRisk   = Math.max(0, 20 - breachCount*2.5 - dd*25) * engaged;
  // the memo plus anything logged round by round, so a diligent scribe is credited
  const logChars = (t.roundLog||[]).reduce((a,l)=>a+(l.text||'').length, 0);
  const written  = ((t.memo||'').trim().length) + logChars;
  const sMemo    = written>200 ? 15 : written>50 ? 8 : 0;
  return { nav:a.nav, ret, sharpe:sh, maxDD:dd, breachCount, trades:t.trades.length,
           sPnl, sSharpe, sRisk, sMemo, total: sPnl+sSharpe+sRisk+sMemo };
}

/* ------------------------------------------------------------
   HTTP
   ------------------------------------------------------------ */
/* Sent with every response. The pages are never meant to be framed, so
   clickjacking is ruled out; referrers never leak a URL to third parties. */
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "frame-ancestors 'none'",
  'Cross-Origin-Opener-Policy': 'same-origin'
};
function send(res, code, body, type='application/json', extra){
  if(res.headersSent) return;
  res.writeHead(code, {'Content-Type':type, 'Cache-Control':'no-store', ...SECURITY_HEADERS, ...(extra||{})});
  res.end(type==='application/json' ? JSON.stringify(body) : body);
}
function tooMany(res, retryAfter, msg){
  send(res, 429, {ok:false, rateLimited:true, msg: msg || 'Too many requests. Slow down a moment.'},
       'application/json', {'Retry-After': String(retryAfter||1)});
}
function file(res, name, type){
  fs.readFile(path.join(__dirname,name),(e,d)=> e? send(res,404,'not found','text/plain')
    : send(res,200,d.toString(),type));
}

/* ------------------------------------------------------------
   RATE LIMITING + AUTH  (per-IP / per-seat, in-memory, single instance)
   Login-style checks (admin passcode, team passcode) throttle FAILED attempts
   with an exponential lockout, so a room full of students behind one shared IP
   is never locked out of normal play. A general per-IP ceiling and a per-seat
   ceiling stop floods. Limits can be tuned with env vars, see README.
   ------------------------------------------------------------ */
const envInt = (k, d) => { const n = parseInt(process.env[k], 10); return n > 0 ? n : d; };
const ipLimiter     = new RateLimiter({ limit: envInt('RATE_LIMIT_IP_PER_10S', 3000), windowMs: 10000 });
const seatLimiter   = new RateLimiter({ limit: envInt('RATE_LIMIT_SEAT_PER_10S', 60), windowMs: 10000 });
const verifyLimiter = new RateLimiter({ limit: 20, windowMs: 10000 });            // argon2 checks, all IPs together
const adminFails    = new FailTracker({ max: 10, windowMs: 60000, baseMs: 60000, maxMs: 15*60000 }); // per IP
const joinFails     = new FailTracker({ max: 30, windowMs: 60000, baseMs: 60000, maxMs: 10*60000 }); // per IP
const teamFails     = new FailTracker({ max: 60, windowMs: 60000, baseMs: 30000, maxMs: 5*60000 });  // per team code

/* Admin sessions: after one argon2id check the console gets a random session
   token (sent back in the X-Admin-Token header) so the passcode is not
   re-sent and re-hashed on every 2-second refresh. Only sha256(token) is kept. */
const ADMIN_SESSION_IDLE_MS = 12*60*60*1000;
const adminSessions = new Map();     // sha256(token) -> expiry
function newAdminSession(){
  const tok = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  for(const [k,exp] of adminSessions) if(exp < now) adminSessions.delete(k);
  while(adminSessions.size >= 50) adminSessions.delete(adminSessions.keys().next().value);
  adminSessions.set(sha256(tok), now + ADMIN_SESSION_IDLE_MS);
  return tok;
}
function adminSessionOk(tok, touch=true){
  if(typeof tok !== 'string' || !/^[0-9a-f]{64}$/.test(tok)) return false;
  const k = sha256(tok), exp = adminSessions.get(k);
  if(!exp || exp < Date.now()){ adminSessions.delete(k); return false; }
  if(touch) adminSessions.set(k, Date.now() + ADMIN_SESSION_IDLE_MS);
  return true;
}
async function adminAuth(q, ip){
  if(adminSessionOk(q.adminToken)) return {ok:true};
  const pass = typeof q.pass === 'string' ? q.pass : '';
  if(!pass) return {status:401, body:{ok:false, authRequired:true, msg:'Admin sign-in required.'}};
  const locked = adminFails.locked(ip);
  if(locked) return {status:429, retryAfter:locked,
                     body:{ok:false, rateLimited:true, msg:'Too many attempts. Wait a minute and try again.'}};
  const g = verifyLimiter.hit('all');
  if(!g.ok) return {status:429, retryAfter:g.retryAfter, body:{ok:false, rateLimited:true, msg:'Busy. Try again in a few seconds.'}};
  await ADMIN_READY;
  if(!(await SEC.verifyPassword(ADMIN_VERIFIER, pass))){
    const l = adminFails.fail(ip);
    return l ? {status:429, retryAfter:l, body:{ok:false, rateLimited:true, msg:'Too many attempts. Wait a minute and try again.'}}
             : {status:401, body:{ok:false, authRequired:true, msg:'Bad passcode'}};
  }
  adminFails.clear(ip);
  return {ok:true, token:newAdminSession()};
}
const ADMIN_ROUTES = new Set(['/api/admin','/api/backup','/api/restore','/api/export']);
const SEAT_ROUTES  = new Set(['/api/state','/api/seat','/api/trade','/api/idea','/api/idea-action','/api/memo','/api/task','/api/join']);

/* Request bodies are small JSON. A restore upload may be large, but only from
   a signed-in admin session (checked from the header before the body is read). */
const BODY_LIMIT = 128*1024;
const RESTORE_LIMIT_DEFAULT = 1e6, RESTORE_LIMIT_SESSION = 25*1024*1024;
const CRED_FIELDS = ['token','pass','secret','adminToken'];
function headerCreds(d, h){
  const pick = k => (typeof h[k] === 'string' && h[k]) ? h[k] : null;
  if(pick('x-seat-token'))  d.token = pick('x-seat-token');
  if(pick('x-admin-token')) d.adminToken = pick('x-admin-token');
  if(pick('x-admin-pass'))  d.pass = pick('x-admin-pass');
  return d;
}

const server = http.createServer((req,res)=>{
  req.on('error', ()=>{});
  let u; try{ u = new URL(req.url,'http://x'); }catch(e){ return send(res,400,{ok:false,msg:'Bad request'}); }
  const ip = SEC.clientIp(req);
  const lim = ipLimiter.hit(ip);
  if(!lim.ok) return tooMany(res, lim.retryAfter);

  // Credentials never ride in the URL (URLs end up in proxy and host logs).
  const q = Object.fromEntries(u.searchParams);
  for(const k of CRED_FIELDS) delete q[k];

  if(req.method==='POST'){
    const max = u.pathname==='/api/restore'
      ? (adminSessionOk(req.headers['x-admin-token'], false) ? RESTORE_LIMIT_SESSION : RESTORE_LIMIT_DEFAULT)
      : BODY_LIMIT;
    const chunks=[]; let size=0, aborted=false;
    req.on('data',c=>{
      if(aborted) return;
      size += c.length;
      if(size > max){
        aborted = true;
        res.on('finish', ()=>req.destroy());
        return send(res,413,{ok:false,msg:'Request too large.'},'application/json',{'Connection':'close'});
      }
      chunks.push(c);
    });
    req.on('end',()=>{
      if(aborted) return;
      let d={}; try{ d=JSON.parse(Buffer.concat(chunks).toString('utf8')||'{}'); }catch(e){}
      if(!d || typeof d!=='object' || Array.isArray(d)) d={};
      handle(u.pathname, headerCreds({...q,...d}, req.headers), res, ip);
    });
    return;
  }
  handle(u.pathname, headerCreds(q, req.headers), res, ip);
});

function handle(p, q, res, ip, admin){
  // auto-close round on timer
  if(S.phase==='open' && S.roundEndsAt && Date.now()>S.roundEndsAt) S.phase='closed';

  // Admin routes: the role is checked here, on the server, before any of them runs.
  if(ADMIN_ROUTES.has(p) && !admin){
    adminAuth(q, ip).then(a=>{
      if(!a.ok){
        const extra = a.retryAfter ? {'Retry-After':String(a.retryAfter)} : undefined;
        return p==='/api/export' ? send(res, a.status, a.body.msg, 'text/plain', extra)
                                 : send(res, a.status, a.body, 'application/json', extra);
      }
      handle(p, q, res, ip, {token:a.token});
    }).catch(()=>send(res,500,{ok:false,msg:'Server error'}));
    return;
  }
  // Per-seat ceiling, keyed on the seat token (well-formed tokens only).
  if(SEAT_ROUTES.has(p) && typeof q.token==='string' && /^[0-9a-f]{48}$/.test(q.token)){
    const s = seatLimiter.hit(q.token);
    if(!s.ok) return tooMany(res, s.retryAfter);
  }

  switch(p){
    case '/':          return file(res,'terminal.html','text/html');
    case '/admin':     return file(res,'admin.html','text/html');

    case '/healthz': return send(res,200,{ok:true, round:S.round, phase:S.phase});

    case '/api/state': {
      const {t, err, seat, cap} = auth(q);
      if(err) return send(res,200,{ok:false, msg:err, kick:true});
      const a = markToMarket(t);

      // Analysts only need their slice of the book; anyone holding a desk-wide
      // seat, or acting as PM, gets everything.
      let book = Object.values(S.book);
      if(S.beginner){
        // A real beginner market: 6 shares, 2 futures, and one simple call and
        // put per company at the nearest expiry. Dropping swaps and CDS alone
        // still left 126 option lines, which is not simpler in any useful sense.
        const nextExp = Math.min(...OPT_EXPIRIES.filter(e=>e>S.round), 99);
        book = book.filter(i=>{
          if(i.kind==='SWAP' || i.kind==='CDS') return false;
          if(i.kind!=='OPTION') return true;
          if(i.under==='GBX') return false;                    // index options too abstract
          if(i.expiryRound !== nextExp) return false;          // nearest expiry only
          const spot = M.equities[i.under] ? M.equities[i.under].px : i.strike;
          return Math.abs(i.strike/spot - 1) < 0.08;           // at-the-money only
        });
      }
      if(cap.kinds) book = book.filter(i=>cap.kinds.includes(i.kind));

      const myTask  = taskFor(t, seat, cap);
      const myIntel = seatRoles(seat).map(k=>intelFor(k, seat.slot||0, S.round, t.code))
                                     .filter(Boolean)
                                     .concat(t.pushed||[]);
      const lastCall = (seat.calls||{})[S.round-1];

      // Prices only move when a round advances, so the book is static within a
      // round. Clients cache it and send back the version they hold; if it still
      // matches we omit the book entirely. With 238 seats polling this is the
      // difference between ~2 MB/s and ~200 KB/s.
      const bookVersion = S.bookVersion || 0;
      const cached = Number(q.bv) === bookVersion;
      const visible = book;                    // keep the scoped list for pricing
      if(cached) book = null;

      // candle deltas: client tells us how many bars it holds, we send the rest
      const have = Number(q.cs)||0;
      const cand = {};
      let total = 0;
      for(const id of SERIES){
        const arr = (S.candles&&S.candles[id]) || [];
        total = arr.length;
        cand[id] = have && have<=arr.length ? arr.slice(Math.max(0,have-1)) : arr.slice(-120);
      }

      return send(res,200,{
        bookVersion, bookCached: cached,
        px: priceMap(visible), priceVersion:S.priceVersion||0,
        candles: cand, candleCount: total, live: !S.paused && S.phase==='open',
        ok:true, gameId:S.gameId, phase:S.phase, round:S.round, maxRounds:MAX_ROUNDS,
        secsLeft: S.phase==='open' ? Math.max(0,Math.round((S.roundEndsAt-Date.now())/1000)) : 0,
        news:S.news.slice(0,6), limits:LIMITS,
        me:{ person:seat.person, roles:cap.roles, roleLabel:cap.labels.join(' + '),
             exec:cap.exec, canHold:cap.canHold, canPromote:cap.canPromote,
             acting:cap.acting, poll:cap.poll, threshold:APPROVAL_THRESHOLD,
             task:myTask, intel:myIntel, lastCall,
             score:seat.score||{}, points:personalPoints(seat) },
        beginner: !!S.beginner,
        deskScores: Object.values(t.seats).map(s=>({
             person:s.person, points:personalPoints(s),
             right:(s.score||{}).right||0, wrong:(s.score||{}).wrong||0,
             done: !!(s.tasks||{})[S.round] }))
             .sort((a,b)=>b.points-a.points),
        openSeats: Object.entries(ROLES).map(([k,r])=>({
                key:k, label:r.label, free:r.cap-(seatCounts(t)[k]||0) }))
                .filter(x=>x.free>0),
        desk: Object.values(t.seats)
                .sort((x,y)=>rank(x)-rank(y))
                .map(s=>({ person:s.person, roles:seatRoles(s),
                  roleLabel: seatRoles(s).map(k=>ROLES[k].label).join(' + '),
                  online: Date.now()-s.lastSeen < 20000 })),
        ideas: ideaView(t),
        market:{ index:M.index, rate5y:M.rate5y, rate2y:M.rate2y, hy:M.creditHY, ig:M.creditIG, indexVol:M.indexVol },
        book,
        team:{ code:t.code, name:t.name, cash:t.cash, realized:t.realized,
               memo:t.memo, roundLog:(t.roundLog||[]).slice(-30), navHistory:t.navHistory,
               trades:t.trades.slice(-40).reverse() },
        analytics:{ nav:a.nav, gross:a.gross, net:a.net, vega:a.vega, gamma:a.gamma,
                    theta:a.theta, marginUsed:a.marginUsed, rows:a.rows, byUnder:a.byUnder },
        breaches: checkLimits(t,a),
        leaderboard: leaderboard()
      });
    }

    /* Seat availability, so the login screen can grey out full roles */
    case '/api/roles': {
      const t = own(S.teams, String(q.code||'').toUpperCase());
      const taken = t ? seatCounts(t) : {};
      return send(res,200,{ ok:!!t, teamName: t?t.name:'', seatsPerTeam:SEATS_PER_TEAM,
        threshold: APPROVAL_THRESHOLD,
        roles: Object.entries(ROLES).map(([k,r])=>({
          key:k, label:r.label, desc:r.desc, cap:r.cap,
          taken: taken[k]||0, free: r.cap-(taken[k]||0), exec:r.exec }))});
    }

    case '/api/join': {
      const lockedIp = joinFails.locked(ip);
      if(lockedIp) return tooMany(res, lockedIp, 'Too many failed attempts from here. Wait a minute.');
      const t = own(S.teams, String(q.code||'').toUpperCase());
      if(!t){ joinFails.fail(ip); return send(res,200,{ok:false,msg:'Invalid team code'}); }
      if(t.bot) return send(res,200,{ok:false,msg:'That code is running as a demo fund.'});

      // Resume an existing seat after a refresh or a sign-out: no passcode needed,
      // you keep your seat and your book. But once the facilitator has ENDED the
      // game, the old seat is not resumed and the next login starts fresh.
      const resumeSeat = typeof q.token==='string' ? own(t.seats, q.token) : undefined;
      if(resumeSeat){
        if(S.phase === 'ended')
          return send(res,200,{ok:false, msg:'The game has ended. Log in to join the new game.', ended:true});
        const s = resumeSeat;
        if(q.person) s.person = String(q.person).slice(0,32);
        s.lastSeen = Date.now();
        const c = capabilities(t, s);
        save();
        return send(res,200,{ok:true, token:q.token, roles:seatRoles(s),
          roleLabel:c.labels.join(' + '), name:t.name, poll:c.poll, gameId:S.gameId});
      }

      // A brand-new seat needs the team passcode (unless open-join is enabled).
      if(!ALLOW_OPEN_JOIN){
        // Team passcodes are short by design (read out by the facilitator), so
        // guessing is throttled per IP and per team, and compared in constant time.
        const lockedTeam = teamFails.locked(t.code);
        if(lockedTeam) return tooMany(res, lockedTeam,
          `Too many wrong passcodes for ${t.code}. Wait a moment, then try again.`);
        const sec = String(q.secret||'').trim().toUpperCase().slice(0,64);
        if(!safeEqual(sec, String(t.teamSecret||'').toUpperCase())){
          joinFails.fail(ip); teamFails.fail(t.code);
          return send(res,200,{ok:false, msg:'Wrong team passcode. Ask your facilitator for the team passcode.'});
        }
      }

      // one person may hold several seats
      let want = q.roles || (q.role ? [q.role] : []);
      if(!Array.isArray(want)) want = [want];
      want = want.slice(0, 32);
      want = [...new Set(want.map(r=>String(r).toUpperCase()).filter(r=>ROLES[r]))];
      if(!want.length) return send(res,200,{ok:false,msg:'Pick at least one desk role.'});

      const person = String(q.person||'').trim().slice(0,32);
      if(!person) return send(res,200,{ok:false,msg:'Enter your name.'});

      const counts = seatCounts(t);
      for(const r of want)
        if(counts[r] >= ROLES[r].cap)
          return send(res,200,{ok:false,
            msg:`All ${ROLES[r].cap} ${ROLES[r].label} seat(s) on ${t.code} are taken.`});

      const curSlots = Object.values(t.seats).reduce((n,s)=>n+seatRoles(s).length,0);
      if(curSlots + want.length > SEATS_PER_TEAM)
        return send(res,200,{ok:false,
          msg:`${t.code} is full (${SEATS_PER_TEAM} seats). Try another team or a different role.`});

      if(q.name && !t.name) t.name = String(q.name).slice(0,40);
      t.joined = true;
      const tok = newToken();
      /* Slot decides which company an analyst covers and therefore which private
         note they get. It must count within the ROLE, not within the team, or
         the second equity analyst on one desk would be compared against the
         first on another and "same research per role" would not hold. */
      const primary = want.find(r=>COVERS[r]) || want[0];
      const taken = new Set(Object.values(t.seats)
        .filter(s=>seatRoles(s).includes(primary))
        .map(s=>s.slot).filter(x=>x!=null));
      let slot = 0; while(taken.has(slot)) slot++;
      t.seats[tok] = { roles:want, person, slot, tasks:{}, calls:{},
                       score:{right:0,wrong:0,filled:0,holds:0},
                       lastSeen:Date.now(), joinedAt:Date.now() };
      const c = capabilities(t, t.seats[tok]);
      save();
      return send(res,200,{ok:true, token:tok, roles:want,
        roleLabel:c.labels.join(' + '), name:t.name, poll:c.poll, gameId:S.gameId});
    }

    /* Pick up or drop a spare seat mid-game, for a short-handed desk */
    case '/api/seat': {
      const {t, err, seat} = auth(q);
      if(err) return send(res,200,{ok:false, msg:err, kick:true});
      const r = String(q.role||'').toUpperCase();
      if(!ROLES[r]) return send(res,200,{ok:false,msg:'Unknown role.'});
      const have = seatRoles(seat);

      if(q.drop){
        if(have.length<2) return send(res,200,{ok:false,msg:'You must keep at least one seat.'});
        seat.roles = have.filter(x=>x!==r);
      } else {
        if(have.includes(r)) return send(res,200,{ok:false,msg:'You already hold that seat.'});
        if(seatCounts(t)[r] >= ROLES[r].cap)
          return send(res,200,{ok:false,msg:`The ${ROLES[r].label} seat is taken.`});
        const curSlots = Object.values(t.seats).reduce((n,s)=>n+seatRoles(s).length,0);
        if(curSlots + 1 > SEATS_PER_TEAM)
          return send(res,200,{ok:false,msg:`${t.code} is full (${SEATS_PER_TEAM} seats).`});
        seat.roles = [...have, r];
      }
      const c = capabilities(t, seat);
      save();
      return send(res,200,{ok:true, roles:seat.roles, roleLabel:c.labels.join(' + '),
        msg: q.drop ? `Dropped ${ROLES[r].label}.` : `You are now also ${ROLES[r].label}.`});
    }

    case '/api/trade': {
      const {t, err, seat, cap} = auth(q);
      if(err) return send(res,200,{ok:false, msg:err, kick:true});
      if(cap.exec === 'none')
        return send(res,200,{ok:false,
          msg:`Your seat submits ideas rather than trading. Use SUBMIT IDEA.`});
      if(cap.exec === 'limited' && isLarge(t, String(q.inst), Math.round(Number(q.qty)||0)))
        return send(res,200,{ok:false,
          msg:`That is above ${APPROVAL_THRESHOLD*100}% of NAV. Submit it as a ticket for the PM.`});
      const r = executeTrade(t, String(q.inst), q.qty);
      if(r.ok) S.log[0].msg = `[${seat.person}] ` + S.log[0].msg;
      save();
      return send(res,200,r);
    }

    case '/api/idea': {
      const {t, err, seat, cap} = auth(q);
      if(err) return send(res,200,{ok:false, msg:err, kick:true});
      const r = submitIdea(t, seat, cap, String(q.inst), q.qty, q.thesis);
      save();
      return send(res,200,r);
    }

    case '/api/idea-action': {
      const {t, err, seat, cap} = auth(q);
      if(err) return send(res,200,{ok:false, msg:err, kick:true});
      const r = actOnIdea(t, seat, cap, q.id, String(q.act), q.note);
      save();
      return send(res,200,r);
    }

    case '/api/memo': {
      const {t, err} = auth(q);
      if(err) return send(res,200,{ok:false, msg:err, kick:true});
      t.memo = String(q.memo||'').slice(0,8000); save();
      return send(res,200,{ok:true});
    }

    /* Completing this round's obligation */
    case '/api/task': {
      const {t, err, seat, cap} = auth(q);
      if(err) return send(res,200,{ok:false, msg:err, kick:true});
      const task = taskFor(t, seat, cap);
      if(!task) return send(res,200,{ok:false,msg:'You have no set task this round.'});
      if(!S.round) return send(res,200,{ok:false,msg:'The game has not started.'});

      if(task.kind==='call'){
        const dir = String(q.dir||'').toUpperCase();
        if(!['UP','DOWN','FLAT'].includes(dir))
          return send(res,200,{ok:false,msg:'Choose up, down or flat.'});
        seat.calls = seat.calls || {};
        seat.calls[S.round] = { cover:task.cover, dir, note:String(q.note||'').slice(0,160) };
        markTask(seat); save();
        return send(res,200,{ok:true,msg:`Call logged: ${task.cover} ${dir}. Scored when the round turns.`});
      }
      if(task.kind==='riskcheck'){
        const a = markToMarket(t);
        const b = checkLimits(t,a);
        seat.riskChecks = seat.riskChecks || {};
        seat.riskChecks[S.round] = { note:String(q.note||'').slice(0,200), breaches:b.length };
        markTask(seat); save();
        return send(res,200,{ok:true,
          msg: b.length ? `Risk check filed with ${b.length} live breach(es).` : 'Risk check filed: all clear.'});
      }
      if(task.kind==='log'){
        const line = String(q.note||'').trim().slice(0,240);
        if(line.length<10) return send(res,200,{ok:false,msg:'Write at least a short line.'});
        /* Kept separate from t.memo on purpose. These used to append into the
           same field the memo textarea overwrites, so every logged line was
           silently destroyed the next time the memo autosaved. */
        t.roundLog = t.roundLog || [];
        t.roundLog.push({ round:S.round, text:line, by:seat.person, t:Date.now() });
        markTask(seat); save();
        return send(res,200,{ok:true,msg:`Round ${S.round} decision logged.`});
      }
      markTask(seat); save();
      return send(res,200,{ok:true,msg:'Done.'});
    }

    /* ---- admin ---- */
    case '/api/admin': {
      const act = q.action;
      if(act==='next')      advanceRound();
      if(act==='open')    { S.phase='open';   S.roundEndsAt = Date.now()+S.roundLengthSec*1000; }
      if(act==='close')   { S.phase='closed'; S.roundEndsAt=0; }
      if(act==='extend')  { S.roundEndsAt += 60000; }
      if(act==='length')  { S.roundLengthSec = Math.max(60, Number(q.secs)||300); S.lengthOverride = true; }
      if(act==='autolen') { S.lengthOverride = false; }
      if(act==='end')       endGame();
      if(act==='reset')   { S = freshState(); }
      // clears every seat on a team; the book is kept, people log back in
      if(act==='release') { const rt=own(S.teams, String(q.team||'').toUpperCase());
                            if(rt){ rt.seats={}; } }
      // frees one named seat, e.g. someone left with the tab open
      if(act==='releaseseat'){ const rt=own(S.teams, String(q.team||'').toUpperCase());
                            if(rt) for(const [tok,s] of Object.entries(rt.seats||{}))
                              if(s.person===q.person) delete rt.seats[tok]; }
      if(act==='beginner')  S.beginner = !S.beginner;
      if(act==='pause')     S.paused   = !S.paused;
      if(act==='newsmode')  S.newsMode = ['same','role','full'].includes(q.mode)?q.mode:'role';
      if(act==='chaos'){
        let lo=Number(q.lo), hi=Number(q.hi);
        if(isFinite(lo)&&isFinite(hi)){
          lo=Math.min(Math.max(lo,0.1),1); hi=Math.min(Math.max(hi,1),4);
          if(lo<hi){ S.chaosLo=lo; S.chaosHi=hi; }
        }
      }
      if(act==='impact'){
        if(q.on!=null) S.impactOn = !!q.on;
        if(q.k!=null){ const k=Number(q.k); if(isFinite(k)) S.impactK = Math.max(0.1, Math.min(3, k)); }
      }
      if(act==='campaign'){ S.campaignId = String(q.campaign||'CLASSIC');
                            S.mode='campaign';
                            if(!S.round) S.rounds = buildRounds('campaign', S.campaignId); }
      if(act==='randomise'){ S.mode='random'; S.campaignId=null;
                            if(!S.round) S.rounds = buildRounds('random'); }
      if(act==='setround'){ // facilitator hand-picks the next event
                            const idx = Math.max(0, Math.min(MAX_ROUNDS-1, Number(q.idx)||S.round));
                            if(own(SCEN, q.scenario)){ S.rounds = (S.rounds||[]).slice();
                                                  S.rounds[idx] = q.scenario; S.mode='manual'; } }
      // write a headline yourself and choose exactly who receives it
      if(act==='push'){
        const text = String(q.text||'').slice(0,400);
        const to   = String(q.to||'ALL').toUpperCase();
        const roleFilter = String(q.role||'').toUpperCase();
        if(text) for(const t of Object.values(S.teams)){
          if(t.bot) continue;
          if(to!=='ALL' && to!==t.code) continue;
          t.pushed = (t.pushed||[]);
          t.pushed.unshift({ round:S.round, cover: roleFilter||'DESK', text,
                             live:true, pushed:true, forRole:roleFilter||null });
          t.pushed = t.pushed.slice(0,4);
        }
      }
      if(act==='clearpush') for(const t of Object.values(S.teams)) t.pushed = [];
      let demoFilled = 0;
      if(act==='demo')      demoFilled = fillDemoTeams();
      if(act==='cleardemo'){ for(const c of Object.keys(S.teams)) if(S.teams[c].bot)
                               S.teams[c] = freshTeam(c); }
      save();
      return send(res,200,{
        ok:true, adminToken: admin.token || undefined,
        gameId:S.gameId, phase:S.phase, round:S.round, maxRounds:MAX_ROUNDS,
        demoFilled, demoActive: Object.values(S.teams).some(t=>t.bot),
        beginner: !!S.beginner,
        people: Object.values(S.teams).filter(t=>!t.bot).flatMap(t=>
                  Object.values(t.seats||{}).map(s=>({
                    team:t.code, fund:t.name, person:s.person,
                    roles:seatRoles(s).map(k=>ROLES[k].label).join(' + '),
                    right:(s.score||{}).right||0, wrong:(s.score||{}).wrong||0,
                    filled:(s.score||{}).filled||0, holds:(s.score||{}).holds||0,
                    points:personalPoints(s),
                    doneThisRound: !!(s.tasks||{})[S.round] })))
                  .sort((a,b)=>b.points-a.points),
        roundLengthSec:S.roundLengthSec, lengthOverride:!!S.lengthOverride,
        nextMins: S.round<MAX_ROUNDS ? (ROUND_MINS[S.round]||5) : 0,
        totalMins: ROUND_MINS.reduce((a,b)=>a+b,0),
        paused: !!S.paused, openJoin: ALLOW_OPEN_JOIN, newsMode: S.newsMode||'role',
        chaosLo: S.chaosLo!=null?S.chaosLo:0.45, chaosHi: S.chaosHi!=null?S.chaosHi:2.2,
        impactOn: !!S.impactOn, impactK: S.impactK!=null?S.impactK:1,
        mode: S.mode||'campaign', campaignId: S.campaignId||'CLASSIC',
        campaigns: CAMPAIGNS.map(c=>({id:c.id,name:c.name,desc:c.desc})),
        rounds: (S.rounds||[]).map((id,i)=>({ idx:i, id,
                  name:(SCEN[id]||{}).h||id, cat:(SCEN[id]||{}).cat })),
        library: SCENARIOS.map(s=>({id:s.id,cat:s.cat,h:s.h})),
        tickMs: TICK_MS,
        elapsedMins: S.gameStartedAt ? Math.round((Date.now()-S.gameStartedAt)/60000) : null,
        secsLeft: S.phase==='open'?Math.max(0,Math.round((S.roundEndsAt-Date.now())/1000)):0,
        news:S.news.slice(0,4), log:S.log.slice(0,60),
        market:{ index:M.index, rate5y:M.rate5y, rate2y:M.rate2y, hy:M.creditHY, ig:M.creditIG },
        nextHeadline: S.round<MAX_ROUNDS ? (scenarioFor(S.round+1).h||'') : 'end of game',
        teams: Object.values(S.teams).map(t=>{
          const a = markToMarket(t);
          return { code:t.code, name:t.name, secret:t.teamSecret, joined:t.joined, nav:a.nav,
                   ret:a.nav/START_CAP-1, gross:a.gross/Math.max(a.nav,1),
                   net:a.net/Math.max(a.nav,1), vega:a.vega,
                   breaches:checkLimits(t,a).length, trades:t.trades.length,
                   memo:!!(t.memo&&t.memo.length>50),
                   bot:!!t.bot, strategy:t.strategy,
                   seated: Object.keys(t.seats||{}).length,
                   seatsMax: SEATS_PER_TEAM,
                   rolesHeld: Object.values(t.seats||{}).reduce((n,s)=>n+seatRoles(s).length,0),
                   noPM: !t.bot && Object.keys(t.seats||{}).length>0 &&
                         !Object.values(t.seats).some(s=>seatRoles(s).includes('PM')),
                   pending: (t.ideas||[]).filter(i=>i.status==='pending'||i.status==='promoted').length,
                   claimed: Object.keys(t.seats||{}).length>0,
                   online: t.bot || Date.now()-t.lastSeen < 20000 };
        }),
        scores: Object.values(S.teams).filter(t=>t.joined)
                  .map(t=>({ code:t.code, name:t.name, ...scoreTeam(t) }))
                  .sort((a,b)=>b.total-a.total)
      });
    }

    /* Full session snapshot. Free hosts recycle containers without warning, so
       this is the recovery path: download before you start, upload to rebuild. */
    case '/api/backup': {
      return send(res,200,{ok:true, savedAt:Date.now(), state:S, market:M, seed});
    }

    case '/api/restore': {
      try{
        const d = typeof q.data==='string' ? JSON.parse(q.data) : q.data;
        if(!d || !d.state || !d.state.teams) throw new Error('bad payload');
        S = migrate(d.state); M = d.market; seed = d.seed || seed;
        if(!S.gameId) S.gameId = genId();
        S.book = buildBook(S.round);
        retainHeldOptions(S.book, S.round);
        S.phase = 'closed'; S.roundEndsAt = 0;   // never resume mid-round unattended
        save();
        return send(res,200,{ok:true, round:S.round,
          msg:`Restored at round ${S.round}. Market left closed, press OPEN when ready.`});
      }catch(e){ return send(res,200,{ok:false,msg:'Could not read that backup file.'}); }
    }

    case '/api/export': {
      const rows = [['Rank','Code','Team','Final NAV','Return %','Sharpe','Max DD %','Breaches','Trades',
                     'P&L (40)','Sharpe (25)','Risk (20)','Memo (15)','TOTAL (100)']];
      Object.values(S.teams).filter(t=>t.joined).map(t=>({code:t.code,name:t.name,...scoreTeam(t)}))
        .sort((a,b)=>b.total-a.total)
        .forEach((s,i)=>rows.push([i+1,s.code,s.name,Math.round(s.nav),(s.ret*100).toFixed(2),
          s.sharpe.toFixed(2),(s.maxDD*100).toFixed(2),s.breachCount,s.trades,
          s.sPnl.toFixed(1),s.sSharpe.toFixed(1),s.sRisk.toFixed(1),s.sMemo.toFixed(1),s.total.toFixed(1)]));
      // Team names are typed by players: every cell is quoted and formula-neutralised.
      return send(res,200,rows.map(SEC.csvRow).join('\n'),'text/csv; charset=utf-8');
    }
  }
  send(res,404,{ok:false,msg:'not found'});
}

function leaderboard(){
  return Object.values(S.teams).filter(t=>t.joined).map(t=>{
    const a = markToMarket(t);
    return { code:t.code, name:t.name, nav:a.nav, ret:a.nav/START_CAP-1 };
  }).sort((a,b)=>b.nav-a.nav);
}

/* ------------------------------------------------------------
   BOOT
   ------------------------------------------------------------ */
if(!load()) S = freshState();

// Periodic flush fallback, plus a synchronous flush on shutdown so a redeploy or
// restart never loses the live session.
setInterval(save, 10000);
for(const sig of ['SIGTERM','SIGINT']) process.on(sig, ()=>{ saveSync(); process.exit(0); });

// the market breathes
setInterval(()=>{ try{ if(!S.paused) tickMarket(); }catch(e){} }, TICK_MS);

// Free hosts idle out after ~15 minutes. During a live session the teams' own
// polling keeps it warm; this covers the quiet stretch between setup and kickoff.
if(process.env.KEEPALIVE_URL){
  setInterval(()=>{ fetch(process.env.KEEPALIVE_URL+'/healthz').catch(()=>{}); }, 10*60*1000);
}

server.listen(PORT, '0.0.0.0', ()=>{
  // On a hosted platform the container's own IP is useless to participants, so
  // prefer the public URL the platform advertises.
  const hosted = process.env.RENDER_EXTERNAL_URL || process.env.PUBLIC_URL ||
                 (process.env.RAILWAY_PUBLIC_DOMAIN && 'https://'+process.env.RAILWAY_PUBLIC_DOMAIN) ||
                 (process.env.FLY_APP_NAME && 'https://'+process.env.FLY_APP_NAME+'.fly.dev');

  let base = hosted;
  if(!base){
    const nets = os.networkInterfaces(); let ip='localhost';
    for(const k of Object.keys(nets)) for(const n of nets[k])
      if(n.family==='IPv4' && !n.internal) ip=n.address;
    base = `http://${ip}:${PORT}`;
  }

  console.log('\n  ╔══════════════════════════════════════════════════════╗');
  console.log('  ║      FINANCIAL TRADING SYSTEM SIMULATOR · running    ║');
  console.log('  ╚══════════════════════════════════════════════════════╝');
  console.log('  \u00A9 %s %s. All rights reserved.\n', '2026', 'Tarush Bhusri');
  console.log(`  Team terminals :  ${base}/`);
  console.log(`  Admin console  :  ${base}/admin`);
  ADMIN_READY.then(()=>{
    if(ADMIN_PASS_GENERATED){
      console.log(`  Admin passcode :  ${ADMIN_PASS_GENERATED}   <-- GENERATED. Set ADMIN_PASS_HASH (or ADMIN_PASS) to choose your own.\n`);
      ADMIN_PASS_GENERATED = '';
    } else {
      console.log(`  Admin passcode :  (from ${ADMIN_SOURCE})\n`);
    }
  });
  if(ALLOW_OPEN_JOIN)
    console.log('  WARNING: ALLOW_OPEN_JOIN=1 — anyone can join any team with no passcode.');
  console.log('  Team codes     :  TEAM01 … TEAM17  (each team has its own passcode; see the admin console)');
  console.log(hosted
    ? '  Hosted. Share the URL above with anyone, anywhere.\n'
    : '  Local. Teams must be on the same Wi-Fi as this machine.\n');
  if(!hosted && process.env.PORT)
    console.log('  Note: if this is a cloud host, set PUBLIC_URL to your public address.\n');
});
