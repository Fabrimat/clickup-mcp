#!/usr/bin/env node
// Memory soak for the http transport. Starts a fake ClickUp API, starts the built server
// (dist/index.js) against it, then opens many MCP sessions the way remote clients do
// (initialize, tools/list, a few tool calls) and mostly abandons them without DELETE,
// as clients that crash, restart, or simply reconnect do. Memory is sampled after a
// forced GC at fixed cycle counts.
//
// Usage: npm run build && node scripts/soak/soak.js [--sessions 3000] [--sample-every 250]
//        [--delete-ratio 0] [--calls 3] [--concurrency 4] [--pace-ms 0] [--no-list]
//        [--env KEY=VALUE,KEY2=VALUE] [--max-heap-growth-mb N] [--max-rss-mb N]
//        [--docker IMAGE] [--pings N] [--idle-seconds N]
// --idle-seconds N samples once more after N quiet seconds (V8 shrinks its heap when idle).
// --sse: every session opens the standalone GET stream SDK clients keep open, and drops
//   it (socket destroyed) when the session is abandoned.
// --keep-open N: the first N sessions keep their GET stream open until the end (cost of
//   live sessions).
// --pooled-ping-ms MS: one extra session with a GET stream is pinged every MS during the
//   run, like MetaMCP's pooled connection (60000 in production).
// --capture FILE: writes the first session's initialize, tools/list, prompts/list,
//   resources/list and resources/templates/list responses to FILE (parity diffs).
// --pings N adds a second phase: one long-lived session receiving N pings (one tool
// call every 50), like MetaMCP's pooled session pinged every 60s for weeks.
// Without --docker the server runs as a local node process (forced GC before each
// sample, RSS from /proc). With --docker IMAGE it runs the production image instead
// (host network, no forced GC) and "rss" is the container memory docker stats reports,
// i.e. what a compose mem_limit is enforced against.
// Exit code 1 if a --max-* bound is exceeded (used in CI).
"use strict";
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
}
const SESSIONS = Number(arg("sessions", 3000));
const SAMPLE_EVERY = Number(arg("sample-every", 250));
const DELETE_RATIO = Number(arg("delete-ratio", 0));
const CALLS = Number(arg("calls", 3));
const CONCURRENCY = Number(arg("concurrency", 4));
const MAX_HEAP_GROWTH_MB = arg("max-heap-growth-mb") ? Number(arg("max-heap-growth-mb")) : undefined;
const MAX_RSS_MB = arg("max-rss-mb") ? Number(arg("max-rss-mb")) : undefined;
const PACE_MS = Number(arg("pace-ms", 0));
const DOCKER_IMAGE = arg("docker");
const PINGS = Number(arg("pings", 0));
const IDLE_SECONDS = Number(arg("idle-seconds", 0));
const SSE = process.argv.includes("--sse");
const KEEP_OPEN = Number(arg("keep-open", 0));
const POOLED_PING_MS = Number(arg("pooled-ping-ms", 0));
const CAPTURE = arg("capture");
const EXTRA_ENV = (arg("env", "") || "").split(",").filter(Boolean).map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)]);

