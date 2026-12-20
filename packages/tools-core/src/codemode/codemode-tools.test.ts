import { describe, expect, test } from 'bun:test';
import { ToolRegistry } from '../index.ts';
import { createCodemodeTools } from './index.ts';

describe('createCodemodeTools tool surface', () => {
  test('omits codemode_generate_images when host.generateImages is absent and includes it when provided', () => {
    const registry = new ToolRegistry();

    const withoutImages = createCodemodeTools({
      registry,
    });
    expect(withoutImages.map((t) => t.name)).toEqual(['codemode', 'codemode_classify']);

    const withImages = createCodemodeTools({
      registry,
      generateImages: async () => ({ images: [] }),
    });
    expect(withImages.map((t) => t.name)).toEqual(['codemode', 'codemode_classify', 'codemode_generate_images']);
  });
});
