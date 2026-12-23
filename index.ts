// Two paper strategies, posted to Discord:
//   pump: short coins that doubled within a week and then broke down
//   news: a J7 post or new AI-lab repo names a coin and price jumps, so go the way price is going
// Reads public prices only. It has no keys and cannot place an order.
import { io } from "socket.io-client";
import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from "node:fs";

const env = process.env;
export const cfg = {
  gh: "https://api.github.com", j7: "https://nyc.j7tracker.io", j7auth: "https://core.j7tracker.io/api/auth/refresh", ghToken: env.GITHUB_TOKEN ?? "", j7token: env.J7_REFRESH_TOKEN ?? "",
  orgs: (env.GITHUB_ORGS ?? "anthropics,openai,google-deepmind,deepseek-ai,xai-org,QwenLM").split(","),
  hl: "https://api.hyperliquid.xyz/info", hook: env.DISCORD_WEBHOOK_URL ?? "", dir: env.RAILWAY_VOLUME_MOUNT_PATH ?? env.DATA_DIR ?? "./data", gap: 10_000, scanGap: 2500,
};
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const log = (...a: any[]) => console.log(...a);
const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);

export type Bar = { t: number; T: number; o: number; h: number; l: number; c: number; v: number };
export type Sig = { price: number; high: number; low: number; stop: number; tp: number; at: number };

// ---- pump rule. Fixed before seeing any results. ----
const WEEK = 168, RECENT = 72, PUMP = 2, BREAK = 0.75, HOLD = 7 * DAY, REST = 7 * DAY, LIVE = 2 * HOUR, MINVOL = 1e6;

export function pump(bars: Bar[], i: number) {
  if (i < 48) return null;
  let hi = i;
  for (let j = Math.max(0, i - RECENT); j <= i; j++) if (bars[j].h >= bars[hi].h) hi = j;
  let low = Infinity;
  for (let j = Math.max(0, hi - WEEK); j <= hi; j++) low = Math.min(low, bars[j].l);
  const high = bars[hi].h, vol = sum(bars.slice(Math.max(0, i - 23), i + 1).map(b => b.v * b.c));
  return low > 0 && high / low >= PUMP && vol >= MINVOL ? { hi, high, low } : null;
}
export function detect(bars: Bar[], i: number): Sig | null {
  const p = pump(bars, i), c = bars[i].c;
  if (!p || p.hi === i || c > p.high * BREAK) return null;
  for (let j = p.hi + 1; j < i; j++) if (bars[j].c <= p.high * BREAK) return null;       // only the first close below
  const stop = Math.max(...bars.slice(Math.max(0, i - 11), i + 1).map(b => b.h)) * 1.02, tp = p.low + 0.1 * (p.high - p.low);
  const risk = stop / c - 1;
  if (risk < 0.05 || risk > 0.6 || (c - tp) / (stop - c) < 0.7) return null;               // too tight, too wide, or already dumped
  return { price: c, high: p.high, low: p.low, stop, tp, at: bars[i].T };
}

