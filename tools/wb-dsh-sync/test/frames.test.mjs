import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeDshLog, encodeEventsAppend, readDshLog, scanZstdFrames } from '../lib/dsh-store.mjs';

test('encodeDshLog / readDshLog roundtrip keeps frames and events', () => {
  const header = { type: 'session', version: 4, id: 'session-x', createdAt: 1, cwd: 'D:\\x', isSeeded: false };
  const events = Array.from({ length: 130 }, (_, i) => ({ type: 'turn/start', seq: i, time: i, data: { turn: i } }));
  const buf = encodeDshLog(header, events, 64);
  const frames = scanZstdFrames(buf);
  assert.equal(frames.length, 1 + Math.ceil(130 / 64));
  const log = readDshLog(buf);
  assert.deepEqual(log.header, header);
  assert.equal(log.events.length, 130);
  assert.equal(log.events[129].seq, 129);
});

test('append frames continue a previous log', () => {
  const header = { type: 'session', version: 4, id: 'session-y', createdAt: 1, cwd: 'D:\\x', isSeeded: false };
  const first = [{ type: 'turn/start', seq: 0, time: 5, data: { turn: 1 } }];
  const second = [{ type: 'turn/end', seq: 1, time: 6, data: { turn: 1, reason: { kind: 'completed' } } }];
  const a = encodeDshLog(header, first);
  const b = Buffer.concat([a, encodeEventsAppend(second)]);
  const log = readDshLog(b);
  assert.equal(log.events.length, 2);
  assert.equal(log.events[1].type, 'turn/end');
  assert.equal(log.frameCount, 3);
});

test('truncated zstd tail throws (no silent data loss)', () => {
  const header = { type: 'session', version: 4, id: 'session-z', createdAt: 1, cwd: 'D:\\x', isSeeded: false };
  const buf = encodeDshLog(header, [{ type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } }]);
  const torn = buf.subarray(0, buf.length - 5);
  assert.throws(() => readDshLog(torn));
});
