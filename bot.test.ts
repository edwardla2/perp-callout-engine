import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
rmSync("/tmp/pd", { recursive: true, force: true });
Object.assign(process.env, { BOT_TEST: "1", DATA_DIR: "/tmp/pd" });
const B = await import("./index.ts");
const H = 3600_000, T0 = Math.floor(Date.now() / H) * H - 400 * H;
// closes -> bars; each bar opens at the previous close
const mk = (cs: number[], v = 1e6, t0 = T0) => cs.map((c, i) => { const o = i ? cs[i - 1] : c; return { t: t0 + i * H, T: t0 + (i + 1) * H - 1, o, h: Math.max(o, c) * 1.001, l: Math.min(o, c) * .999, c, v }; });
const flat = Array(200).fill(1), up = Array.from({ length: 20 }, (_, i) => 1 + (i + 1) * .1), brk = [2.8, 2.5, 2.2], tail = [2.1, 2, 1.8, 1.6, 1.4, 1.2];
const near = (a: number, b: number, d = 2) => expect(a).toBeCloseTo(b, d);

test("signal: only after the break, once, no lookahead", () => {
  const b = mk([...flat, ...up, ...brk, ...tail]), hits = b.map((_, i) => B.detect(b, i)).map((s, i) => s ? i : -1).filter(i => i >= 0);
  expect(hits).toEqual([222]);
  const s = B.detect(b, 222)!; expect(s.price).toBe(2.2); expect(s.tp < s.price && s.stop > s.price).toBe(true); near(s.tp, 1.2, 1);
  const w = b.slice(0, 223); w.push({ ...b[223], h: 99, l: .01 }); expect(B.detect(w, 222)).toEqual(s);
  expect(B.detect(mk([...flat, ...up, ...brk], 1), 222)).toBeNull();                      // too thin
  expect(B.detect(mk([...flat, ...up.map(x => 1 + (x - 1) * .4), 1.4, 1.3]), 221)).toBeNull();  // never doubled
  expect(B.signals(b, B.detect).length).toBe(1);
  expect(B.signals(b, B.early)[0].i).toBeLessThan(215);
});
test("engine: target, stop, gap, time, funding, mirror", () => {
  const s = { price: 100, high: 0, low: 0, stop: 120, tp: 70, at: 0 }, C = .00045, L = .003;
  const r = (cs: number[], f: number[][] = []) => B.settleSig(s, T0, mk(cs), f) as any;
  const e = 100 * (1 - L), out = (x: number) => x * (1 + L), net = (x: number) => (e - out(x) - (e + out(x)) * C) / 20;
  const win = r([100, 90, 69]); expect(win.why).toBe("target"); near(win.r, net(70), 6); expect(win.m).toBeLessThan(-1);
  near(r([100, 125]).r, net(120), 6);
  const g = mk([100, 100, 100]); g[2] = { ...g[2], o: 130, h: 131, l: 129, c: 130 }; near((B.settleSig(s, T0, g, []) as any).r, net(130), 6);
  expect(r([100, 101])).toBeNull();
  const t = r(Array(170).fill(100)); expect(t.why).toBe("time"); 
  near(r([100, 90, 69], [[T0 + H, -.01], [T0 - H, -.5]]).r, net(70) - .01 * e / 20, 6);
  expect(r([125, 100]).status).toBe("missed");
});
test("full port liquidation levels", () => {
  const go = (lev: number, peak: number, max = 10) => B.fullport(lev, max, 50, mk([100, peak, 49]), 0, [])!.why;
  expect([go(1, 185), go(1, 95), go(2, 140), go(2, 150), go(3, 120), go(3, 135)]).toEqual(["target", "target", "target", "liquidated", "target", "liquidated"]);
  expect(go(1, 205)).toBe("liquidated");
  const w = B.fullport(1, 10, 50, mk([100, 49]), 0, [])!.mult; expect(w).toBeGreaterThan(1.48); expect(w).toBeLessThan(1.5);
  const h = (mult: number, at: number) => ({ s: { at }, mult } as any);
  expect(B.account([h(1.5, 1), h(0, 2), h(9, 3)], (x: any) => ({ mult: x.mult, closed: x.s.at, why: "" }))).toEqual({ end: 0, low: 0, trades: 2 });
});
test("live scan and backtest end to end", async () => {
  const now = Math.floor(Date.now() / H) * H + 60_000, all = [...flat, ...up, ...brk], posts: any[] = [];
  let D: any = { SCAM: mk(all, 1e6, now - 60_000 - all.length * H), HOT: mk([...flat, ...up], 1e6, now - 60_000 - 220 * H), BTC: mk(flat, 1e6, now - 60_000 - 200 * H) }, rate = "0.0001";
  const web = Bun.serve({ port: 0, async fetch(q) {
    const b: any = await q.json();
    if (new URL(q.url).pathname === "/hook") { posts.push(b); return new Response(null, { status: 204 }); }
    if (b.type === "metaAndAssetCtxs") return Response.json([{ universe: [...Object.keys(D).map(name => ({ name, maxLeverage: 5 })), { name: "GONE", isDelisted: true }] }, [...Object.keys(D).map(c => ({ markPx: "" + D[c].at(-1).c })), { markPx: null }]]);
    if (b.type === "fundingHistory") return Response.json(Array.from({ length: 24 }, (_, i) => ({ time: now - (24 - i) * H, fundingRate: rate })).filter(x => x.time >= b.startTime && x.time <= b.endTime));
    return Response.json((D[b.req.coin] ?? []).filter((x: any) => x.t >= b.req.startTime && x.t <= b.req.endTime).map((x: any) => ({ t: x.t, T: x.T, o: "" + x.o, h: "" + x.h, l: "" + x.l, c: "" + x.c, v: "" + x.v })));
  } });
  Object.assign(B.cfg, { hl: `http://127.0.0.1:${web.port}/hl`, hook: `http://127.0.0.1:${web.port}/hook`, gap: 0, scanGap: 0 });
  B.load(); await B.scan(now);
  expect(posts.map(p => p.embeds?.[0].title ?? p.content.slice(0, 16)).sort()).toEqual(["**Watching HOT:*", "SCAM SHORT (pump)"]);
  await B.scan(now); expect(posts.length).toBe(2);
  B.load(); expect(B.S.calls.length).toBe(1); expect(B.report()).toContain("Open: SCAM short");
  D.SCAM = mk([2.2, ...tail, 1.1], 1e6, now + 14 * 60_000); await B.settle(now + 8 * H);
  expect(B.S.calls[0].res.why).toBe("target"); expect(B.report()).toContain("Too early"); expect(posts.at(-1).content).toContain("hit target");
  rmSync("/tmp/pd", { recursive: true, force: true }); B.load(); rate = "-0.001"; D.SCAM = mk(all, 1e6, now - 60_000 - all.length * H); posts.length = 0;
  await B.scan(now); expect(posts.some(p => p.embeds)).toBe(false);                       // heavy funding skips it
  rate = "0"; const long = [...all, ...tail, ...Array(190).fill(1.1)]; D = { SCAM: mk(long, 1e6, now - 60_000 - long.length * H) };
  await B.backtest(); expect(B.S.backtest.score.n).toBe(1); expect(B.S.backtest.small.end).toBeGreaterThan(200);
  expect(B.S.backtest.rushLiq.map((x: any) => x[0])).toEqual([0, 1, 1]); expect(B.btText()).toContain("Short the pump, full port 3x: $200 → **$0**");
  web.stop(true);
});

