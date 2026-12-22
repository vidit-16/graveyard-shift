import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const site = new URL('../site/', import.meta.url);
const newspaper = 'official/report-2026-12-21-newspaper.html';
const pages = [...readdirSync(site).filter((name) => name.endsWith('.html')), newspaper];

// Scan the authored static markup, ignoring comments and keeping quoted attribute values intact.
function tags(html: string) {
  return Array.from(html.replace(/<!--[\s\S]*?-->/g, '').matchAll(/<([a-z][\w:-]*)((?:"[^"]*"|'[^']*'|[^'"<>])*)>/gi), ([, name = '', raw = '']) => ({
    name: name.toLowerCase(),
    attrs: new Map(Array.from(raw.matchAll(/([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g),
      ([, key = '', double, single, bare]) => [key.toLowerCase(), double ?? single ?? bare ?? ''])),
  }));
}

function expectNoWindowsPath(text: string) {
  expect(text).not.toMatch(/\b[a-z]:[\\/]|\\\\[\w.?-]/i);
}

function expectSelfContainedCss(css: string) {
  expectNoWindowsPath(css);
  // This site needs no CSS-loaded assets, imports, or web fonts.
  expect(css).not.toMatch(/@(?:import|font-face)\b|\burl\s*\(/i);
}

describe('static site', () => {
  it.each(pages)('%s has valid local links and no outside assets or scripts', (name) => {
    const page = new URL(name, site);
    const html = readFileSync(page, 'utf8');
    const markup = tags(html);
    expectNoWindowsPath(html);

    const styles = markup.filter((tag) => tag.name === 'style');
    if (name === newspaper) {
      const blocks = Array.from(html.replace(/<!--[\s\S]*?-->/g, '').matchAll(/<style\b(?:"[^"]*"|'[^']*'|[^'"<>])*>([\s\S]*?)<\/style\s*>/gi));
      expect(blocks).toHaveLength(styles.length);
      for (const [, css = ''] of blocks) expectSelfContainedCss(css);
    } else {
      expect(styles).toHaveLength(0);
    }

    for (const tag of markup) {
      expect(['base', 'script', 'iframe', 'embed', 'object']).not.toContain(tag.name);
      expect(tag.attrs.get('http-equiv')?.toLowerCase()).not.toBe('refresh');
      for (const [attr, raw] of tag.attrs) {
        expect(attr).not.toMatch(/^(?:on|ping$|srcset$|imagesrcset$|xlink:href$)/i);
        if (attr === 'style') expectSelfContainedCss(raw);
        if (attr !== 'href' && attr !== 'src' && attr !== 'poster') continue;
        const value = raw.trim();
        const context = `${name}: <${tag.name}> ${attr}="${value}"`;
        if (tag.name === 'a' && attr === 'href' && /^https:\/\//i.test(value)) continue;
        expect(value, context).not.toMatch(/^(?:\/|[a-z][\w+.-]*:)|\\/i);
        const target = new URL(value, page);
        expect(target.href.startsWith(site.href), context).toBe(true);
        const fragment = target.hash.slice(1);
        target.hash = '';
        target.search = '';
        expect(existsSync(target) && statSync(target).isFile(), context).toBe(true);
        if (fragment) {
          const destination = target.href === page.href ? markup : tags(readFileSync(target, 'utf8'));
          const id = decodeURIComponent(fragment);
          expect(destination.some(({ name, attrs }) => attrs.get('id') === id ||
            (name === 'a' && attrs.get('name') === id)), context).toBe(true);
        }
        if (tag.name === 'link' && tag.attrs.get('rel')?.toLowerCase().split(/\s+/).includes('stylesheet')) {
          expectSelfContainedCss(readFileSync(target, 'utf8'));
        }
      }
    }
  });

  for (const name of ['report-2026-12-21.html', 'night-2026-12-21.log']) {
    const original = new URL(`../runs/${name}`, import.meta.url);
    it.skipIf(!existsSync(original))(`ships an exact copy of ${name}`, () => {
      const copy = new URL(`official/${name}`, site);
      expect(readFileSync(copy).equals(readFileSync(original))).toBe(true);
    });
  }
});
