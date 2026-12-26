/**
 * Takes a fresh copy of the models.dev list for the next release: `bun scripts/known-models.ts [file or address]`.
 * GoodVibes uses it until it has downloaded the present list itself.
 */
import { resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { DEFAULT_MODELS_DEV_URL, keptOfModelsDev } from '../packages/driver-native/src/model-catalog-service.ts';
import { BUILTIN_PROVIDERS } from '../packages/driver-native/src/provider-catalog.ts';

const from = process.argv[2] ?? DEFAULT_MODELS_DEV_URL;
const answer = from.startsWith('https://') ? await fetch(from) : new Response(Bun.file(from));
if (!answer.ok) throw new Error(`${from} gave no list (HTTP ${answer.status}).`);
const kept = keptOfModelsDev(await answer.json(), new Set(BUILTIN_PROVIDERS.map(({ id }) => id)), Date.now());
if (kept.models.length === 0) throw new Error(`${from} holds no models.`);
const packed = gzipSync(JSON.stringify(kept), { level: 9 });
await Bun.write(resolve(import.meta.dir, '../packages/driver-native/src/known-models.json.gz'), packed);
console.log(`${kept.models.length} models, ${Math.ceil(packed.length / 1024)} KB`);
