import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

const site = new URL('../site/', import.meta.url);
const newspaper = 'official/report-2026-12-21-newspaper.html';
const pages = [...readdirSync(site).filter((name) => name.endsWith('.html')), newspaper];

// Scan the authored static markup, ignoring comments and keeping quoted attribute values intact.
function tags(html: string) {
  return Array.from(html.matchAll(/<!--[\s\S]*?-->|<([a-z][\w:-]*)((?:"[^"]*"|'[^']*'|[^'"<>])*)>/gi)).flatMap((match) => {
    const [tag, name, raw = ''] = match;
    if (!name) return [];
    const attributes = Array.from(raw.matchAll(/([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g),
      ([, key = '', double, single, bare]): [string, string] => [key.toLowerCase(), double ?? single ?? bare ?? '']);
    return [{ name: name.toLowerCase(), attrs: new Map(attributes), attributeCount: attributes.length, end: match.index + tag.length }];
  });
}

function expectNoWindowsPath(text: string) {
  expect(text).not.toMatch(/\b[a-z]:[\\/]|\\\\[\w.?-]/i);
}

function expectPageScripts(name: string, html: string, markup = tags(html)) {
  const scripts = markup.filter((tag) => tag.name === 'script');
  expect(scripts.length, name).toBeLessThanOrEqual(name === 'index.html' ? 1 : 0);
  for (const { attrs, attributeCount, end } of scripts) {
    expect(attrs.get('src'), name).toBe('press.js');
    expect(attributeCount, name).toBe(attrs.size);
    expect([...attrs.keys()].every((attr) => attr === 'src' || attr === 'defer'), name).toBe(true);
    expect(html.slice(end), name).toMatch(/^\s*<\/script\s*>/i);
  }
}

function expectLocalScript(script: string) {
  expectNoWindowsPath(script);
  expect(script).not.toMatch(/https?:|\b(?:fetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon|importScripts|eval|innerHTML|localStorage|sessionStorage)\b/i);
  expect(script).not.toMatch(/\bimport\s*\(|\bnew\s+Function\b|\bdocument\s*\.\s*(?:write|cookie)\b/);
  // A protocol-relative address can appear in a string, but // also starts a comment.
  const stringsOrComments = /\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`/g;
  for (const [token] of script.matchAll(stringsOrComments)) {
    if (!token.startsWith('/')) expect(token.slice(1, -1)).not.toMatch(/\/{2,}[^\s/]/);
  }
}

function expectCssPicture(value: string, stylesheet: URL) {
  const context = `${stylesheet.href}: url(${value})`;
  expect(value, context).not.toMatch(/^(?:\/|[a-z][\w+.-]*:)|\/\/|[\\?#\r\n\t]/i);
  expect(value, context).toMatch(/\.(?:webp|png)$/);
  const target = new URL(value, stylesheet);
  expect(target.href.startsWith(site.href), context).toBe(true);
  expect(existsSync(target) && statSync(target).isFile(), context).toBe(true);
  const realSite = pathToFileURL(realpathSync(site));
  expect(pathToFileURL(realpathSync(target)).href.startsWith(`${realSite.href}/`), context).toBe(true);
}

function expectSelfContainedCss(css: string, stylesheet?: URL) {
  expectNoWindowsPath(css);
  expect(css).not.toMatch(/@(?:import|font-face)\b/i);
  for (const url of css.matchAll(/\burl\s*\(/gi)) {
    if (!stylesheet) throw new Error('Inline CSS must not contain url(...)');
    const argument = /^\s*(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s"'()]+))\s*\)/.exec(css.slice(url.index + url[0].length));
    expect(argument, stylesheet.href).not.toBeNull();
    expectCssPicture(argument?.[1] ?? argument?.[2] ?? argument?.[3] ?? '', stylesheet);
  }
}

describe('static site', () => {
  it.each(pages)('%s has valid local links and no outside assets or scripts', (name) => {
    const page = new URL(name, site);
    const html = readFileSync(page, 'utf8');
    const markup = tags(html);
    expectNoWindowsPath(html);
    expectPageScripts(name, html, markup);

    const styles = markup.filter((tag) => tag.name === 'style');
    if (name === newspaper) {
      const blocks = Array.from(html.replace(/<!--[\s\S]*?-->/g, '').matchAll(/<style\b(?:"[^"]*"|'[^']*'|[^'"<>])*>([\s\S]*?)<\/style\s*>/gi));
      expect(blocks).toHaveLength(styles.length);
      for (const [, css = ''] of blocks) expectSelfContainedCss(css);
    } else {
      expect(styles).toHaveLength(0);
    }

    for (const tag of markup) {
      expect(['base', 'iframe', 'embed', 'object']).not.toContain(tag.name);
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
          expectSelfContainedCss(readFileSync(target, 'utf8'), target);
        }
      }
    }
  });

  it('keeps every stylesheet local', () => {
    for (const file of readdirSync(site, { recursive: true, withFileTypes: true })) {
      if ((file.isFile() || file.isSymbolicLink()) && file.name.endsWith('.css')) {
        const stylesheet = pathToFileURL(join(file.parentPath, file.name));
        expectSelfContainedCss(readFileSync(stylesheet, 'utf8'), stylesheet);
      }
    }
  });

  const pressScript = new URL('press.js', site);
  it.skipIf(!existsSync(pressScript))('keeps press.js self-contained', () => {
    expectLocalScript(readFileSync(pressScript, 'utf8'));
  });

  it('only permits one empty local press script on the index page', () => {
    const allowed = '<script src="press.js" defer></script>';
    expect(() => { expectPageScripts('index.html', allowed); }).not.toThrow();
    expect(() => { expectPageScripts('index.html', '<script src="press.js">\n</script>'); }).not.toThrow();
    expect(() => { expectPageScripts('index.html', '<script src="https://outside.example/press.js"></script>'); }).toThrow();
    expect(() => { expectPageScripts('index.html', '<script>run()</script>'); }).toThrow();
    expect(() => { expectPageScripts('index.html', '<script src="press.js">run()</script>'); }).toThrow();
    expect(() => { expectPageScripts('index.html', '<script src="press.js"><!--run()--></script>'); }).toThrow();
    expect(() => { expectPageScripts('index.html', '<script src="./press.js"></script>'); }).toThrow();
    expect(() => { expectPageScripts('index.html', `${allowed}${allowed}`); }).toThrow();
    expect(() => { expectPageScripts(newspaper, allowed); }).toThrow();
    expect(() => { expectPageScripts('index.html', '<script src="press.js" type="module"></script>'); }).toThrow();
  });

  it('only permits existing local pictures in stylesheet URLs', () => {
    const stylesheet = new URL('style.css', site);
    const css = (url: string) => `.picture { background: url(${url}); }`;
    for (const picture of ['report-top.png', '"report-top.png"', "'report-top.png'"]) {
      expect(() => { expectSelfContainedCss(css(picture), stylesheet); }).not.toThrow();
    }
    for (const picture of ['"https://outside.example/image.png"', '//outside.example/image.png',
      "'data:image/png;base64,AAAA'", '/report-top.png', '.\\report-top.png', 'style.css',
      'missing.webp', '../site-outside/report-top.png']) {
      expect(() => { expectSelfContainedCss(css(picture), stylesheet); }, picture).toThrow();
    }
    expect(() => { expectSelfContainedCss(css('report-top.png')); }).toThrow();
    expect(() => { expectSelfContainedCss('@import "local.css";', stylesheet); }).toThrow();
    expect(() => { expectSelfContainedCss('@font-face {}', stylesheet); }).toThrow();
  });

  it('rejects loading and sending from the press script without forbidding comments', () => {
    expect(() => { expectLocalScript('// Update the headline\nconst headline = "Press";'); }).not.toThrow();
    for (const script of [
      'fetch("local.json");', 'new XMLHttpRequest();', 'new WebSocket(url);', 'new EventSource(url);',
      'navigator.sendBeacon(url);', 'import ("./other.js");', 'importScripts("other.js");', 'eval(code);',
      'new Function(code);', 'document.write(html);', 'el.innerHTML = html;', 'document.cookie = value;',
      'localStorage.clear();', 'sessionStorage.clear();', 'const path = "C:/Users/name";',
      'const url = "http://outside.example";', 'const url = "https://outside.example";',
      'const url = "//outside.example/image.png";',
    ]) expect(() => { expectLocalScript(script); }, script).toThrow();
  });

  for (const name of ['report-2026-12-21.html', 'night-2026-12-21.log']) {
    const original = new URL(`../runs/${name}`, import.meta.url);
    it.skipIf(!existsSync(original))(`ships an exact copy of ${name}`, () => {
      const copy = new URL(`official/${name}`, site);
      expect(readFileSync(copy).equals(readFileSync(original))).toBe(true);
    });
  }
});
