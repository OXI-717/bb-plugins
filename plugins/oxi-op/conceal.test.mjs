import {test} from 'node:test';
import assert from 'node:assert/strict';
import {concealOutput, runCommand, execResolved} from './dist/test/core.js';

const value = 'synthetic/Value+1? ok~é';
const hide = (text, values = [value], truncated = false) => concealOutput(text, values, truncated).output;
const base64 = text => Buffer.from(text).toString('base64');
const urlSafe = text => text.replaceAll('+', '-').replaceAll('/', '_');
const bare = text => text.replace(/=+$/, '');
const mark = '<concealed>';

test('base64 of a value is concealed at every position, in both alphabets, with and without padding', () => {
  for (const before of ['', 'u', 'us', 'user:', 'name:x'])
    for (const after of ['', '\n', ':z', 'tail']) {
      const text = base64(before + value + after);
      for (const form of [text, urlSafe(text), bare(text), urlSafe(bare(text))]) {
        const output = hide('header ' + form + ' footer');
        assert(output.startsWith('header ') && output.endsWith(' footer') && output.includes(mark), JSON.stringify([before, after, output]));
        // What stays belongs to the neighbours of the value.
        const left = output.slice(7, -7).split(mark);
        assert.equal(left.length, 2);
        assert(left[0].length <= Math.floor(before.length * 4 / 3) && left[1].length <= Math.ceil((after.length + 2) * 4 / 3), output);
      }
    }
});

test('encoded text that a tool wrapped into lines is concealed', () => {
  const long = 'synthetic-' + 'k7Qz'.repeat(60);
  for (const [text, width] of [[base64(long), 76], [Buffer.from(long).toString('hex'), 60]])
    for (const end of ['\n', '\r\n']) {
      const wrapped = text.match(new RegExp(`.{1,${width}}`, 'g')).join(end);
      assert.equal(hide('before:\n' + wrapped + '\n(after)', [long]), 'before:\n' + mark + '\n(after)');
    }
});

test('hex of a value is concealed in both cases and with separators', () => {
  const hex = Buffer.from(value).toString('hex');
  for (const text of [hex, hex.toUpperCase(), hex.match(/../g).join(' '), hex.match(/../g).join(':').toUpperCase(), hex.match(/.{1,4}/g).join(' ')])
    assert.equal(hide('sum=' + text + '.'), 'sum=' + mark + '.');
});

test('percent-encoding of a value is concealed however much of it is encoded', () => {
  const all = [...Buffer.from(value)].map(byte => '%' + byte.toString(16).padStart(2, '0')).join('');
  for (const text of [encodeURIComponent(value), encodeURI(value), new URLSearchParams({k: value}).toString().slice(2), all, all.toUpperCase()])
    assert.equal(hide('https://example.com/?k=' + text + '&next=1%2C2'), 'https://example.com/?k=' + mark + '&next=1%2C2');
});

test('exact values are concealed as before, longest first', () => {
  assert.equal(hide('a=' + value + ' b=' + value), `a=${mark} b=${mark}`);
  assert.equal(hide('synthetic-one-two synthetic-one', ['synthetic-one', 'synthetic-one-two']), `${mark} ${mark}`);
  assert.equal(hide('xAAxA', ['A']), `x${mark}${mark}x${mark}`);
  assert.deepEqual(concealOutput('plain', [value], false), {output: 'plain', truncated: false});
});

test('ordinary output stays, also next to short values', () => {
  const words = 'commit 8a1f3c2be07d4419 deploy MTIzNA== dHJ1ZQ== 31323334 74727565 100% done 50%2C ok\nуспех 日本 🚀 a+b=c https://example.com/a%20b?x=1\n';
  assert.equal(hide(words), words);
  // The short values themselves do not occur; only their encoded forms do.
  assert.equal(hide(words, ['1234', 'true']), words);
  const log = Array.from({length: 2000}, (_, i) => `${i} ${base64('ordinary line ' + i)} ${Buffer.from('line' + i).toString('hex')}`).join('\n').slice(0, 30000);
  assert.equal(hide(log), log);
});