const M = 60_000;
test("news: the ZEC case, end to end, then J7", async () => {
  rmSync("/tmp/pd", { recursive: true, force: true }); B.load();
  const { Server } = await import("socket.io"), end = Date.now(), posts: any[] = [], used: string[] = [];
  let repos: any[] = [{ id: 1, full_name: "a/old" }], mark = 100, five: any[] = [];
  const web = Bun.serve({ port: 0, async fetch(q) {
    const p = new URL(q.url).pathname;
    if (p === "/auth") { const rt = q.headers.get("cookie")!.split("=")[1]; if (used.includes(rt)) return Response.json({ reason: "reused" }, { status: 401 }); used.push(rt); return Response.json({ token: "jwt" }, { headers: { "set-cookie": `__Host-j7_rt=rt${used.length + 1}; Path=/` } }); }
    if (p === "/orgs/a/repos") return Response.json(repos);
    if (p.endsWith("/contents/")) return Response.json([{ name: "notes", type: "dir" }]);
    if (p.endsWith("/contents/notes")) return Response.json([{ name: "000012-pq-zcash", type: "dir" }]);
    if (p.endsWith("/readme")) return Response.json({ content: btoa("rough notes") });
    const b: any = await q.json();
    if (p === "/hook") { posts.push(b); return new Response(null, { status: 204 }); }
    if (b.type === "metaAndAssetCtxs") return Response.json([{ universe: ["ZEC", "BTC"].map(name => ({ name, maxLeverage: 10 })) }, [{ markPx: "" + mark }, { markPx: "5" }]]);
    return Response.json(b.type === "fundingHistory" ? [] : five);
  } });
  const u = "http://127.0.0.1:" + web.port; Object.assign(B.cfg, { hl: u + "/hl", hook: u + "/hook", gh: u, j7auth: u + "/auth", orgs: ["a"], j7token: "rt1" });
  await B.tick(end - 110 * M); await B.github(end - 110 * M); expect(posts.length).toBe(0);
  repos.unshift({ id: 2, full_name: "a/crypto-notes", description: "rough notes", html_url: "https://github.com/a/crypto-notes" });
  await B.github(end - 100 * M); expect(posts[0].content).toContain("HEADS UP: ZEC");
  for (let i = 62; i > 0; i -= 4) await B.tick(end - i * M);
  expect(posts.length).toBe(1);
  five = mk(Array(293).fill(100), 1).map((b, i) => ({ ...b, t: end - (293 - i) * 5 * M, T: end - (292 - i) * 5 * M - 1 })); mark = 101.5; await B.tick(end - 2 * M); await B.tick(end - M);
  expect(posts.length).toBe(1); expect(B.S.near.map((x: any) => [x.coin, x.who])).toEqual([["ZEC", "New GitHub repo a/crypto-notes"]]);
  const cs = Array.from({ length: 290 }, (_, i) => 100 + (i % 2) * .1); five = mk([...cs, 101, 102.5, 104], 1).map((b, i) => ({ ...b, t: end - (293 - i) * 5 * M, T: end - (292 - i) * 5 * M - 1, v: i > 289 ? 5 : 1 }));
  mark = 104; await B.tick(end); expect(posts.at(-1).embeds[0].title).toBe("ZEC LONG (news)");
  const c = B.S.calls[0]; expect(c.who).toBe("New GitHub repo a/crypto-notes"); expect(posts.at(-1).username).toBe("Quant"); expect(c.side === 1 && c.stop < 104 && c.tp > 104).toBe(true);
  await B.tick(end + M); expect(B.S.calls.length).toBe(1);
  five = mk([104, c.tp + 1], 1).map((b, i) => ({ ...b, t: end + (i + 1) * 5 * M, T: end + (i + 2) * 5 * M - 1 })); await B.settle(end + H);
  expect(c.res.why).toBe("target"); expect(c.res.r).toBeGreaterThan(1.5); expect(B.report()).toContain("**News plays:** 1 trades, 100% won");
  const srv = new Server(0 as any); B.cfg.j7 = "http://127.0.0.1:" + (srv as any).httpServer.address().port;
  await new Promise<void>(ok => { srv.on("connection", s => s.on("user_connected", (j: string) => { expect(j).toBe("jwt"); const p = { id: "1", createdAt: Date.now(), text: "$ZEC &amp; bitcoin", author: { handle: "bob" }, tweetUrl: "https://x.com/1" }; s.emit("tweet", p); s.emit("tweet_update", p); s.emit("external_message", { type: "YOUTUBE_DELETION" }); setTimeout(ok, 150); })); B.j7(); });
  expect(B.feeds.j7).toBe("OK"); expect(B.mentions.ZEC.filter(m => m.src === "j7").map(m => m.text)).toEqual(["$ZEC & bitcoin"]); expect(B.mentions.BTC).toBeUndefined(); expect(B.S.j7rt).toBe("rt2");
  srv.close(); web.stop(true); setTimeout(() => process.exit(process.exitCode ?? 0), 300);
});
