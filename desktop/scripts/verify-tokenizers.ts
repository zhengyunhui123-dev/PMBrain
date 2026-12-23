import { spawnSync } from 'node:child_process';

export function verifyTokenizers(bunPath: string, runtimeRoot: string): void {
  const script = `
  const { deepStrictEqual } = require('node:assert');
  const { Tiktoken } = require('./node_modules/@dqbd/tiktoken/lite/tiktoken.cjs');
  const { get_encoding } = require('./node_modules/@dqbd/tiktoken/tiktoken.cjs');
  const text = 'PMBrain 成都市 3.14 🚀';
  for (const name of ['cl100k_base','gpt2','o200k_base','p50k_base','p50k_edit','r50k_base']) {
    const path = './node_modules/@dqbd/tiktoken/encoders/' + name;
    const json = JSON.parse(await Bun.file(path + '.json').text());
    const esm = (await import(path + '.js')).default;
    const cjs = require(path + '.cjs');
    deepStrictEqual(esm, json);
    deepStrictEqual(cjs, json);
    const encoder = new Tiktoken(esm.bpe_ranks, esm.special_tokens, esm.pat_str);
    const original = get_encoding(name);
    deepStrictEqual(encoder.encode(text), original.encode(text));
    deepStrictEqual(new TextDecoder().decode(encoder.decode(encoder.encode(text))), text);
    encoder.free();
    original.free();
  }
  console.log('encoders-ok');
`;
  const result = spawnSync(bunPath, ['--no-install', '--eval', script], {
    cwd: runtimeRoot,
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: true,
  });
  if (result.error || result.status !== 0 || !result.stdout?.includes('encoders-ok')) {
    throw new Error('Tokenizer verification failed: ' + (result.error?.message || result.stderr || result.status));
  }
}
