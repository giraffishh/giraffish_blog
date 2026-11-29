import MarkdownIt from 'markdown-it';
import math from '@traptitech/markdown-it-katex';
import katex from 'katex';
import { fluidTags } from './fluid.js';
import { highlightCode } from './code-highlight.js';

const mathOptions = {throwOnError:false, trust:false, strict:false, maxExpand:1000, maxSize:20};

// Register before Markdown's escape rule so TeX delimiters survive tokenization.
function texDelimiters(md) {
  const closingAt = (source, close, from) => {
    for (let at = source.indexOf(close, from); at >= 0; at = source.indexOf(close, at + 2)) {
      let slashes = 0;
      for (let i = at - 1; i >= 0 && source[i] === '\\'; i--) slashes++;
      if (slashes % 2 === 0) return at;
    }
    return -1;
  };
  md.inline.ruler.before('escape', 'tex_math', (state, silent) => {
    const open = state.src.slice(state.pos, state.pos + 2);
    if (open !== '\\(' && open !== '\\[' && open !== '$$') return false;
    const close = open === '$$' ? '$$' : open === '\\(' ? '\\)' : '\\]';
    const end = closingAt(state.src, close, state.pos + 2);
    if (end < 0 || end >= state.posMax) return false;
    if (!silent) {
      const token = state.push(open === '\\(' ? 'math_inline' : 'tex_display', 'math', 0);
      token.content = state.src.slice(state.pos + 2, end);
      token.markup = open;
    }
    state.pos = end + 2;
    return true;
  });
  md.renderer.rules.tex_display = (tokens, index) => katex.renderToString(tokens[index].content, {...mathOptions, displayMode:true});
  md.block.ruler.at('math_block', (state, start, end, silent) => {
    const from = state.bMarks[start] + state.tShift[start];
    const open = state.src.slice(from, from + 2);
    if (state.sCount[start] - state.blkIndent >= 4 || (open !== '$$' && open !== '\\[')) return false;
    const delimiter = open === '$$' ? '$$' : '\\]';
    const lines = [];
    let last = start;
    for (; last < end; last++) {
      if (last > start && !state.isEmpty(last) && state.sCount[last] < state.blkIndent) return false;
      const line = state.src.slice(state.bMarks[last] + state.tShift[last] + (last === start ? 2 : 0), state.eMarks[last]);
      const close = closingAt(line, delimiter, 0);
      if (close >= 0) {
        if (line.slice(close + 2).trim()) return false;
        lines.push(line.slice(0, close));
        break;
      }
      lines.push(line);
    }
    if (last === end) return false;
    if (silent) return true;
    const token = state.push('math_block', 'math', 0);
    token.block = true;
    token.content = lines.join('\n');
    token.markup = open;
    token.map = [start, last + 1];
    state.line = last + 1;
    return true;
  }, {alt:['paragraph', 'reference', 'blockquote', 'list']});
}

// markdown-it omits empty rows at quote boundaries. Recover the uncovered
// source lines without changing the Markdown or touching the contents of a fence.
function quoteBlankLines(md) {
  md.core.ruler.after('block', 'quote_blank_lines', state => {
    if (!state.tokens.some(token => token.type === 'blockquote_open')) return;
    const lines = state.src.split('\n'), output = [], quotes = [];
    let blockStart = 0;
    function fillGap(quote, end) {
      for (let line = quote.next; line < end; line++) {
        if (!/^[\t ]*(?:>[\t ]*)+$/.test(lines[line])) continue;
        const blank = new state.Token('quote_blank', 'div', 0);
        blank.block = true;
        blank.level = quote.level + 1;
        blank.map = [line, line + 1];
        blank.attrSet('class', 'studio-quote-blank');
        blank.attrSet('aria-hidden', 'true');
        blank.attrSet('data-quote-row', String(line - blockStart));
        output.push(blank);
      }
    }
    for (const token of state.tokens) {
      if (token.level === 0 && token.map) blockStart = token.map[0];
      const quote = quotes.at(-1);
      if (token.type === 'blockquote_close') {
        fillGap(quote, quote.end);
        quotes.pop();
      } else if (quote && token.level === quote.level + 1 && token.map) {
        fillGap(quote, token.map[0]);
        quote.next = token.map[1];
      }
      output.push(token);
      if (token.type === 'blockquote_open') {
        quotes.push({level:token.level, next:token.map[0], end:token.map[1]});
      }
    }
    state.tokens = output;
  });
  md.renderer.rules.quote_blank = (tokens, i, options, env, renderer) =>
    '<div' + renderer.renderAttrs(tokens[i]) + '><br></div>\n';
}