// ---- paper engine: unclear cases go against the trade ----
const TAKER = 0.00045, SLIP = 0.003, NEWS_SLIP = 0.001;       // thin coins fill badly
export function trade(side: number, s: { stop: number; tp: number }, bars: Bar[], i: number, fund: number[][], hold = HOLD, slip = SLIP) {
  const raw = bars[i].o, entry = raw * (1 + side * slip), risk = Math.abs(raw - s.stop);
  let ex = 0, why = "", when = 0;
  for (let j = i; j < bars.length && !why; j++) {
    const b = bars[j], [worst, best] = side === 1 ? [b.l, b.h] : [b.h, b.l];
    if (side * (worst - s.stop) <= 0) [ex, why, when] = [side * (b.o - s.stop) <= 0 ? b.o : s.stop, "stop", b.T];
    else if (side * (best - s.tp) > 0) [ex, why, when] = [s.tp, "target", b.T];
    else if (b.T >= bars[i].t + hold) [ex, why, when] = [b.c, "time", b.T];
  }
  if (!why) return null;
  ex *= 1 - side * slip;
  const paid = sum(fund.filter(([t]) => t > bars[i].t && t <= when).map(([, r]) => side * r * entry));
  const net = side * (ex - entry) - (entry + ex) * TAKER - paid;
  return { why, opened: bars[i].t, closed: when, entry, r: net / risk, pct: net / entry };
}
// Enters at the first bar after the signal, unless price has already passed the stop or target. m is the same trade
// in the opposite direction; averaging the two gives what a coin flip would make.
export function settleSig(s: { stop: number; tp: number }, start: number, bars: Bar[], fund: number[][], side = -1, hold = HOLD, slip = SLIP) {
  const i = bars.findIndex(b => b.t >= start);
  if (i < 0) return null;
  const o = bars[i].o;
  if (side * (o - s.stop) <= 0 || side * (s.tp - o) <= 0 || bars[i].t > start + LIVE) return { status: "missed" as const };
  const a = trade(side, s, bars, i, fund, hold, slip), m = trade(-side, { stop: 2 * o - s.stop, tp: 2 * o - s.tp }, bars, i, fund, hold, slip);
  return a ? { status: "closed" as const, ...a, m: m ? m.r : null } : null;
}
// Whole account in one short, no stop: out at the target, after 7 days, or liquidated.
export function fullport(lev: number, maxLev: number, tp: number, bars: Bar[], i: number, fund: number[][]) {
  lev = Math.min(lev, maxLev);
  const mm = 1 / (2 * maxLev), entry = bars[i].o * (1 - SLIP);
  let paid = 0, f = fund.findIndex(([t]) => t > bars[i].t);
  for (let j = i; j < bars.length; j++) {
    const b = bars[j];
    while (f >= 0 && f < fund.length && fund[f][0] <= b.T) paid += -fund[f++][1];
    const left = 1 - lev * (TAKER + paid);
    if (left - lev * (b.h / entry - 1) <= mm * lev * (b.h / entry)) return { mult: 0, closed: b.T, why: "liquidated" };
    const hit = b.l < tp, out = hit ? tp : b.c;
    if (hit || b.T >= bars[i].t + HOLD) return { mult: Math.max(0, left + lev * (1 - out * (1 + SLIP) / entry - TAKER)), closed: b.T, why: hit ? "target" : "time" };
  }
  return null;
}

export function range95(pairs: number[][]) {       // resamples whole weeks, because pumps cluster
  const g = [...pairs.reduce((m, [d, v]) => m.set(d, [...(m.get(d) ?? []), v]), new Map<number, number[]>()).values()].map(v => [sum(v), v.length]);
  if (g.length < 5) return null;
  let s = 7;
  const rnd = () => ((s = (s * 48271) % 2147483647) / 2147483647);
  const m = Array.from({ length: 2000 }, () => { let a = 0, n = 0; for (let i = 0; i < g.length; i++) { const x = g[Math.floor(rnd() * g.length)]; a += x[0]; n += x[1]; } return a / n; }).sort((a, b) => a - b);
  return [m[50], m[1949]];
}
export function score(x: { at: number; r: number; m: number | null }[]) {
  const n = x.length, two = x.filter(c => c.m !== null);
  return n ? { n, win: x.filter(c => c.r > 0).length / n, avg: sum(x.map(c => c.r)) / n, flip: sum(two.map(c => (c.r + c.m!) / 2)) / (two.length || 1), ci: range95(x.map(c => [Math.floor(c.at / WEEK / HOUR), c.r])) } : null;
}
const R = (x: number) => (x >= 0 ? "+" : "−") + Math.abs(x).toFixed(2) + "R";
export function line(s: ReturnType<typeof score>) {
  if (!s) return "No finished trades yet.";
  const v = s.n < 100 || !s.ci ? `Too early to trust (${s.n} of 100 trades).` : s.ci[0] > 0 ? "Profitable in this window: a good sign, not proof." : s.ci[1] < 0 ? "Losing money." : "No clear edge.";
  return `${s.n} trades, ${Math.round(s.win * 100)}% won, ${R(s.avg)} each (coin flip ${R(s.flip)})${s.ci ? `, likely range ${R(s.ci[0])} to ${R(s.ci[1])}` : ""}. ${v}`;
}

// ---- saved state and network ----
export let S: any;
export function load() {
  mkdirSync(cfg.dir, { recursive: true });
  const f = cfg.dir + "/pump.json";
  S = { calls: [], last: {}, warned: {}, repos: {}, scanned: 0, started: Date.now(), ...(existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : {}) };
}
export function save() { writeFileSync(cfg.dir + "/pump.tmp", JSON.stringify(S)); renameSync(cfg.dir + "/pump.tmp", cfg.dir + "/pump.json"); }