const ROOT = path.resolve(__dirname, "..", "..");
const TOKEN = "soak-test-token-not-a-secret-0001";

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}
function waitForLine(stream, re) {
  return new Promise((resolve, reject) => {
    let buf = "";
    const onData = (d) => {
      buf += d.toString();
      const m = buf.match(re);
      if (m) { stream.off("data", onData); resolve(m); }
    };
    stream.on("data", onData);
    setTimeout(() => reject(new Error(`timeout waiting for ${re}; got: ${buf.slice(-2000)}`)), 30000);
  });
}
function rssFromProc(pid) {
  try {
    const m = fs.readFileSync(`/proc/${pid}/status`, "utf8").match(/VmRSS:\s+(\d+) kB/);
    return m ? Number(m[1]) * 1024 : undefined;
  } catch { return undefined; }
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "clickup-soak-"));
  const memFile = path.join(tmp, "mem.jsonl");

  const fake = spawn(process.execPath, [path.join(__dirname, "fake-clickup.js")], { stdio: ["ignore", "pipe", "inherit"] });
  const [, fakePort] = await waitForLine(fake.stdout, /"fakeClickUpPort":(\d+)/);

  const port = await freePort();
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    NODE_ENV: "production",
    CLICKUP_MCP_TRANSPORT: "http",
    CLICKUP_MCP_BIND: "127.0.0.1",
    CLICKUP_MCP_PORT: String(port),
    CLICKUP_MCP_AUTH_TOKEN: TOKEN,
    CLICKUP_API_KEY: "pk_fake_1",
    CLICKUP_TEAM_ID: "team1",
    CLICKUP_API_KEY_2: "pk_fake_2",
    CLICKUP_TEAM_ID_2: "team2",
    SOAK_CLICKUP_BASE: `http://127.0.0.1:${fakePort}`,
    SOAK_MEM_FILE: memFile,
    ...Object.fromEntries(EXTRA_ENV),
  };
  const containerName = `clickup-soak-${process.pid}`;
  let server;
  if (DOCKER_IMAGE) {
    const envArgs = Object.entries({ ...env, PATH: undefined, HOME: undefined, SOAK_MEM_FILE: "/tmp/mem.jsonl", NODE_OPTIONS: `-r /soak/preload-redirect.js ${env.NODE_OPTIONS || ""}`.trim() })
      .filter(([, v]) => v !== undefined)
      .flatMap(([k, v]) => ["-e", `${k}=${v}`]);
    server = spawn("docker", ["run", "--rm", "--name", containerName, "--network", "host", "-v", `${__dirname}:/soak:ro`, ...envArgs, DOCKER_IMAGE], { stdio: ["ignore", "inherit", "pipe"] });
  } else {
    server = spawn(process.execPath, ["--expose-gc", "-r", path.join(__dirname, "preload-redirect.js"), path.join(ROOT, "dist", "index.js")], { env, stdio: ["ignore", "inherit", "pipe"] });
  }
  let serverLog = "";
  server.stderr.on("data", (d) => { serverLog += d.toString(); if (serverLog.length > 200000) serverLog = serverLog.slice(-100000); });
  await waitForLine(server.stderr, /listening on/);
  if (DOCKER_IMAGE) await new Promise((r) => setTimeout(r, 2000)); // let startup settle before the first sample
  const url = `http://127.0.0.1:${port}/mcp`;

  const baseHeaders = { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${TOKEN}` };
  async function rpc(sessionId, body) {
    const headers = { ...baseHeaders, ...(sessionId ? { "mcp-session-id": sessionId, "mcp-protocol-version": "2025-03-26" } : {}) };
    const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
    const text = await res.text();
    if (res.status >= 400) throw new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`);
    return { res, text };
  }
  const toolCalls = [
    { name: "searchSpaces", arguments: {} },
    { name: "searchTasks", arguments: { terms: ["Synthetic task 7"] } },
    // A fresh task id per call, so per-resource state (the route map) grows the way it
    // does over months of real use instead of hitting the same entry every time.
    (n) => ({ name: "getTaskById", arguments: { id: `t${n.toString(36).padStart(7, "0")}` } }),
  ];
  const openStreams = [];
  async function openStream(sid) {
    const controller = new AbortController();
    const res = await fetch(url, { method: "GET", headers: { Authorization: `Bearer ${TOKEN}`, Accept: "text/event-stream", "mcp-session-id": sid, "mcp-protocol-version": "2025-03-26" }, signal: controller.signal });
    if (res.status !== 200) throw new Error(`GET stream: HTTP ${res.status}`);
    res.body.pipeTo(new WritableStream()).catch(() => {});
    return controller;
  }
  async function initSession(name) {
    const init = await rpc(undefined, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name, version: "1" } } });
    const sid = init.res.headers.get("mcp-session-id");
    if (!sid) throw new Error("no session id");
    await rpc(sid, { jsonrpc: "2.0", method: "notifications/initialized" });
    return { sid, initText: init.text };
  }
  async function oneSession(n) {
    const { sid, initText } = await initSession("soak");
    const stream = SSE || n < KEEP_OPEN ? await openStream(sid) : undefined;
    if (CAPTURE && n === 0) {
      const capture = { initialize: JSON.parse(initText).result };
      for (const method of ["tools/list", "prompts/list", "resources/list", "resources/templates/list"]) {
        capture[method] = JSON.parse((await rpc(sid, { jsonrpc: "2.0", id: 100, method })).text);
      }
      fs.writeFileSync(CAPTURE, JSON.stringify(capture, null, 2));
    }
    if (!process.argv.includes("--no-list")) await rpc(sid, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    if (PACE_MS) await new Promise((r) => setTimeout(r, PACE_MS));
    for (let i = 0; i < CALLS; i++) {
      const params = (() => { const c = toolCalls[(n + i) % toolCalls.length]; return typeof c === "function" ? c(n) : c; })();
      const { text } = await rpc(sid, { jsonrpc: "2.0", id: 3 + i, method: "tools/call", params });
      // A tool that errors skips the code paths (caches, indexes) the soak is meant to load.
      const reply = JSON.parse(text);
      if (reply.error || reply.result?.isError) {
        throw new Error(`${params.name} failed: ${JSON.stringify(reply.error || reply.result.content).slice(0, 300)}`);
      }
    }
    if (stream) {
      if (n < KEEP_OPEN) openStreams.push(stream);
      else stream.abort();
    }
    if (DELETE_RATIO > 0 && (n % Math.round(1 / DELETE_RATIO)) === 0) {
      await fetch(url, { method: "DELETE", headers: { ...baseHeaders, "mcp-session-id": sid } });
    }
  }

  const { execFileSync } = require("node:child_process");
  function dockerMemBytes() {
    const out = execFileSync("docker", ["stats", "--no-stream", "--format", "{{.MemUsage}}", containerName]).toString().trim();
    const m = out.match(/^([\d.]+)\s*([KMG]i?B)/);
    const unit = { KiB: 1024, KB: 1000, MiB: 1048576, MB: 1e6, GiB: 1073741824, GB: 1e9 }[m[2]];
    return Number(m[1]) * unit;
  }
  async function sample(done) {
    if (DOCKER_IMAGE) {
      execFileSync("docker", ["kill", "--signal", "SIGUSR2", containerName]);
      await new Promise((r) => setTimeout(r, 300));
      const lines = execFileSync("docker", ["exec", containerName, "cat", "/tmp/mem.jsonl"]).toString().split("\n").filter(Boolean);
      const s = JSON.parse(lines[lines.length - 1]);
      s.procRss = dockerMemBytes();
      // anon vs page cache, so a drift can be attributed.
      const stat = execFileSync("docker", ["exec", containerName, "cat", "/sys/fs/cgroup/memory.stat"]).toString();
      s.cgroupAnon = Number(stat.match(/^anon (\d+)/m)?.[1]);
      s.cgroupFile = Number(stat.match(/^file (\d+)/m)?.[1]);
      s.sessions = done;
      return s;
    }
    const before = fs.existsSync(memFile) ? fs.readFileSync(memFile, "utf8").split("\n").filter(Boolean).length : 0;
    server.kill("SIGUSR2");
    for (let i = 0; i < 100; i++) {
      await new Promise((r) => setTimeout(r, 50));
      const lines = fs.existsSync(memFile) ? fs.readFileSync(memFile, "utf8").split("\n").filter(Boolean) : [];
      if (lines.length > before) {
        const s = JSON.parse(lines[lines.length - 1]);
        s.procRss = rssFromProc(server.pid);
        s.sessions = done;
        return s;
      }
    }
    throw new Error("no memory sample");
  }

  let pooled;
  let pooledErrors = 0;
  if (POOLED_PING_MS > 0) {
    const { sid } = await initSession("soak-pooled");
    const stream = await openStream(sid);
    const timer = setInterval(() => {
      rpc(sid, { jsonrpc: "2.0", id: 1, method: "ping" }).catch((e) => { if (pooledErrors++ < 3) console.error(`pooled ping: ${e.message}`); });
    }, POOLED_PING_MS);
    pooled = { sid, stream, timer };
  }

  const mb = (b) => (b / 1048576).toFixed(1);
  const samples = [];
  const started = Date.now();
  samples.push(await sample(0));
  let next = 0;
  let errors = 0;
  for (let done = 0; done < SESSIONS;) {
    const batchEnd = Math.min(SESSIONS, done + SAMPLE_EVERY);
    const workers = Array.from({ length: CONCURRENCY }, async () => {
      while (next < batchEnd) {
        const n = next++;
        try { await oneSession(n); } catch (e) { if (errors++ < 5) console.error(`session ${n}: ${e.message}`); }
      }
    });
    await Promise.all(workers);
    done = batchEnd;
    const s = await sample(done);
    samples.push(s);
    const spaces = s.spaces ? " " + Object.entries(s.spaces).map(([k, v]) => `${k}=${mb(v)}`).join(" ") : "";
    const cg = s.cgroupAnon !== undefined ? ` anon=${mb(s.cgroupAnon)}MiB file=${mb(s.cgroupFile)}MiB` : "";
    console.error(`sessions=${done} rss=${mb(s.procRss)}MiB${cg} heapUsed=${mb(s.heapUsed)}MiB heapTotal=${mb(s.heapTotal)}MiB external=${mb(s.external)}MiB errors=${errors}${spaces}`);
  }

  let pingSummary;
  if (PINGS > 0) {
    const { res } = await rpc(undefined, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "soak-long", version: "1" } } });
    const sid = res.headers.get("mcp-session-id");
    await rpc(sid, { jsonrpc: "2.0", method: "notifications/initialized" });
    const pingSamples = [await sample(SESSIONS)];
    const every = Math.max(1, Math.floor(PINGS / 5));
    for (let i = 1; i <= PINGS; i++) {
      if (i % 50 === 0) {
        await rpc(sid, { jsonrpc: "2.0", id: i, method: "tools/call", params: toolCalls[0] });
      } else {
        await rpc(sid, { jsonrpc: "2.0", id: i, method: "ping" });
      }
      if (i % every === 0) {
        const s = await sample(SESSIONS);
        pingSamples.push(s);
        console.error(`pings=${i} rss=${mb(s.procRss)}MiB heapUsed=${mb(s.heapUsed)}MiB`);
      }
    }
    pingSummary = {
      pings: PINGS,
      heapStartMiB: Number(mb(pingSamples[0].heapUsed)),
      heapEndMiB: Number(mb(pingSamples[pingSamples.length - 1].heapUsed)),
      rssEndMiB: Number(mb(pingSamples[pingSamples.length - 1].procRss)),
    };
  }

  if (pooled) {
    clearInterval(pooled.timer);
    if ((await rpc(pooled.sid, { jsonrpc: "2.0", id: 2, method: "ping" })).res.status !== 200) pooledErrors++;
    pooled.stream.abort();
  }
  openStreams.forEach((stream) => stream.abort());

  let idleSample;
  if (IDLE_SECONDS > 0) {
    await new Promise((r) => setTimeout(r, IDLE_SECONDS * 1000));
    idleSample = await sample(SESSIONS);
    console.error(`after ${IDLE_SECONDS}s idle: rss=${mb(idleSample.procRss)}MiB heapUsed=${mb(idleSample.heapUsed)}MiB heapTotal=${mb(idleSample.heapTotal)}MiB`);
  }

  const first = samples[0];
  const last = samples[samples.length - 1];
  // Growth is measured from the first post-warmup sample so one-time lazy init
  // (module JIT, first index build) does not count as a leak.
  const warm = samples[Math.min(1, samples.length - 1)];
  const summary = {
    sessions: SESSIONS,
    target: DOCKER_IMAGE ? `docker ${DOCKER_IMAGE} (container memory, no forced GC)` : `node ${process.version} (RSS, forced GC)`,
    paceMs: PACE_MS,
    deleteRatio: DELETE_RATIO,
    callsPerSession: CALLS,
    seconds: Math.round((Date.now() - started) / 1000),
    errors,
    rssStartMiB: Number(mb(first.procRss)),
    rssEndMiB: Number(mb(last.procRss)),
    heapStartMiB: Number(mb(first.heapUsed)),
    heapWarmMiB: Number(mb(warm.heapUsed)),
    heapEndMiB: Number(mb(last.heapUsed)),
    heapGrowthAfterWarmupMiB: Number(mb(last.heapUsed - warm.heapUsed)),
    heapPerSessionKiB: Number(((last.heapUsed - warm.heapUsed) / Math.max(1, SESSIONS - (warm.sessions || 0)) / 1024).toFixed(2)),
    ...(pingSummary ? { longSession: pingSummary } : {}),
    ...(KEEP_OPEN ? { keptOpen: KEEP_OPEN } : {}),
    ...(SSE ? { sse: true } : {}),
    ...(pooled ? { pooledPingMs: POOLED_PING_MS, pooledErrors } : {}),
    ...(idleSample ? { idleSeconds: IDLE_SECONDS, rssAfterIdleMiB: Number(mb(idleSample.procRss)) } : {}),
  };
  console.log(JSON.stringify(summary, null, 2));
  if (DOCKER_IMAGE) {
    try { execFileSync("docker", ["stop", "-t", "5", containerName]); } catch {}
  } else {
    server.kill("SIGTERM");
  }
  fake.kill("SIGTERM");
  fs.rmSync(tmp, { recursive: true, force: true });

  let failed = errors > 0 || pooledErrors > 0;
  if (MAX_HEAP_GROWTH_MB !== undefined && summary.heapGrowthAfterWarmupMiB > MAX_HEAP_GROWTH_MB) {
    console.error(`FAIL: heap grew ${summary.heapGrowthAfterWarmupMiB} MiB after warmup (limit ${MAX_HEAP_GROWTH_MB})`);
    failed = true;
  }
  if (MAX_HEAP_GROWTH_MB !== undefined && pingSummary && pingSummary.heapEndMiB - pingSummary.heapStartMiB > MAX_HEAP_GROWTH_MB) {
    console.error(`FAIL: heap grew ${(pingSummary.heapEndMiB - pingSummary.heapStartMiB).toFixed(1)} MiB over ${PINGS} pings on one session`);
    failed = true;
  }
  if (MAX_RSS_MB !== undefined && summary.rssEndMiB > MAX_RSS_MB) {
    console.error(`FAIL: RSS ${summary.rssEndMiB} MiB (limit ${MAX_RSS_MB})`);
    failed = true;
  }
  process.exitCode = failed ? 1 : 0;
}
main().catch((e) => { console.error(e); process.exit(1); });
