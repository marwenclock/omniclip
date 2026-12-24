import { test } from 'node:test';
import assert from 'node:assert/strict';
import { srtTime, toSRT, parseSubtitles, findPauses } from '../../tools.js';
import { seqToSource, sourceToSeq, P } from '../../project.js';
import { DEFAULT_STYLE } from '../../render.js';

test('SRT timestamps round once', () => {
  assert.equal(srtTime(59.9996), '00:01:00,000');
  assert.equal(srtTime(3723.5, '.'), '01:02:03.500');
});
test('SRT round-trips through the parser, VTT too', () => {
  const cues = [{ start: 1, end: 2.5, text: 'Hello' }, { start: 3, end: 4, text: 'World' }];
  assert.deepEqual(parseSubtitles(toSRT(cues)), cues);
  assert.deepEqual(parseSubtitles('WEBVTT\n\n00:01.000 --> 00:02.500\n<b>Hello</b>\n'), [cues[0]]);
  assert.throws(() => parseSubtitles('nothing here'), /No subtitles/);
});
test('pause finder keeps padding and skips the edges', () => {
  const pk = new Float32Array(1000).fill(0.5);
  pk.fill(0, 300, 450); // 1.5 s of silence at 3.0 s
  assert.deepEqual(findPauses(pk, 0, 10).map((p) => [+p.start.toFixed(2), +p.end.toFixed(2)]), [[3.15, 4.35]]);
});
test('sequence and source time map both ways across ranges and speed', () => {
  P.project = { defaults: { ...DEFAULT_STYLE } };
  const c = { style: { speed: 2 }, ranges: [{ start: 10, end: 20 }, { start: 50, end: 54 }] };
  assert.deepEqual(seqToSource(c, 6).st, 52); // 5 s from range 1, then 1 s at 2x into range 2
  assert.equal(seqToSource(c, 6).i, 1);
  assert.equal(sourceToSeq(c, 1, 52), 6);
});