async function send(url: string, body: any) { return call(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }); }
async function call(url: string, init: RequestInit = {}, tries = 5): Promise<Response> {
  for (let n = 1; ; n++) {
    let wait = 2 ** n;
    try {
      const r = await fetch(url, { ...init, signal: AbortSignal.timeout(25_000) });
      if (r.status !== 429 && r.status < 500 || n === tries) return r;
      wait = Number(r.headers.get("retry-after")) || 5 * n;
    } catch { if (n === tries) throw new Error("network error"); }
    await sleep(Math.min(wait, 60) * 1000);
  }
}
async function hl(body: any) { const r = await send(cfg.hl, body); if (!r.ok) throw new Error("price feed HTTP " + r.status); return r.json() as any; }
export async function markets() {
  const [meta, ctx] = await hl({ type: "metaAndAssetCtxs" });
  return meta.universe.map((m: any, i: number) => ({ coin: m.name as string, dead: !!m.isDelisted, max: Number(m.maxLeverage ?? 3), mark: Number(ctx[i]?.markPx ?? 0) })) as { coin: string; dead: boolean; max: number; mark: number }[];
}
export async function candles(coin: string, interval: string, startTime: number, endTime: number): Promise<Bar[]> {
  const rows = await hl({ type: "candleSnapshot", req: { coin, interval, startTime, endTime } });
  return (rows ?? []).map((r: any) => ({ t: r.t, T: r.T, o: +r.o, h: +r.h, l: +r.l, c: +r.c, v: +r.v })).filter((b: Bar) => b.T < endTime).sort((a: Bar, b: Bar) => a.t - b.t);
}
export async function funding(coin: string, start: number, end: number) {
  const out: number[][] = [];
  while (start < end) {
    const rows = await hl({ type: "fundingHistory", coin, startTime: start, endTime: end });
    if (!rows?.length) break;
    for (const r of rows) out.push([r.time, +r.fundingRate]);
    start = rows[rows.length - 1].time + 1;
  }
  return out;
}
const costly = (fund: number[][], at: number) => sum(fund.filter(([t]) => t > at - DAY && t <= at).map(x => x[1])) < -0.01;   // shorts paid over 1% in the last day

const px = (x: number) => x >= 1000 ? Math.round(x).toLocaleString("en-US") : x >= 10 ? x.toFixed(2) : x.toPrecision(4);
export async function discord(body: any) {
  if (!cfg.hook) { log("(no webhook yet)", (body.content ?? body.embeds[0].title).slice(0, 300)); return; }
  try { const r = await send(cfg.hook, { username: "Quant", allowed_mentions: { parse: [] }, ...body }); if (!r.ok) log("discord refused: HTTP", r.status); } catch (e: any) { log("discord", e.message); }
}
function embed(coin: string, s: Sig, fund: number) {
  const pct = (x: number) => ((x / s.price - 1) * 100).toFixed(0).replace(/^(?!-)/, "+") + "%", f = (name: string, value: string, inline = true) => ({ name, value, inline }), risk = s.stop / s.price - 1;
  return { title: `${coin} SHORT (pump)`, color: 0xc2412d, description: `Ran ${((s.high / s.low - 1) * 100).toFixed(0)}% within a week, now ${((1 - s.price / s.high) * 100).toFixed(0)}% off its high.`,
    fields: [f("Entry", "about " + px(s.price)), f("Stop", `${px(s.stop)} (${pct(s.stop)})`), f("Target", `${px(s.tp)} (${pct(s.tp)})`), f("Paper size on $200", `$${Math.min(200, 10 / risk).toFixed(0)} position, risks about $10`), f("Close by", `<t:${Math.floor((s.at + HOLD) / 1000)}:D>`),
      f("Funding, last 24h", fund < 0 ? `shorts paid ${(-fund * 100).toFixed(2)}%` : `shorts earned ${(fund * 100).toFixed(2)}%`), f("Check", `[Latest on X](https://x.com/search?f=live&q=${encodeURIComponent("$" + coin)})`)],
    footer: { text: "Paper trade. Automatic rule, not financial advice." } };
}

