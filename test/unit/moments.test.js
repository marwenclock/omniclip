// Moment picking: the instant (no-AI) picker on the sample podcast, which has
// three planted moments. Each must be found and must end on its payoff, not run
// into the next part of the show.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { instantClips } from '../../clips.js';

const segs = JSON.parse(readFileSync(new URL('../../sample/podcast.json', import.meta.url), 'utf8'));
const clips = instantClips(segs, 5);
const find = (re) => clips.find((c) => re.test(c.text));

test('finds the three planted moments', () => {
  for (const re of [/worst mistake/, /nobody tells you/, /work for free/]) assert.ok(find(re), `missing ${re}`);
});
test('clips end on their payoff, before the next topic or the outro', () => {
  assert.match(find(/worst mistake/).text, /back up your work tonight\.$/);
  assert.match(find(/nobody tells you/).text, /half overnight\.$/);
  assert.match(find(/work for free/).text, /asked you to make\.$/);
  for (const c of clips) {
    assert.doesNotMatch(c.text, /\b(Anyway|Okay|That is about it|Next week)\b/, `"${c.title}" runs into another topic`);
    const d = c.end - c.start;
    assert.ok(d >= 12 && d <= 55, `"${c.title}" is ${d.toFixed(1)} s`);
  }
});
test('picks do not overlap and the strongest comes first', () => {
  const s = [...clips].sort((a, b) => a.start - b.start);
  for (let i = 1; i < s.length; i++) assert.ok(s[i].start >= s[i - 1].end);
  assert.equal(clips[0].score, 10);
});
test('a monologue with no topic change still gets a usable clip', () => {
  const mono = Array.from({ length: 12 }, (_, i) => ({ start: i * 5, end: i * 5 + 5, text: i === 0 ? 'Here is the biggest mistake I ever made.' : `This is sentence number ${i} of the story.` }));
  const [c] = instantClips(mono, 1);
  assert.ok(c && c.end - c.start >= 15 && c.end - c.start <= 55);
});

// Titles: spoken lead-ins go, a question inside the line becomes the title, and
// nothing stops right before the point ("Now let me tell you about the…").
import { shortTitle } from '../../clips.js';
test('titles drop lead-ins and keep the point', () => {
  assert.equal(shortTitle('Now let me tell you about the worst mistake I ever made.'), 'The worst mistake I ever made');
  assert.equal(shortTitle('Here is a question I get all the time, should you work for free to build a portfolio?'), 'Should you work for free to build a portfolio?');
  assert.equal(shortTitle('Here is something nobody tells you.'), 'Something nobody tells you');
  assert.equal(shortTitle('Why?'), 'Why?');
  const long = shortTitle('I sat on the floor of my office at two in the morning and honestly thought my business was over.');
  assert.ok(long.endsWith('…') && long.split(' ').length <= 9, long);
});
test('sample clips get readable titles', () => {
  for (const c of clips) assert.ok(!/^(now|here|let me|so)\b/i.test(c.title), `lead-in left in "${c.title}"`);
});
