import { createRequire } from 'node:module';
import { join } from 'node:path';

const requireCanvas = createRequire(process.resourcesPath && !process.defaultApp
  ? join(process.resourcesPath, 'pmbrain-runtime', 'package.json')
  : import.meta.url);
export const { createCanvas, loadImage } = requireCanvas('@napi-rs/canvas') as typeof import('@napi-rs/canvas');