// ---- live ----
export const health = { ok: 0, coins: 0 };
export async function scan(now = Date.now()) {
  const list = (await markets()).filter(m => !m.dead && m.mark > 0), upto = Math.floor(now / HOUR) * HOUR;
  let seen = 0, calls = 0;
  for (const m of list) {
    try {
      const bars = await candles(m.coin, "1h", now - (WEEK + RECENT + 5) * HOUR, now), n = bars.length - 1;
      if (n < 0) continue;
      seen++;
      for (let i = Math.max(0, n - 2); i <= n; i++) {
        if (bars[i].T <= S.scanned || now - (S.last[m.coin] ?? 0) < REST) continue;
        const s = detect(bars, i);
        if (s) {
          const f = await funding(m.coin, now - DAY, now), paid = sum(f.map(x => x[1]));
          if (costly(f, now)) { log("skip", m.coin, "shorts are paying heavy funding"); continue; }
          S.last[m.coin] = now;
          S.calls.push({ kind: "pump", side: -1, coin: m.coin, ...s, at: now });
          save(); calls++;
          log("call", m.coin, JSON.stringify(s));
          await discord({ embeds: [embed(m.coin, { ...s, at: now }, paid)] });
        } else if (i === n) {
          const p = pump(bars, i);
          if (p && bars[i].c > p.high * BREAK && now - (S.warned[m.coin] ?? 0) > REST) {
            S.warned[m.coin] = now; save();
            log("watch", m.coin);
            await discord({ content: `**Watching ${m.coin}:** up as much as ${((p.high / p.low - 1) * 100).toFixed(0)}% within a week. Not a short yet. I'll call it if it closes below ${px(p.high * BREAK)}.` });
          }
        }
      }
    } catch (e: any) { log(m.coin, e.message); }
    await sleep(cfg.scanGap);
  }
  S.scanned = upto - 1; save();
  health.ok = Date.now(); health.coins = seen;
  log(new Date().toISOString().slice(11, 16), "UTC scanned", seen, "of", list.length, "coins,", calls, "calls");
}
// ---- news strategy ----
type Mention = { at: number; who: string; text: string; url: string; src: "j7" | "github" };
const NEWS_HOLD = 12 * HOUR, NEWS_REST = 4 * HOUR, usd = (r: number) => (r >= 0 ? "+" : "−") + "$" + Math.abs(r * 10).toFixed(2);
const atr = (b: Bar[]) => sum(b.slice(1).map((x, i) => Math.max(x.h, b[i].c) - Math.min(x.l, b[i].c))) / (b.length - 1);
export function newsCall(from: number, price: number, bars5: Bar[]) {
  if (bars5.length < 200) return null;
  const base = bars5.slice(0, -3), a = atr(base) * Math.sqrt(3), normal = sum(base.map(x => x.v)) / base.length, move = price - from, side = Math.sign(move), vol = sum(bars5.slice(-3).map(x => x.v)) / 3 / (normal || Infinity);
  return Math.abs(move) / from < 0.01 || Math.abs(move) < 2.5 * a || vol < 2 ? null : { side, stop: price - side * 3 * a, tp: price + side * 6 * a, move: move / from, vol };
}
const NAMES: Record<string, string> = { bitcoin: "BTC", ethereum: "ETH", solana: "SOL", zcash: "ZEC", monero: "XMR", dogecoin: "DOGE", hyperliquid: "HYPE", ripple: "XRP", xrp: "XRP", chainlink: "LINK", litecoin: "LTC", cardano: "ADA", bittensor: "TAO", uniswap: "UNI", polkadot: "DOT", arbitrum: "ARB", worldcoin: "WLD", celestia: "TIA", ethena: "ENA", kaspa: "KAS", filecoin: "FIL", toncoin: "TON", hedera: "HBAR", aave: "AAVE", fartcoin: "FARTCOIN", pepe: "PEPE", bonk: "BONK", starknet: "STRK", aptos: "APT" };
const MAJORS = new Set(["BTC", "ETH", "SOL"]);     // on J7 these are named in every other post
const plain = (s: string) => s.replace(/&amp;/g, "&").replace(/&#0?39;/g, "'").replace(/&quot;/g, '"');
export function coinsIn(text: string, live: Set<string>, tags = true) {
  const out = new Set<string>(), add = (c: string) => { for (const x of [c, "k" + c]) if (live.has(x)) out.add(x); };
  for (const w of text.toLowerCase().split(/[^a-z0-9$]+/)) if (Object.hasOwn(NAMES, w)) add(NAMES[w]);
  if (tags) for (const m of text.matchAll(/\$([A-Za-z][A-Za-z0-9]{1,9})\b/g)) add(m[1].toUpperCase());
  return [...out];
}


export const mentions: Record<string, Mention[]> = {}, marks: Record<string, { t: number; p: number }[]> = {};
export let live = new Set<string>();
export const feeds = { j7: cfg.j7token ? "connecting" : "not set up", gh: "starting" };
export function mention(coin: string, m: Mention) { (mentions[coin] ??= []).push(m); }
export async function tick(now = Date.now()) {
  const list = (await markets()).filter(m => !m.dead && m.mark > 0);
  live = new Set(list.map(m => m.coin));
  for (const m of list) {
    const h = (marks[m.coin] ??= []);
    h.push({ t: now, p: m.mark });
    while (now - h[0].t > 65 * MIN) h.shift();
    if (!mentions[m.coin]) continue;
    const keep = (mentions[m.coin] = mentions[m.coin].filter(x => now - x.at < (x.src === "github" ? 4 : 1) * HOUR)), src = keep.findLast(x => x.src === "github") ?? keep[0];
    if (!src || now - (S.last["news " + m.coin] ?? 0) < NEWS_REST) continue;
    const from = h.find(x => x.t >= src.at - 90_000)?.p;            // price when the news appeared, or an hour ago if that's later
    if (!from || Math.abs(m.mark / from - 1) < 0.01) continue;
    const c = newsCall(from, m.mark, await candles(m.coin, "5m", now - 25 * HOUR, now));
    if (!c) {                                                       // moved, but not enough to call: keep it for later study
      const k = m.coin + " " + src.url;
      if (!(S.near ??= []).some((x: any) => x.k === k)) { S.near.push({ k, at: now, coin: m.coin, who: src.who, from, price: m.mark }); S.near = S.near.slice(-3000); save(); }
      continue;
    }
    S.last["news " + m.coin] = now;
    S.calls.push({ kind: "news", coin: m.coin, side: c.side, price: m.mark, stop: c.stop, tp: c.tp, at: now, who: src.who, url: src.url, from }); save();
    log("news call", m.coin, JSON.stringify(c), src.who);
    const pct = (x: number) => ((x / m.mark - 1) * 100).toFixed(1).replace(/^(?!-)/, "+") + "%", f = (name: string, value: string) => ({ name, value, inline: true });
    await discord({ embeds: [{ title: `${m.coin} ${c.side === 1 ? "LONG" : "SHORT"} (news)`, color: c.side === 1 ? 0x1f8a5b : 0xc2412d,
      description: `${src.who}: "${src.text.replace(/\s+/g, " ").slice(0, 200)}"\n\nPrice ${(c.move * 100).toFixed(1)}% since then on ${c.vol.toFixed(1)}x normal volume. The direction comes from price. The bot can't judge the news.`,
      fields: [f("Entry", "about " + px(m.mark)), f("Stop", `${px(c.stop)} (${pct(c.stop)})`), f("Target", `${px(c.tp)} (${pct(c.tp)})`), f("Paper size on $200", `$${Math.min(600, 10 / Math.abs(c.stop / m.mark - 1)).toFixed(0)} position, risks up to $10`), f("Close by", `<t:${Math.floor((now + NEWS_HOLD) / 1000)}:t>`), f("Check", `[Source](${src.url}) · [Latest on X](https://x.com/search?f=live&q=${encodeURIComponent("$" + m.coin)})`)],
      footer: { text: "Paper trade. Automatic rule, not financial advice." } }] });
  }
}
// ---- GitHub: new public repos from the big AI labs ----
async function gh(path: string) {
  const r = await call(cfg.gh + path, { headers: { accept: "application/vnd.github+json", "user-agent": "perp-callouts", ...(cfg.ghToken ? { authorization: "Bearer " + cfg.ghToken } : {}) } }, 2);
  if (!r.ok) throw new Error("HTTP " + r.status);
  return r.json() as any;
}
export async function repoText(full: string, description: string) {
  const names = [full, description ?? ""];
  try {
    const root = await gh(`/repos/${full}/contents/`);
    names.push(...root.map((x: any) => x.name));
    for (const d of root.filter((x: any) => x.type === "dir" && !x.name.startsWith(".")).slice(0, 8)) names.push(...(await gh(`/repos/${full}/contents/${encodeURIComponent(d.name)}`)).map((x: any) => x.name));
    names.push(Buffer.from((await gh(`/repos/${full}/readme`)).content, "base64").toString());
  } catch (e: any) { log("repo", full, e.message); }
  return names.join("\n");
}
export async function github(now = Date.now()) {
  try {
    for (const org of cfg.orgs) {
      const known: number[] | undefined = S.repos[org], all: any[] = [];
      for (let p = 1; p <= (known ? 1 : 10); p++) { const page = await gh(`/orgs/${org}/repos?type=public&sort=pushed&per_page=100&page=${p}`); all.push(...page); if (page.length < 100) break; }
      if (!known) { S.repos[org] = all.map(r => r.id); save(); continue; }      // first look: remember what's there, alert on nothing
      for (const r of all.filter(r => !known.includes(r.id))) {
        const coins = coinsIn(await repoText(r.full_name, r.description), live, false);
        known.push(r.id); save();
        log("new repo", r.full_name, coins.join(",") || "no coins");
        if (!coins.length) continue;
        for (const c of coins) mention(c, { at: now, who: "New GitHub repo " + r.full_name, text: r.description ?? "no description", url: r.html_url, src: "github" });
        await discord({ content: `**HEADS UP: ${coins.join(", ")}** · new repo [${r.full_name}](${r.html_url}) mentions ${coins.length > 1 ? "these coins" : "this coin"}. Can't tell if it's good or bad news. I'll post a call if price reacts in the next 4 hours.` });
      }
    }
    feeds.gh = "OK";
  } catch (e: any) { feeds.gh = "failing (" + e.message + ")"; log("github", e.message); }
}

// ---- J7 feed (read only) ----
export async function j7login() {
  if (S.j7seed !== cfg.j7token) { S.j7seed = cfg.j7token; S.j7rt = cfg.j7token; }
  const r = await call(cfg.j7auth, { method: "POST", headers: { origin: "https://j7tracker.io", "x-j7-auth": "1", cookie: "__Host-j7_rt=" + S.j7rt } }, 1);
  const next = r.headers.getSetCookie().map(c => c.match(/^__Host-j7_rt=([^;]+)/)?.[1]).find(Boolean);
  if (next) { S.j7rt = next; save(); }
  const b: any = await r.json().catch(() => ({}));
  if (!r.ok || !b.token) throw Object.assign(new Error(`login HTTP ${r.status} ${b.reason ?? ""}`.trim()), { fatal: r.status === 401 });
  return b.token as string;
}
export function onPost(p: any, now = Date.now()) {
  if (!p?.author?.handle || !p.text || now - new Date(p.createdAt).getTime() > 10 * MIN) return [];
  const text = plain([p.text, p.quotedTweet?.text].filter(Boolean).join(" ")), coins = coinsIn(text, live).filter(c => !MAJORS.has(c));
  if (coins.length <= 3) for (const c of coins) if (!mentions[c]?.some(m => m.url === p.tweetUrl)) mention(c, { at: now, who: "@" + p.author.handle, text, url: p.tweetUrl, src: "j7" });
  return coins;
}
export async function j7() {
  let jwt = await j7login(), at = Date.now();
  const s = io(cfg.j7, { transports: ["websocket"], auth: cb => cb({ token: jwt }), reconnectionDelayMax: 60_000 });
  const bad = (m: string) => { feeds.j7 = "down (" + m + ")"; log("j7", m); };
  s.on("connect", () => { s.emit("user_connected", jwt); feeds.j7 = "OK"; log("j7 connected"); });
  s.on("disconnect", r => bad(r));
  s.on("connect_error", e => bad(e.message));
  s.on("auth_error", (e: any) => bad(e?.error ?? "auth"));
  for (const ev of ["tweet", "tweet_update", "external_message"]) s.on(ev, (p: any) => { try { onPost(p); } catch (e: any) { log("post", e.message); } });
  for (;;) {
    await sleep(5 * MIN);
    if (Date.now() - at > 6 * HOUR || feeds.j7 !== "OK" && Date.now() - at > 10 * MIN) {
      try { jwt = await j7login(); at = Date.now(); if (feeds.j7 !== "OK") s.disconnect().connect(); }
      catch (e: any) { if (e.fatal) { s.disconnect(); throw e; } bad(e.message); }
    }
  }
}


// ---- results ----
export async function settle(now = Date.now()) {
  for (const c of S.calls) {
    if (c.res && c.res.m !== null) continue;
    try {
      const news = c.kind === "news", told = !!c.res;
      const r = settleSig(c, c.at + 1, await candles(c.coin, news ? "5m" : "15m", c.at, now), await funding(c.coin, c.at, now), c.side, news ? NEWS_HOLD : HOLD, news ? NEWS_SLIP : SLIP);
      if (!r) continue;
      c.res = r.status === "missed" ? { ...r, m: 0 } : r; save();
      if (told) continue;
      log("result", c.kind, c.coin, JSON.stringify(r));
      await discord({ content: r.status === "missed" ? `**${c.coin} ${c.kind} call:** price had already run past the levels, so no paper trade.` : `**${c.coin} ${c.side === 1 ? "long" : "short"} (${c.kind}) finished:** ${({ target: "hit target", stop: "stopped out", time: "ran out of time" } as any)[r.why]}, ${R(r.r)} (${usd(r.r)} at $10 risk).` });
    } catch (e: any) { log("settle", c.coin, e.message); }
  }
}
export function report() {
  const done = (k: string) => line(score(S.calls.filter((c: any) => c.kind === k && c.res?.status === "closed").map((c: any) => ({ at: c.at, r: c.res.r, m: c.res.m }))));
  const open = S.calls.filter((c: any) => !c.res).map((c: any) => `${c.coin} ${c.side === 1 ? "long" : "short"}`), all = sum(S.calls.filter((c: any) => c.res?.status === "closed").map((c: any) => c.res.r));
  return `**Paper results, day ${Math.floor((Date.now() - S.started) / DAY) + 1}** (1R = $10 risked, after costs)\n**Pump shorts:** ${done("pump")}\n**News plays:** ${done("news")}\nTotal so far: ${usd(all)}. Open: ${open.join(", ") || "none"}.\nPrices ${Date.now() - health.ok < 2 * HOUR ? `OK (${health.coins} coins)` : "DOWN"}, J7 ${feeds.j7}, GitHub ${feeds.gh}.`;
}

// ---- backtest: every coin, delisted ones included ----
type Hit = { coin: string; max: number; bars: Bar[]; i: number; s: Sig; fund: number[][]; res: any };
export function signals(bars: Bar[], find: (b: Bar[], i: number) => Sig | null) {
  const out: { i: number; s: Sig }[] = [];
  let last = -1e15;
  for (let i = 48; i < bars.length - 1; i++) {
    if (bars[i].T - last < REST) continue;
    const s = find(bars, i);
    if (s) { out.push({ i, s }); last = bars[i].T; }
  }
  return out;
}
// the impatient version: short as soon as it has doubled
export const early = (bars: Bar[], i: number): Sig | null => { const p = pump(bars, i); return p && p.hi === i ? { price: bars[i].c, high: p.high, low: p.low, stop: 1e9, tp: p.low + 0.1 * (p.high - p.low), at: bars[i].T } : null; };
export function account(hits: Hit[], run: (h: Hit) => { mult: number; closed: number; why: string } | null) {      // $200, one trade at a time
  let cash = 200, busy = 0, n = 0, worst = 200;
  for (const h of [...hits].sort((a, b) => a.s.at - b.s.at)) {
    if (h.s.at < busy || cash < 1) continue;
    const r = run(h);
    if (!r) continue;
    cash *= r.mult; busy = r.closed; n++; worst = Math.min(worst, cash);
  }
  return { end: Math.round(cash), low: Math.round(worst), trades: n };
}
export async function backtest() {
  const now = Date.now(), wait: Hit[] = [], rush: Hit[] = [];
  let coins = 0, first = now;
  for (const m of await markets()) {
    try {
      const bars = await candles(m.coin, "1h", now - 5000 * HOUR, now);
      if (bars.length < 100) { await sleep(cfg.gap); continue; }
      coins++; first = Math.min(first, bars[0].t);
      for (const [find, to] of [[detect, wait], [early, rush]] as const) for (const { i, s } of signals(bars, find)) {
        const cut = bars.slice(i + 1, i + 200), fund = await funding(m.coin, s.at - DAY, cut[cut.length - 1].T);
        if (find === detect && costly(fund, s.at)) continue;
        const res = find === detect ? settleSig(s, s.at + 1, cut, fund) : null;
        to.push({ coin: m.coin, max: m.max, bars: cut, i: 0, s, fund, res });
        if (res) log("bt", m.coin + (m.dead ? " (delisted)" : ""), new Date(s.at).toISOString().slice(0, 10), res.status === "closed" ? res.why + " " + R(res.r) : res.status);
      }
    } catch (e: any) { log("bt", m.coin, e.message); }
    await sleep(cfg.gap);
  }
  const ok = wait.filter(h => h.res?.status === "closed"), fp = (h: Hit[], l: number) => account(h, x => x.s.tp < x.bars[0].o ? fullport(l, x.max, x.s.tp, x.bars, 0, x.fund) : null);
  const liq = (h: Hit[], l: number) => { const r = h.map(x => fullport(l, x.max, x.s.tp, x.bars, 0, x.fund)).filter(Boolean); return [r.filter(x => x!.why === "liquidated").length, r.length]; };
  S.backtest = { at: now, days: Math.round((now - first) / DAY), coins, score: score(ok.map(h => ({ at: h.s.at, r: h.res.r, m: h.res.m }))),
    small: account(ok, h => ({ mult: 1 + 0.05 * h.res.r, closed: h.res.closed, why: "" })), waitFull: [1, 2, 3].map(l => fp(wait, l)), rushFull: [1, 2, 3].map(l => fp(rush, l)), waitLiq: [1, 2, 3].map(l => liq(wait, l)), rushLiq: [1, 2, 3].map(l => liq(rush, l)) };
  save();
  log("BACKTEST", JSON.stringify(S.backtest));
}
export function btText() {
  const b = S.backtest, row = (n: string, a: any[], q: any[]) => a.map((x, i) => `• ${n} ${i + 1}x: $200 → **$${x.end}** (${q[i][0]} of ${q[i][1]} setups got liquidated)`).join("\n");
  return `**Pump-short backtest: ${b.days} days, ${b.coins} coins**\n${line(b.score)}\n\n**A pretend $200, one trade at a time**\n• Wait for the break, risk 5%: $200 → **$${b.small.end}**\n${row("Wait, full port", b.waitFull, b.waitLiq)}\n${row("Short the pump, full port", b.rushFull, b.rushLiq)}`;
}

async function main() {
  load();
  Bun.serve({ port: Number(env.PORT ?? 3000), fetch: () => new Response("ok") });
  log("started. discord", cfg.hook ? "set" : "not set", "| j7", cfg.j7token ? "set" : "not set", "| github token", cfg.ghToken ? "set" : "not set", "| saved calls", S.calls.length);
  const every = async (ms: number, off: number, f: () => Promise<any>) => { for (;;) { await sleep(ms - (Date.now() - off) % ms); try { await f(); } catch (e: any) { log("error", e.message); } } };
  if (cfg.hook && !S.hello) { S.hello = true; save(); await discord({ content: "**Quant is live.** Paper trades only. Results post daily at 12pm New York time." }); }
  every(DAY, 17 * HOUR, async () => { log(report()); await discord({ content: report() }); });
  await tick().catch(e => log("error", e.message));
  every(MIN, 6000, tick);
  every((cfg.ghToken ? 2 : 15) * MIN, 30_000, github);
  if (cfg.j7token) j7().catch(async e => { feeds.j7 = "stopped (" + e.message + ")"; log("j7", e.message); await discord({ content: `**J7 stopped:** ${e.message}. It needs a new J7_REFRESH_TOKEN in Railway. Everything else is still running.` }); });
  await scan().catch(e => log("error", e.message));
  every(HOUR, MIN, scan);
  every(5 * MIN, 2 * MIN, settle);
  if (!S.backtest) await backtest().catch(e => log("backtest", e.message));
  if (cfg.hook && S.backtest && !S.btPosted) { S.btPosted = true; save(); await discord({ content: btText() }); }
}
if (!env.BOT_TEST) main();