export const markdown = new MarkdownIt({
  html: true,
  highlight: highlightCode,
  linkify: true,
  breaks: true,
  typographer: true,
  quotes: '“”‘’'
}).use(math, {...mathOptions}).use(texDelimiters).use(fluidTags).use(quoteBlankLines);
function parseDocument(text) {
  const env = {};
  return {
    tokens: markdown.parse(text, env),
    env
  };
}
export function inspectDocument(text, tokens = markdown.parse(text, {})) {
  const headings = [];
  const images = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.type === 'fluid_block') {
      const nested = inspectDocument(token.content);
      headings.push(...nested.headings.map(h => ({
        ...h,
        line: h.line + token.meta.contentLine
      })));
      images.push(...nested.images.map(image => ({
        ...image,
        line: image.line + token.meta.contentLine
      })));
    }
    if (token.type === 'heading_open' && tokens[i + 1].content.trim()) {
      headings.push({
        level: Number(token.tag[1]),
        text: tokens[i + 1].content,
        line: token.map[0] + 1
      });
    }
    const visit = (children, line) => {
      for (const child of children || []) {
        if (child.type === 'image') images.push({
          url: child.attrGet('src'),
          alt: child.content,
          line
        });
        visit(child.children, line);
      }
    };
    visit(token.children, (token.map?.[0] ?? 0) + 1);
    if (token.type === 'html_block' || token.type === 'inline') {
      for (const match of token.content.matchAll(/<img\b[^>]*\bsrc\s*=\s*(["'])(.*?)\1[^>]*>/gi)) {
        images.push({
          url: match[2],
          alt: 'HTML 图片',
          line: (token.map?.[0] ?? 0) + 1
        });
      }
    }
  }
  return {
    headings,
    images: [...new Map(images.map(image => [image.url, image])).values()]
  };
}
// Compare renderer inputs after Markdown has resolved nesting and links.
// Inline containers render their children; math renderers ignore delimiter style.
function renderingKey(tokens) {
  function describe(token) {
    const math = ['math_inline', 'math_block', 'tex_display'].includes(token.type);
    const content = token.type === 'inline' ? null : token.content;
    return [token.type, token.tag, token.nesting, token.hidden, token.block,
      token.attrs, token.info, token.meta, math ? null : token.markup,
      token.type === 'math_inline' ? content.trim() : content, token.children?.map(describe)];
  }
  return JSON.stringify(tokens.map(describe));
}

export function renderBlocks(text, parsed = parseDocument(text), render = markdown.renderer.render.bind(markdown.renderer)) {
  // CodeMirror and markdown-it normalize line endings. Widget offsets must use
  // that same coordinate system, even when the opened file retains CRLF on disk.
  text = text.replace(/\r\n?/g, '\n');
  const {
    tokens,
    env
  } = parsed;
  // Stylesheet declarations can be separated from their HTML by blank lines.
  // Repeat them only for raw HTML blocks; the view scopes them in a shadow root.
  const htmlStyles = [...new Set(tokens.filter(token => token.type === 'html_block')
    .flatMap(token => token.content.match(/<link\b[^>]*>|<style\b[^>]*>[\s\S]*?<\/style\s*>/gi) || []))].join('\n');
  const offsets = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') offsets.push(i + 1);
  const result = [];
  for (let i = 0; i < tokens.length;) {
    const first = tokens[i];
    if (!first.map || first.level !== 0 || first.nesting < 0) {
      i++;
      continue;
    }
    const start = i;
    const from = offsets[first.map[0]];
    let endLine = first.map[1];
    const stack = [];
    do {
      const token = tokens[i];
      if (token.map) endLine = Math.max(endLine, token.map[1]);
      if (token.type === 'heading_open') {
        const heading = tokens[i + 1]?.content || '';
        token.attrSet('id', heading.toLowerCase().trim().replace(/[^\p{L}\p{N}_-]+/gu, '-'));
      }
      if (token.type === 'html_block') {
        for (const match of token.content.matchAll(/<(\/?)(details|div|section|article|figure|table)\b[^>]*>/gi)) {
          const tag = match[2].toLowerCase();
          if (!match[1]) stack.push(tag);else {
            const at = stack.lastIndexOf(tag);
            if (at >= 0) stack.splice(at);
          }
        }
      }
      i++;
    } while (i < tokens.length && (stack.length || tokens[i - 1].nesting === 1 || tokens[i - 1].level > 0));
    let to = offsets[endLine] ?? text.length;
    if (text[to - 1] === '\n') to--;
    if (text[to - 1] === '\r') to--;
    if (to <= from) continue;
    const rendered = render(tokens.slice(start, i), markdown.options, env);
    const html = first.type === 'html_block' && htmlStyles ? `${htmlStyles}\n${rendered}` : rendered;
    const heading = first.type === 'heading_open';
    const image = html.includes('<img');
    const lines = endLine - first.map[0];
    const height = heading ? 64 : image ? 240 : Math.max(40, Math.min(1800, Math.max(lines, Math.ceil((to - from) / 65)) * 25));
    result.push({
      from,
      to,
      line: first.map[0] + 1,
      html,
      height
    });
  }
  const complete = [];
  let cursor = 0;
  for (const block of [...result, {
    from: text.length,
    to: text.length
  }]) {
    if (block.from > cursor && text.slice(cursor, block.from).trim()) {
      const html = markdown.render(text.slice(cursor, block.from), env);
      complete.push({
        from: cursor,
        to: block.from,
        line: text.slice(0, cursor).split('\n').length,
        html,
        height: html.trim() ? 40 : 0
      });
    }
    if (block.html !== undefined) complete.push(block);
    cursor = block.to;
  }
  return complete;
}

// One document per worker: mode changes reuse parsing and rendering without
// retaining a history of large articles. An edit replaces the cached document.
export class DocumentAnalysis {
  analyze(text, preview = true, formatting = false) {
    if (text !== this.text) {
      const parsed = parseDocument(text);
      const info = inspectDocument(text, parsed.tokens);
      this.text = text;
      this.parsed = parsed;
      this.info = info;
      this.blocks = null;
    }
    if (preview && this.blocks === null) {
      const previous = this.renderedGroups;
      const groups = new Map();
      this.blocks = renderBlocks(text, this.parsed, (tokens, options, env) => {
        const line = tokens[0].map[0];
        const prior = formatting && previous?.get(line);
        // Fluid containers parse nested markup against the current reference environment.
        const reusable = prior && !tokens.some(token => token.type === 'fluid_block')
          && renderingKey(prior.tokens) === renderingKey(tokens);
        const html = reusable ? prior.html : markdown.renderer.render(tokens, options, env);
        groups.set(line, {tokens, html});
        return html;
      });
      this.renderedGroups = groups;
    }
    return {
      blocks: preview ? this.blocks : undefined,
      ...this.info
    };
  }
}
