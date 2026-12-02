// Preload (node -r) for soak runs: sends every ClickUp API call to the local fake and
// records memory samples. Never use in production.
"use strict";
const fs = require("node:fs");

const target = process.env.SOAK_CLICKUP_BASE; // e.g. http://127.0.0.1:12345
if (!target) throw new Error("SOAK_CLICKUP_BASE is required by the soak preload");
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (!raw.startsWith("https://api.clickup.com/")) {
    throw new Error(`soak: refusing non-ClickUp fetch ${raw}`);
  }
  return realFetch(target + raw.slice("https://api.clickup.com".length), init);
};

const out = process.env.SOAK_MEM_FILE;
if (out) {
  const sample = () => {
    if (typeof globalThis.gc === "function") globalThis.gc();
    const m = process.memoryUsage();
    // Committed size per V8 heap space (new_space, old_space, code_space, ...), to see
    // where RSS beyond heapUsed goes.
    const spaces = {};
    for (const space of require("node:v8").getHeapSpaceStatistics()) {
      spaces[space.space_name.replace(/_space$/, "")] = space.physical_space_size;
    }
    const heap = require("node:v8").getHeapStatistics();
    fs.appendFileSync(out, JSON.stringify({ t: Date.now(), rss: m.rss, heapUsed: m.heapUsed, heapTotal: m.heapTotal, external: m.external, arrayBuffers: m.arrayBuffers, mallocedMemory: heap.malloced_memory, peakMallocedMemory: heap.peak_malloced_memory, spaces }) + "\n");
  };
  // On demand (SIGUSR2) so the load generator can sample at exact cycle counts.
  process.on("SIGUSR2", sample);
}
