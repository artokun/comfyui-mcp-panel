/**
 * Media Manager video thumbnails + hover-scrub: the DOM-free decisions in
 * lib/media-video-thumb.js — which frame stands for a video, where a pointer position
 * lands in time, how captures are bounded and ordered, and how thumbnails are kept.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  createLru,
  createSeekCoalescer,
  createTaskQueue,
  formatClock,
  posterSize,
  posterTime,
  scrubFraction,
  scrubTime,
  videoDuration,
} from "../../web/js/lib/media-video-thumb.js";

const tick = () => new Promise((r) => setTimeout(r, 0));

test("posterTime: a tenth in, capped at 1s, 0 when the duration is unknown", () => {
  assert.equal(posterTime(5), 0.5);
  assert.equal(posterTime(120), 1);
  for (const bad of [0, -3, NaN, Infinity, undefined, null]) assert.equal(posterTime(bad), 0);
});

test("scrubFraction: left edge 0, right edge 1, clamped outside, 0 for a zero-width tile", () => {
  assert.equal(scrubFraction(100, 100, 200), 0);
  assert.equal(scrubFraction(200, 100, 200), 0.5);
  assert.equal(scrubFraction(300, 100, 200), 1);
  assert.equal(scrubFraction(50, 100, 200), 0);
  assert.equal(scrubFraction(999, 100, 200), 1);
  assert.equal(scrubFraction(150, 100, 0), 0);
  assert.equal(scrubFraction(NaN, 100, 200), 0);
});

test("scrubTime: spans the clip but stops short of the exact end", () => {
  assert.equal(scrubTime(0, 10), 0);
  assert.equal(scrubTime(0.5, 10), 5);
  assert.ok(scrubTime(1, 10) < 10 && scrubTime(1, 10) > 9.9);
  // A clip shorter than the end margin must not go negative.
  assert.equal(scrubTime(1, 0.01), 0);
  assert.equal(scrubTime(0.5, NaN), 0);
  assert.equal(scrubTime(7, 10), scrubTime(1, 10));
});

test("videoDuration: finite duration, else the seekable end, else null", () => {
  assert.equal(videoDuration({ duration: 4.2 }), 4.2);
  assert.equal(videoDuration({ duration: Infinity, seekable: { length: 1, end: () => 7 } }), 7);
  assert.equal(videoDuration({ duration: NaN }), null);
  assert.equal(videoDuration(null), null);
});

test("formatClock: m:ss, h:mm:ss past an hour, never negative", () => {
  assert.equal(formatClock(0), "0:00");
  assert.equal(formatClock(5.9), "0:05");
  assert.equal(formatClock(75), "1:15");
  assert.equal(formatClock(3725), "1:02:05");
  assert.equal(formatClock(-4), "0:00");
  assert.equal(formatClock(NaN), "0:00");
});

test("posterSize: fits the long edge, keeps aspect, never upscales, null without dimensions", () => {
  assert.deepEqual(posterSize(1920, 1080, 160, 1), { width: 160, height: 90 });
  assert.deepEqual(posterSize(1080, 1920, 160, 1), { width: 90, height: 160 });
  assert.deepEqual(posterSize(1920, 1080, 160, 2), { width: 320, height: 180 });
  // dpr is capped at 2 so a 3x phone does not quadruple the memory.
  assert.deepEqual(posterSize(1920, 1080, 160, 3), { width: 320, height: 180 });
  assert.deepEqual(posterSize(64, 48, 160, 1), { width: 64, height: 48 });
  assert.equal(posterSize(0, 1080), null);
  assert.equal(posterSize(NaN, NaN), null);
});

test("createLru: evicts the least recently USED and disposes everything that leaves", () => {
  const gone = [];
  const lru = createLru(2, (v, k) => gone.push(`${k}=${v}`));
  lru.set("a", 1);
  lru.set("b", 2);
  assert.equal(lru.get("a"), 1); // a is now the most recent
  lru.set("c", 3); // so b goes
  assert.deepEqual(gone, ["b=2"]);
  assert.equal(lru.has("b"), false);
  assert.equal(lru.size, 2);
  lru.set("a", 9); // replacing disposes the old value
  assert.deepEqual(gone, ["b=2", "a=1"]);
  lru.set("a", 9); // same value: nothing to dispose
  assert.deepEqual(gone, ["b=2", "a=1"]);
  lru.delete("c");
  lru.clear();
  assert.deepEqual(gone, ["b=2", "a=1", "c=3", "a=9"]);
  assert.equal(lru.size, 0);
  assert.equal(lru.get("zzz"), undefined);
});

test("createTaskQueue: never more than `concurrency` running", async () => {
  const q = createTaskQueue(2);
  let running = 0;
  let peak = 0;
  const release = [];
  for (let i = 0; i < 6; i++) {
    q.add(async () => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => release.push(r));
      running--;
    });
  }
  await tick();
  assert.equal(q.active, 2);
  assert.equal(q.waiting, 4);
  while (release.length) {
    release.shift()();
    await tick();
  }
  assert.equal(peak, 2);
  assert.equal(q.active, 0);
});

test("createTaskQueue: a job cancelled while waiting never starts", async () => {
  const q = createTaskQueue(1);
  const ran = [];
  let free;
  q.add(() => new Promise((r) => (free = r)).then(() => ran.push("first")));
  const second = q.add(() => ran.push("second"));
  q.add(() => ran.push("third"));
  await tick();
  second.cancel();
  free();
  await tick();
  await tick();
  assert.deepEqual(ran, ["first", "third"]);
});

test("createTaskQueue: rank is read when a slot frees, lowest first", async () => {
  const q = createTaskQueue(1);
  const ran = [];
  const rank = { a: 5, b: 1, c: 3 };
  let free;
  q.add(() => new Promise((r) => (free = r)));
  for (const k of ["a", "b", "c"]) q.add(() => ran.push(k), { rank: () => rank[k] });
  await tick();
  rank.a = 0; // scrolled into view AFTER being queued
  free();
  await tick();
  await tick();
  await tick();
  assert.deepEqual(ran, ["a", "b", "c"]);
});

test("createTaskQueue: a throwing job or rank frees its slot", async () => {
  const q = createTaskQueue(1);
  const ran = [];
  q.add(() => {
    throw new Error("decode failed");
  });
  q.add(() => ran.push("after"), {
    rank: () => {
      throw new Error("tile gone");
    },
  });
  await tick();
  await tick();
  assert.deepEqual(ran, ["after"]);
  assert.equal(q.active, 0);
});

test("createTaskQueue: a running job can see it was cancelled", async () => {
  const q = createTaskQueue(1);
  let seen = null;
  let free;
  const h = q.add(async ({ cancelled }) => {
    await new Promise((r) => (free = r));
    seen = cancelled();
  });
  await tick();
  h.cancel();
  free();
  await tick();
  assert.equal(seen, true);
});

test("createSeekCoalescer: one seek in flight, then only the NEWEST pending target", () => {
  const c = createSeekCoalescer();
  assert.equal(c.request(1), 1); // idle: seek now
  assert.equal(c.request(2), null); // in flight: remembered
  assert.equal(c.request(3), null); // replaces 2 — the user has moved past it
  assert.equal(c.settled(), 3);
  assert.equal(c.request(4), null);
  assert.equal(c.settled(), 4);
  assert.equal(c.settled(), null); // caught up
  assert.equal(c.request(5), 5); // idle again
});

test("createSeekCoalescer: a pending target within a frame of the last one is dropped", () => {
  const c = createSeekCoalescer({ tolerance: 0.02 });
  assert.equal(c.request(1), 1);
  assert.equal(c.request(1.01), null);
  assert.equal(c.settled(), null);
  // ...and the coalescer is idle afterwards, not stuck in flight.
  assert.equal(c.request(2), 2);
  c.reset();
  assert.equal(c.request(3), 3);
});
