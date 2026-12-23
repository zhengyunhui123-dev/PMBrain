import { expect, test } from 'bun:test';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { compactEncoders } from '../scripts/compact-encoders.ts';
import { RuntimePreflightController } from '../src/main/runtime/runtime-preflight-controller.ts';

test('预检可以提前开始，所有启动入口共享结果，失败交给启动流程后才允许重试', async () => {
  let calls = 0;
  const controller = new RuntimePreflightController(
    () => ({packaged:true, appPath:'', resourcesPath:''}), () => null,
    async () => {
      if (++calls === 1) throw new Error('runtime verification failed');
      return null;
    },
  );
  controller.warmup();
  controller.warmup();
  await Bun.sleep(1);
  expect(calls).toBe(1);
  await expect(controller.ensureReady()).rejects.toThrow('runtime verification failed');
  await Promise.all([controller.ensureReady(),controller.ensureReady()]);
  await controller.ensureReady();
  expect(calls).toBe(2);
});

test('分词词表三种入口内容一致，遇到无法识别的上游格式原样保留', async () => {
  const dir = await mkdtemp(join(tmpdir(),'pmbrain-encoders-'));
  try {
    await cp(resolve(import.meta.dir,'../../node_modules/@dqbd/tiktoken/encoders'), dir, {recursive:true});
    await writeFile(join(dir,'custom.js'),'export default {custom:true};');
    await writeFile(join(dir,'custom.json'),'{}');
    await compactEncoders(dir);
    for (const name of ['cl100k_base','gpt2','o200k_base','p50k_base','p50k_edit','r50k_base']) {
      const file = join(dir,name);
      const data = JSON.parse(await readFile(file+'.json','utf8'));
      expect((await readFile(file+'.js')).length).toBeLessThan(256);
      expect((await readFile(file+'.cjs')).length).toBeLessThan(256);
      expect((await import(pathToFileURL(file+'.js').href)).default).toEqual(data);
      expect(require(file+'.cjs')).toEqual(data);
    }
    expect(await readFile(join(dir,'custom.js'),'utf8')).toBe('export default {custom:true};');
  } finally {
    await rm(dir,{recursive:true,force:true});
  }
});

test('三个进程的静态和动态依赖都必须随包提供，循环引用只检查一次', async () => {
  const { verifyRuntimeChunks } = await import('../scripts/runtime-chunks.ts');
  const dir = await mkdtemp(join(tmpdir(),'pmbrain-chunks-'));
  try {
    const entries = ['pmbrain-sidecar.js','database-worker.js','task-worker.js'];
    for (const name of entries) await writeFile(join(dir,name),'import"./pmbrain-chunk-root.js";');
    await writeFile(join(dir,'pmbrain-chunk-root.js'),"export const run = () => import('./pmbrain-chunk-leaf.js');");
    expect(() => verifyRuntimeChunks(dir)).toThrow('pmbrain-chunk-leaf.js');
    await writeFile(join(dir,'pmbrain-chunk-leaf.js'),'import {run} from "./pmbrain-chunk-root.js";');
    expect(verifyRuntimeChunks(dir)).toBe(2);
    await writeFile(join(dir,'pmbrain-chunk-root.js'),'');
    expect(() => verifyRuntimeChunks(dir)).toThrow('pmbrain-chunk-root.js');
  } finally {
    await rm(dir,{recursive:true,force:true});
  }
});

test('安装包显式携带去重后的分词组件，缺任一入口都必须拒绝通过', async () => {
  const config = Bun.YAML.parse(await readFile(resolve(import.meta.dir,'../electron-builder.yml'),'utf8')) as {extraResources: {from:string;to:string}[]};
  const target = 'pmbrain-runtime/node_modules/@dqbd/tiktoken';
  expect(config.extraResources.filter(item => item.to === target)).toEqual([{from:'build/extraResources/'+target,to:target}]);
  const { verifyTokenizers } = await import('../scripts/verify-tokenizers.ts');
  const dir = await mkdtemp(join(tmpdir(),'pmbrain-token-package-'));
  const root = join(dir,'node_modules/@dqbd/tiktoken');
  try {
    await cp(resolve(import.meta.dir,'../../node_modules/@dqbd/tiktoken'),root,{recursive:true});
    await compactEncoders(join(root,'encoders'));
    verifyTokenizers(process.execPath,dir);
    for (const file of ['tiktoken.cjs','lite/tiktoken.cjs','encoders/cl100k_base.json','encoders/gpt2.js','encoders/o200k_base.cjs']) {
      const path = join(root,file);
      const saved = await readFile(path);
      await rm(path);
      expect(()=>verifyTokenizers(process.execPath,dir)).toThrow(/Tokenizer/);
      await writeFile(path,saved);
    }
  } finally {
    await rm(dir,{recursive:true,force:true});
  }
}, 60000);