test('a part of a value at either end of cut output is concealed in every form', () => {
  const long = 'synthetic+' + Array.from({length: 24}, (_, i) => 'Zq/w~'[i % 5] + i).join('');
  const hex = Buffer.from(long).toString('hex');
  for (const [name, text] of Object.entries({exact: long, base64: base64(long), shifted: base64('u:' + long), hex, HEX: hex.toUpperCase(), percent: encodeURIComponent(long)})) {
    const half = Math.floor(text.length / 2);
    const ended = hide('progress\nkey ' + text.slice(0, half), [long], true);
    assert(ended.endsWith(mark) && !ended.includes(text.slice(4, 16)), name + ': ' + ended);
    const begun = hide(text.slice(half) + ' next', [long], true);
    assert(begun.startsWith(mark) && !begun.includes(text.slice(-16, -4)), name + ': ' + begun);
  }
  const lines = base64(long).match(/.{1,40}/g).join('\n');
  assert(!/[A-Za-z0-9+/]{12}/.test(hide('x\n' + lines.slice(0, 60) + '\n', [long], true)));
});

test('a value of several lines is concealed after its beginning was cut', () => {
  const key = ['-----BEGIN SYNTHETIC-----', 'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo=', 'MDEyMzQ1Njc4OTAxMjM0NTY3ODkwMTIzNDU=', '-----END SYNTHETIC-----'].join('\n');
  const output = hide(key.slice(9) + '\nresult: ok\n', [key], true);
  assert(!output.includes('MDEy') && output.includes('result: ok'), output);
  assert(!hide('\uFFFD' + key.slice(40) + '\nresult: ok\n', [key], true).includes('MDEy'));
});

test('output above the returned size is treated as cut', () => {
  const long = 'synthetic-key-value-for-test', start = long.slice(0, 18);
  const tail = 'key=' + start;
  const cut = concealOutput('progress\n'.repeat(5000) + tail, [long], false);
  assert(cut.truncated && cut.output.endsWith('\nkey=' + mark) && !cut.output.includes(start), cut.output.slice(-60));
  const encoded = concealOutput('progress\n'.repeat(5000) + 'key=' + base64(long).slice(0, 20), [long], false);
  assert(encoded.output.endsWith('\nkey=' + mark), encoded.output.slice(-60));
  // Above the limit as captured, below it once the values are replaced.
  const shorter = concealOutput((long + '\n').repeat(1500) + tail, [long], false);
  assert(!shorter.truncated && shorter.output.endsWith('\nkey=' + mark) && !shorter.output.includes(start), shorter.output.slice(-60));
  // Below the limit as captured, above it once the values are replaced.
  const longer = concealOutput('zz\n'.repeat(10000) + tail, [long, 'zz'], false);
  assert(longer.truncated && longer.output.endsWith('\nkey=' + mark), longer.output.slice(-60));
  // Exactly at the limit nothing is cut.
  const whole = 'x'.repeat(32768 - tail.length) + tail;
  assert.deepEqual(concealOutput(whole, [long], false), {output: whole, truncated: false});
});

test('a value escaped as a JSON string is concealed', () => {
  for (const secret of ['synthetic "quoted" \\ value', '-----BEGIN SYNTHETIC-----\nQUJDREVGR0hJ\nMDEyMzQ1Njc4\n-----END SYNTHETIC-----\n']) {
    assert.equal(hide(JSON.stringify({key: secret, ok: 'a "b"\n'}), [secret]), `{"key":"${mark}","ok":"a \\"b\\"\\n"}`);
    const text = JSON.stringify({key: secret});
    assert.equal(hide('start\n' + text.slice(0, 30), [secret], true), '{"key":"' + mark);
  }
});

test('large output with every form is processed quickly and cut to the returned size', () => {
  const line = `${encodeURIComponent('ключ=1')} ${base64('ordinary text')} 0123456789abcdef a+b\n`;
  const text = line.repeat(Math.ceil(1048576 / line.length)) + base64('u:' + value) + ' ' + encodeURIComponent(value) + '\n';
  const values = [value, ...Array.from({length: 19}, (_, i) => `synthetic-${i}-` + 'v'.repeat(40))];
  let begun = performance.now();
  const result = concealOutput(text, values, false);
  assert(performance.now() - begun < 3000, 'twenty values');
  assert(result.truncated && result.output.length <= 32768);
  assert.equal(result.output.split(mark).length, 3);
  begun = performance.now();
  concealOutput('a'.repeat(1048576), ['a'.repeat(4000) + 'b'], true);
  assert(performance.now() - begun < 3000, 'a repetitive value');
});

test('a real command returns its ordinary output with every form of the key concealed', async () => {
  const script = 'const k=Buffer.from(process.env.K);console.log("start",k.toString("base64"),k.toString("base64url"),k.toString("hex"),encodeURIComponent(k),"end")';
  const result = await execResolved(runCommand, [process.execPath, '-e', script], {K: value}, undefined, 10000);
  assert.deepEqual([result.exitCode, result.output], [0, `start ${mark} ${mark} ${mark} ${mark} end\n`]);
});
