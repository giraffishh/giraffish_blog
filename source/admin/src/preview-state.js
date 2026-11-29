import {ChangeSet, countColumn, EditorSelection, EditorState, Prec, StateEffect, StateField} from '@codemirror/state';
import {Decoration, EditorView, ViewPlugin, WidgetType} from '@codemirror/view';
import {ensureSyntaxTree, syntaxTree} from '@codemirror/language';
import {isolateHistory} from '@codemirror/commands';
import {searchPanelOpen} from '@codemirror/search';
import {editsBeforeFormulaFormatting} from './formula-formatter.js';
import {checkboxOptions} from './fluid.js';
import {populateRendered} from './rendered-document.js';
import {previewLayout} from './preview-layout.js';
import {continuationIndent} from './markdown-indent.js';

export const renderedBlocks = StateEffect.define();
export const renderMode = StateEffect.define();
export const editingBlock = StateEffect.define();
export const revealForNavigation = StateEffect.define();
export const previewPointer = StateEffect.define();
const writingParagraph = StateEffect.define();

// A preview-only row has a source insertion point but owns no Markdown until typed into.
class WritingRow extends WidgetType {
  constructor(presentation = {}) {
    super();
    this.presentation = presentation;
  }
  eq(other) {
    return this.presentation.className === other.presentation.className &&
      this.presentation.style === other.presentation.style && this.presentation.prefix === other.presentation.prefix;
  }
  ignoreEvent(event) { return event.type !== 'mousedown'; }
  toDOM() {
    const row = document.createElement('div');
    row.className = 'studio-writing-row ' + (this.presentation.className || '');
    if (this.presentation.style) row.style.cssText = this.presentation.style;
    row.textContent = this.presentation.prefix || '';
    const caret = document.createElement('span');
    caret.className = 'studio-writing-text';
    caret.textContent = '\u200b';
    row.append(caret);
    row.setAttribute('aria-hidden', 'true');
    return row;
  }
}
const writingRow = new WritingRow();

// CodeMirror's normal scroll target is the source insertion point. When a
// virtual row is visible, scroll to its text baseline just as for a real caret.
const scrollWritingRow = EditorView.scrollHandler.of((view, range, options) => {
  const paragraph = view.state.field(livePreview).paragraph;
  if (!paragraph?.active || !paragraph.side || paragraph.clickedEnd || !range.empty || range.head !== paragraph.pos || options.y !== 'nearest') return false;
  const row = view.contentDOM.querySelector('.studio-writing-row');
  if (!row) return false;
  const text = row.ownerDocument.createRange();
  text.selectNodeContents(row.querySelector('.studio-writing-text'));
  const caret = text.getBoundingClientRect(), pane = view.scrollDOM.getBoundingClientRect();
  const margin = Math.max(0, ...view.state.facet(EditorView.scrollMargins).map(get => get(view)?.bottom || 0));
  const down = caret.bottom + margin + options.yMargin - pane.bottom;
  const up = caret.top - options.yMargin - pane.top;
  if (down > 0) view.scrollDOM.scrollTop += down;
  else if (up < 0) view.scrollDOM.scrollTop += up;
  return true;
});

export function activeParagraph(state) {
  const paragraph = state.field(livePreview,false)?.paragraph;
  return paragraph?.active ? paragraph : null;
}

export function activateParagraph(view) {
  const paragraph = view.state.field(livePreview).paragraph;
  if (!paragraph) return false;
  view.dispatch({selection:{anchor:paragraph.pos},
    effects:[editingBlock.of(true),previewPointer.of({active:false,edit:true}),
      writingParagraph.of({...paragraph,active:true})],scrollIntoView:true,userEvent:'select'});
  return true;
}

export function cancelParagraph(view) {
  const paragraph = activeParagraph(view.state);
  if (!paragraph || view.composing) return false;
  view.dispatch({selection:{anchor:paragraph.origin}, effects:writingParagraph.of(null)});
  return true;
}

function missingSeparator(left, right, count = 2) {
  if (!left || !right) return '';
  const breaks = (left.match(/\n*$/)[0].length + right.match(/^\n*/)[0].length);
  return '\n'.repeat(Math.max(0,count - breaks));
}

export function prepareParagraph(view, origin, side, scrollIntoView = false, soft = false) {
  const {state} = view, preview = state.field(livePreview);
  const line = state.doc.lineAt(origin);
  const layout = previewLayout(state,preview.blocks);
  let pos = side < 0 ? line.from : line.to;
  if (!soft) {
    if (!line.text.trim() && layout.rows.has(line.from)) side = 0;
    else for (let n=line.number+side;n>=1 && n<=state.doc.lines;n+=side) {
      const row = state.doc.line(n);
      if (row.text.trim()) break;
      if (layout.rows.get(row.from) === 'paragraph') { pos=row.from; side=0; break; }
    }
    if (side > 0 && !state.sliceDoc(line.to).trim()) pos = state.doc.length;
  }
  const current = preview.paragraph;
  if (current && !current.continuation && current.pos === pos && current.side === side && current.soft === soft) return activateParagraph(view);
  view.dispatch({
    selection:{anchor:pos},scrollIntoView,
    effects:[editingBlock.of(true),previewPointer.of({active:false,edit:true}),
      writingParagraph.of({pos,origin,side,soft,active:true,
        clickedEnd:!scrollIntoView && pos === state.doc.length && side > 0})]
  });
}

// Keep a proposed Markdown newline separate from the document. Its prefix,
// numbering changes and container exits are committed with the first input.
export function prepareContinuation(view, transaction, soft = false, side = 1) {
  const {state} = view, pending = activeParagraph(state);
  const original = pending?.continuation;
  if (original) side = pending.side;
  const origin = pending?.origin ?? state.selection.main.head;
  if (!original && side < 0) {
    // Native newline commands move the caret with the old text. A new row
    // above that text must instead keep its own empty, editable prefix.
    const line = state.doc.lineAt(origin);
    const row = transaction.newDoc.lineAt(transaction.changes.mapPos(line.from,-1));
    const prefix = state.sliceDoc(line.from,origin).replace(/>(?![ \t])/g,'> ');
    const caret = transaction.state.update({changes:{from:row.from,to:row.to,insert:prefix},
      selection:{anchor:row.from+prefix.length}});
    transaction = state.update({changes:transaction.changes.compose(caret.changes),selection:caret.newSelection});
  }
  const changes = original ? original.changes.compose(transaction.changes) : transaction.changes;
  const next = transaction.state, head = next.selection.main.head;
  const line = next.doc.lineAt(head);
  const prefix = next.sliceDoc(line.from,head);
  if (!prefix.trim() && !soft) {
    const indent = continuationIndent(next,syntaxTree(next),head);
    if (!indent || countColumn(prefix,4) < countColumn(indent,4)) return prepareParagraph(view,origin,side,true);
  }
  const block = blockAt(state.field(livePreview).blocks,origin);
  let node = syntaxTree(state).resolveInner(origin,-1);
  while (node.parent && !node.parent.type.isTop) node = node.parent;
  const paragraph = {pos:side < 0 ? state.doc.lineAt(origin).from : origin,origin,side,active:true,soft,
    continuation:{changes,state:next,head,prefix,keepOpen:block?.from ?? state.doc.lineAt(node.from).from}};
  view.dispatch({selection:{anchor:paragraph.pos},effects:[
    editingBlock.of(true),previewPointer.of({active:false,edit:true}),writingParagraph.of(paragraph)
  ],scrollIntoView:true});
  return true;
}

// Formatting commands need the proposed container as their real context.
// Commit that command and the pending newline as one undoable source edit.
export function commitContinuation(state, transaction) {
  const continuation = activeParagraph(state).continuation;
  return {changes:continuation.changes.compose(transaction.changes),selection:transaction.newSelection,
    effects:[...transaction.effects,writingParagraph.of(null)]};
}

// The Markdown document changes only when text is entered. Repeated Enter,
// navigation, focus and selection affect only the provisional writing position.
const fillParagraph = Prec.lowest(EditorState.transactionFilter.of(tr => {
  if (!tr.docChanged || tr.isUserEvent('undo') || tr.isUserEvent('redo') || tr.isUserEvent('delete') ||
      tr.effects.some(effect=>effect.is(writingParagraph) && !effect.value)) return tr;
  const state = tr.startState, preview = state.field(livePreview);
  if (!preview.enabled || state.selection.ranges.length !== 1 || !state.selection.main.empty) return tr;
  const paragraph = activeParagraph(state);
  const pos = paragraph?.pos ?? state.selection.main.head;
  const line = state.doc.lineAt(pos);
  if (!paragraph && (line.text.trim() || previewLayout(state,preview.blocks).rows.get(line.from) !== 'paragraph')) return tr;
  let end;
  tr.changes.iterChanges((from,to,start,finish) => {
    if (from === pos && to === pos && finish > start) end = finish;
  });
  if (end == null || tr.isUserEvent('input.formula')) return tr;
  const doc = tr.newDoc;
  let start = tr.changes.mapPos(pos,-1);
  if (!paragraph) {
    start = doc.lineAt(start).from;
    end = doc.lineAt(end).to;
  }
  const input = doc.sliceString(start,end);
  if (!input.trim() && !paragraph) return tr;
  if (paragraph?.continuation) {
    const planned = paragraph.continuation;
    const insert = ChangeSet.of({from:planned.head,insert:input},planned.state.doc.length);
    const changes = tr.changes.invert(state.doc).compose(planned.changes).compose(insert);
    const ranges = tr.newSelection.ranges.map(range =>
      EditorSelection.range(planned.head + range.anchor - start,planned.head + range.head - start));
    return [tr,{changes,selection:EditorSelection.create(ranges,tr.newSelection.mainIndex),
      sequential:true,annotations:isolateHistory.of('before')}];
  }
  const before = doc.sliceString(Math.max(0,start-2),start);
  const after = doc.sliceString(end,Math.min(doc.length,end+2));
  const prefix = missingSeparator(before,input,paragraph?.soft ? 1 : 2);
  const suffix = missingSeparator(input,after);
  if (!prefix && !suffix) return tr;
  const changes = ChangeSet.of([{from:start,insert:prefix},{from:end,insert:suffix}],doc.length);
  const ranges = tr.newSelection.ranges.map(range => {
    const map = p => changes.mapPos(p,p === start ? 1 : -1);
    return EditorSelection.range(map(range.anchor),map(range.head));
  });
  return [tr,{changes,selection:EditorSelection.create(ranges,tr.newSelection.mainIndex),
    sequential:true,annotations:isolateHistory.of('before')}];
}));


// Heading presentation follows the Markdown, not a transient clicked DOM node.
export function headingOnLine(line) {
  const marker = line.text.match(/^( {0,3})(#{1,6})([ \t]+|$)/);
  if (!marker) return null;
  const contentFrom = line.from + marker[0].length;
  const body = line.text.slice(marker[0].length);
  const suffix = body.match(/(?:^|[ \t]+)#+[ \t]*$/)?.[0] || '';
  return {
    level: marker[2].length, from: line.from, to: line.to,
    markerEnd: contentFrom - marker[3].length, contentFrom, contentTo: line.to - suffix.length
  };
}

export function previewHeading(state, block) {
  if (!block.dirty && !/^<h[1-6]\b/.test(block.html)) return null;
  return headingOnLine(state.doc.lineAt(block.from));
}

function decorateHeading(ranges, heading) {
  ranges.push(Decoration.line({attributes:{
    class:'studio-preview-heading', 'data-heading-level':String(heading.level)
  }}).range(heading.from));
  // Only the hashes hang in the gutter. Keep the editable end of the empty
  // heading in normal text flow so the browser can anchor IME composition there.
  ranges.push(Decoration.mark({class:'studio-heading-syntax'}).range(heading.from, heading.markerEnd));
  if (heading.markerEnd < heading.contentFrom) {
    ranges.push(Decoration.mark({class:'studio-heading-gap'}).range(heading.markerEnd, heading.contentFrom));
  }
}

export function parsedHeading(tree, line) {
  const heading = headingOnLine(line);
  if (!heading) return null;
  for (let node = tree.resolveInner(heading.markerEnd, -1); node; node = node.parent) {
    if (node.name === 'ATXHeading' + heading.level) return heading;
  }
  return null;
}

export function blockAt(blocks,position) {
  let low=0,high=blocks.length;
  while(low<high) {const mid=(low+high)>>>1;if(blocks[mid].from<=position) low=mid+1;else high=mid;}
  const block=blocks[low-1];
  return block && position<=block.to ? block : null;
}
// If the viewport starts inside a block, its topmost source line may disappear
// when that block folds. Keep the same fraction of the whole block above the viewport.
const blockScrollAnchors = new WeakMap();
export function previewScrollSnapshot(view) {
  const preview = view.state.field(livePreview);
  if (!preview.enabled) return view.scrollSnapshot();
  const top = view.scrollDOM.getBoundingClientRect().top - view.documentTop;
  const line = view.lineBlockAtHeight(Math.max(0, top));
  const block = blockAt(preview.blocks, line.from);
  if (!block) return view.scrollSnapshot();
  const start = view.lineBlockAt(block.from).top;
  const height = view.lineBlockAt(block.to).bottom - start;
  if (!height || top < start || top >= start + height) return view.scrollSnapshot();
  const anchor = EditorSelection.cursor(block.from);
  blockScrollAnchors.set(anchor, {doc:view.state.doc, to:block.to, fraction:(top - start) / height,
    origin:view.scrollDOM.scrollTop - top / view.scaleY});
  return EditorView.scrollIntoView(anchor, {y:'start'});
}
const restoreBlockScroll = EditorView.scrollHandler.of((view, range) => {
  const anchor = blockScrollAnchors.get(range);
  if (!anchor) return false;
  if (view.state.doc !== anchor.doc) return true;
  const start = view.lineBlockAt(range.head).top;
  const height = view.lineBlockAt(anchor.to).bottom - start;
  view.scrollDOM.scrollTop = anchor.origin + (start + height * anchor.fraction) / view.scaleY;
  return true;
});

export function withinNode(tree, position, names) {
  for (let node = tree.resolveInner(position, -1); node; node = node.parent) {
    if (names.includes(node.name)) return true;
  }
  return false;
}

function touchesEndpoint(range, block) {
  return (range.anchor >= block.from && range.anchor <= block.to) ||
    (range.head >= block.from && range.head <= block.to);
}
// Identify the exact rendered occurrence, even when labels repeat or the same
// tag is shown as a code example. Refuse stale/ambiguous matches.
export function checkboxChange(state, block, tag, occurrence, count, checked) {
  if (!block || block.dirty || state.readOnly || !tag) return null;
  const match = /^(\{%\s*(?:cb|checkbox)\s+)([^\n]*?)(\s*%\})$/.exec(tag);
  if (!match) return null;
  const args = match[2].split(',');
  if (checkboxOptions(args.map(part => part.trim())).disabled) return null;
  const source = state.sliceDoc(block.from, block.to);
  const tree = ensureSyntaxTree(state, block.to, 50);
  if (!tree) return null;
  const matches = [];
  for (let at = source.indexOf(tag); at !== -1; at = source.indexOf(tag, at + tag.length)) {
    let start = at;
    while (start > 0 && source[start - 1] === '\\') start--;
    if ((at - start) % 2) continue;
    const position = block.from + at;
    if (!withinNode(tree, position + 1, ['InlineCode','FencedCode','CodeBlock','HTMLBlock','URL','Comment'])) matches.push(position);
  }
  if (matches.length !== count || matches[occurrence] == null) return null;
  const value = String(checked);
  let offset = match[1].length + args[0].length;
  let insert = ', ' + value;
  let length = 0;
  if (args.length > 1) {
    offset += 1 + args[1].match(/^\s*/)[0].length;
    insert = value;
    length = args[1].trim().length;
  }
  const from = matches[occurrence] + offset;
  return {changes:{from, to:from + length, insert}, tag:tag.slice(0,offset) + insert + tag.slice(offset + length)};
}

export function togglePreviewCheckbox(view, root, input, block) {
  const tag = input.dataset.fluidTag;
  const peers = Array.from(root.querySelectorAll('input[data-fluid-tag]')).filter(peer => peer.dataset.fluidTag === tag);
  const edit = checkboxChange(view.state, block, tag, peers.indexOf(input), peers.length, input.checked);
  if (!edit) {
    input.checked = !input.checked;
    return;
  }
  input.dataset.fluidTag = edit.tag;
  view.dispatch({changes:edit.changes, annotations:isolateHistory.of('full'), userEvent:'input.checkbox'});
}

export class MarkdownBlock extends WidgetType {
  constructor(block, spacing = '') {
    super();
    this.block = block;
    this.spacing = spacing;
  }
  eq(other) {
    return this.block.html === other.block.html && this.spacing === other.spacing;
  }
  get estimatedHeight() {
    return this.block.height;
  }
  toDOM(view) {
    const node = document.createElement('div');
    node.className = 'studio-rendered-block studio-rendered-editable studio-typography' + this.spacing;
    populateRendered(node, this.block.html, () => { if (view.dom.isConnected) view.requestMeasure(); }, {codeActions:true});
    node.addEventListener('change', event => {
      const input = event.target;
      if (!input.matches?.('input[data-fluid-tag]')) return;
      const block = blockAt(view.state.field(livePreview).blocks, view.posAtDOM(node));
      togglePreviewCheckbox(view, node, input, block);
    });
    node.addEventListener('toggle', () => view.requestMeasure(), true);
    node.addEventListener('click', event => {
      const href = event.composedPath()[0].closest?.('a')?.getAttribute('href');
      if (!href?.startsWith('#')) return;
      event.preventDefault();
      const id = href.slice(1);
      const block = view.state.field(livePreview).blocks.find(b => b.html.includes(`id="${id}"`));
      if (block) view.dispatch({
        effects: EditorView.scrollIntoView(block.from, {
          y: 'start'
        })
      });
    });
    return node;
  }
  ignoreEvent(event) {
    // CodeMirror owns selection/autoscroll; the custom style leaves widgets intact.
    return event.type !== 'mousedown' || event.target.matches?.('input[data-fluid-tag]');
  }
}
// Source rows and block margins are computed once per document. The only
// selection-dependent decorations switch a block between rendered and editable.
export function previewRowVisible(state, line) {
  return previewLayout(state,state.field(livePreview).blocks).rows.has(line.from);
}

function continuationPresentation(continuation) {
  const state = continuation.state, tree = syntaxTree(state);
  const line = state.doc.lineAt(continuation.head), classes = ['studio-writing-continuation'];
  const layout = previewLayout(state,state.field(livePreview).blocks);
  let prefix = continuation.prefix, style = '';
  const quote = quoteLineInfo(tree,line);
  if (quote) {
    classes.push('studio-quote-line');
    if (quote.outer.from >= line.from) classes.push('studio-quote-first');
    if (quote.outer.to <= line.to) classes.push('studio-quote-last');
    const previous = line.number > 1 ? quoteLineInfo(tree,state.doc.line(line.number - 1)) : null;
    style = quoteRowLayout(line,quote,previous).style;
    prefix = prefix.slice(quote.contentFrom - line.from);
  }
  if (layout.before.has(line.from)) classes.push('studio-compact-before');
  if (layout.after.has(line.from)) classes.push('studio-compact-after');
  if (layout.listEnds.has(line.from)) classes.push('studio-preview-paragraph');
  return {className:classes.join(' '),prefix,style};
}

function decorations(value, state) {
  if (!value.enabled) return Decoration.none;
  const layout = previewLayout(state,value.blocks), ranges = [];
  const paragraph = value.paragraph;
  const continuation = paragraph?.continuation;
  const virtualActive = paragraph?.active && paragraph.side;
  const softAfter = paragraph?.soft && paragraph.side > 0 ? state.doc.lineAt(paragraph.pos).from : null;
  const paragraphEnds = new Set([...layout.paragraphs.map(p=>p.to),...layout.listEnds]);
  if (continuation) {
    const plannedLayout = previewLayout(continuation.state,continuation.state.field(livePreview).blocks);
    const ends = new Set([...plannedLayout.paragraphs.map(p=>p.to),...plannedLayout.listEnds]);
    for (const pos of paragraphEnds) {
      const mapped = continuation.changes.mapPos(state.doc.lineAt(pos).to,-1);
      if (!ends.has(continuation.state.doc.lineAt(mapped).from)) paragraphEnds.delete(pos);
    }
  }
  const styledHeadings = new Set(), replaced = [];
  for (const pos of layout.before) ranges.push(Decoration.line({class:'studio-compact-before'}).range(pos));
  for (const pos of layout.after) ranges.push(Decoration.line({class:'studio-compact-after'}).range(pos));
  for (const [pos,kind] of layout.rows) {
    ranges.push(Decoration.line({class:'studio-preview-empty'}).range(pos));
    if (kind === 'paragraph') paragraphEnds.add(pos);
  }
  if (paragraph?.side) {
    const widget = continuation ? new WritingRow(continuationPresentation(continuation)) : writingRow;
    ranges.push(Decoration.widget({widget,block:true,side:paragraph.side}).range(paragraph.pos));
  }
  const revealed = new Set([...value.revealed,...value.pointerBlocks]);
  for (const block of value.blocks) {
    if (block.to <= block.from || block.to > state.doc.length) continue;
    const selected = !virtualActive && !value.pointerFrozen && state.selection.ranges.some(r =>
      value.editing && touchesEndpoint(r,block) ||
      value.searching && !r.empty && r.from <= block.to && r.to >= block.from);
    const heading = previewHeading(state,block);
    const emptyHeading = heading && heading.contentFrom === heading.contentTo;
    if (block.dirty || selected || revealed.has(block.from) || block.from === continuation?.keepOpen || emptyHeading) {
      if (heading) {
        decorateHeading(ranges,heading);
        styledHeadings.add(heading.from);
      }
      const measured = value.layout?.from === block.from && !block.dirty && value.layout.style;
      if (measured) ranges.push(Decoration.line({attributes:{style:measured}}).range(state.doc.lineAt(block.from).from));
      continue;
    }
    const lastRow = state.doc.lineAt(block.to).from;
    replaced.push(block);
    ranges.push(Decoration.replace({
      widget:new MarkdownBlock(block,
        (layout.before.has(block.from) ? ' studio-compact-before' : '') +
        (layout.after.has(lastRow) ? ' studio-compact-after' : '') +
        (lastRow === softAfter ? ' studio-soft-continuation' : '')),
      block:true,inclusive:false
    }).range(block.from,block.to));
  }
  paragraphEnds.delete(softAfter);
  for (const pos of paragraphEnds) {
    if (!blockAt(replaced,pos)) {
      ranges.push(Decoration.line({class:'studio-preview-paragraph'}).range(pos));
    }
  }
  // A typed heading is styled before the preview worker has returned its block.
  for (let node=layout.tree.topNode.firstChild;node;node=node.nextSibling) {
    if (!/^ATXHeading/.test(node.name)) continue;
    const line=state.doc.lineAt(node.from);
    if (styledHeadings.has(line.from) || blockAt(replaced,line.from)) continue;
    const heading=parsedHeading(layout.tree,line);
    if (heading) decorateHeading(ranges,heading);
  }
  return Decoration.set(ranges,true);
}
// Keep untouched block objects so their DOM-to-source text maps remain reusable.
function mapEditedBlocks(blocks, tr) {
  const content = tr.annotation(editsBeforeFormulaFormatting) ?? tr.changes;
  const markDirty = !content.empty && !tr.isUserEvent('input.checkbox');
  return blocks.map(block => {
    let touched = false, before = false, after = false;
    if (markDirty && content.touchesRange(block.from,block.to)) {
      content.iterChanges((start,end,_from,_to,insert) => {
        if (end < block.from || start > block.to) return;
        // A separate paragraph at a block edge does not edit that block.
        // Exclude it from the mapped range so the widget stays in place while
        // the parser analyzes the new paragraph (especially after formulas).
        const text = insert.toString();
        if (start === end && start === block.from && /\n[ \t]*\n[ \t]*$/.test(text)) before = true;
        else if (start === end && start === block.to && /^[ \t]*\n[ \t]*\n/.test(text)) after = true;
        else touched = true;
      });
    }
    const from = tr.changes.mapPos(block.from,before && !touched ? 1 : -1);
    const to = tr.changes.mapPos(block.to,after && !touched ? -1 : 1);
    if (from === block.from && to === block.to && (!touched || block.dirty)) return block;
    return {...block, from, to, dirty:Boolean(block.dirty || touched)};
  });
}

function updatePointer(next, previous, state, action) {
  if (action.active && !previous.pointerActive) {
    const replaced = new Set();
    previous.decorations.between(0, state.doc.length, (from, to, decoration) => {
      if (decoration.spec.widget instanceof MarkdownBlock) replaced.add(from);
    });
    next.pointerBlocks = previous.blocks.filter(block => !replaced.has(block.from)).map(block => block.from);
    next.pointerFrozen = true;
  }
  next.pointerActive = action.active;
  if (action.edit) {
    next.pointerFrozen = false;
    next.pointerBlocks = [];
    if ('layout' in action) next.layout = action.layout;
  }
}

const previewEffects = [renderedBlocks, renderMode, editingBlock, revealForNavigation, previewPointer, writingParagraph];
// Style the actual editable lines so selection, IME and undo stay in CodeMirror.
// QuoteMark nodes distinguish Markdown markers from literal ">" in fenced code.
const hiddenQuoteMark = Decoration.replace({});
export function quoteLineInfo(tree, line, marks) {
  let contentFrom = line.from, markerFrom, lastMarker;
  for (const match of line.text.matchAll(/ {0,3}>[ \t]?/gy)) {
    const marker = tree.resolve(line.from + match.index + match[0].indexOf('>'), 1);
    if (marker.name !== 'QuoteMark') break;
    const end = line.from + match.index + match[0].length;
    marks?.push(hiddenQuoteMark.range(contentFrom, end));
    markerFrom = contentFrom;
    contentFrom = end;
    lastMarker = marker;
  }
  // A lazy continuation can belong to the quote without an explicit marker.
  let node = contentFrom === line.to && lastMarker ? lastMarker : tree.resolve(contentFrom, 1);
  const chain = [];
  for (; node; node = node.parent) {
    if (node.name !== 'Blockquote') continue;
    chain.unshift(node);
  }
  return chain.length ? {contentFrom,markerFrom,depth:chain.length,chain,inner:chain.at(-1),outer:chain[0]} : null;
}

// Match nested blockquote padding and collapsed sibling margins. Each border
// starts and ends at its own container edge, including when several levels
// open or close on the same source row.
export function quoteRowLayout(line, quote, previous) {
  const starts = quote.chain.map(node=>node.from >= line.from);
  const ends = quote.chain.map(node=>node.to <= line.to);
  const startsNested = starts.some((start,i)=>i > 0 && start && !starts[i - 1]);
  const closesNested = previous?.outer.from === quote.outer.from &&
    previous.chain.some(node=>!quote.chain.some(current=>current.from === node.from));
  const gap = startsNested || closesNested ? 1 : 0;
  const positions = [], sizes = [], images = [];
  let opened = 0, closed = 0;
  const inset = (side,count,margin=0) =>
    'calc(var(--quote-' + side + ',0px) + ' + count + ' * var(--studio-quote-block-padding,6px) + ' + margin + 'em)';
  for (let i=0;i<quote.depth;i++) {
    const top = starts[i] ? inset('top',opened,gap) : '0px';
    const bottom = ends[i] ? inset('bottom',closed) : '0px';
    positions.push('calc(' + i + ' * var(--quote-indent)) ' + top);
    sizes.push('3px calc(100% - ' + top + ' - ' + bottom + ')');
    images.push('linear-gradient(#82a890,#82a890)');
    if (starts[i]) opened++;
    if (ends[i]) closed++;
  }
  return {
    opened,closed,gap,
    style:'--studio-quote-depth:' + quote.depth + ';--quote-opening:' + opened +
      ';--quote-closing:' + closed + ';--quote-gap:' + gap + 'em' +
      ';--quote-bar-positions:' + positions.join(',') + ';--quote-bar-sizes:' + sizes.join(',') +
      ';--quote-bar-images:' + images.join(',')
  };
}

// Only unmarked rows between separate blockquotes are editable as ordinary prose.
export function quoteGap(state, line) {
  if (line.text.trim()) return null;
  let first = line.number, last = first;
  while (first > 1 && !state.doc.line(first - 1).text.trim()) first--;
  while (last < state.doc.lines && !state.doc.line(last + 1).text.trim()) last++;
  if (first === 1 || last === state.doc.lines) return null;
  const tree = syntaxTree(state);
  const above = quoteLineInfo(tree, state.doc.line(first - 1));
  const below = quoteLineInfo(tree, state.doc.line(last + 1));
  return above && below && above.outer.from !== below.outer.from ? {first, last} : null;
}
export function editableQuotes(view) {
  const state = view.state, preview = state.field(livePreview);
  const lines = [], marks = [];
  if (preview.enabled) {
    const tree = syntaxTree(state);
    const continuation = preview.paragraph?.continuation;
    const geometryState = continuation?.state ?? state;
    const geometryTree = syntaxTree(geometryState);
    let lastLine = 0;
    for (const {from, to} of view.visibleRanges) {
      const first = state.doc.lineAt(from).number, last = state.doc.lineAt(to).number;
      const widgets = [];
      preview.decorations.between(from, to, (start, end, deco) => {
        if (deco.spec.widget instanceof MarkdownBlock) widgets.push({start,end});
      });
      let widget = 0;
      for (let n = Math.max(first, lastLine + 1); n <= last; n++) {
        const line = state.doc.line(n);
        while (widget < widgets.length && widgets[widget].end < line.from) widget++;
        if (widgets[widget]?.start <= line.to || !line.length) continue;
        const quote = quoteLineInfo(tree, line, marks);
        if (!quote) continue;
        const contentFrom = quote.contentFrom;
        const geometryLine = continuation ? geometryState.doc.lineAt(continuation.changes.mapPos(line.to,-1)) : line;
        const geometryQuote = continuation ? quoteLineInfo(geometryTree,geometryLine) ?? quote : quote;
        const {outer} = geometryQuote;
        const previous = geometryLine.number > 1 ? quoteLineInfo(geometryTree,geometryState.doc.line(geometryLine.number - 1)) : null;
        const geometry = quoteRowLayout(geometryLine,geometryQuote,previous);
        const classes = ['studio-quote-line'];
        if (outer.from >= geometryLine.from) classes.push('studio-quote-first');
        if (outer.to <= geometryLine.to) classes.push('studio-quote-last');
        lines.push(Decoration.line({attributes:{
          class:classes.join(' '), style:geometry.style,
          'data-quote-prefix':String(contentFrom - line.from)
        }}).range(line.from));
      }
      lastLine = last;
    }
  }
  return {lines:Decoration.set([...lines, ...marks], true), marks:Decoration.set(marks, true)};
}
const liveQuotes = ViewPlugin.fromClass(class {
  constructor(view) { this.quotes = editableQuotes(view); }
  update(update) {
    if (update.viewportChanged || update.docChanged ||
        update.startState.field(livePreview).decorations !== update.state.field(livePreview).decorations ||
        syntaxTree(update.startState) !== syntaxTree(update.state)) this.quotes = editableQuotes(update.view);
  }
}, {
  decorations:plugin => plugin.quotes.lines,
  provide:plugin => EditorView.atomicRanges.of(view => view.plugin(plugin)?.quotes.marks ?? Decoration.none)
});

export const livePreview = StateField.define({
  create() {
    return {
      enabled: false,
      paragraph: null,
      editing: false,
      searching: false,
      blocks: [],
      pendingBlocks: null,
      revealed: [],
      layout: null,
      pointerBlocks: [], pointerActive:false, pointerFrozen:false,
      decorations: Decoration.none
    };
  },
  update(value, tr) {
    const effects = tr.effects.filter(effect => previewEffects.some(type => effect.is(type)));
    const selectionChanged = !tr.startState.selection.eq(tr.state.selection);
    const searching = searchPanelOpen(tr.state);
    const searchChanged = searching !== value.searching;
    if (!tr.docChanged && !searchChanged) {
      // Once frozen, neither more selection events nor a finished parser job
      // should rebuild the widgets beneath the user's drag.
      if (value.pointerFrozen && effects.every(effect =>
        effect.is(renderedBlocks) || (effect.is(previewPointer) && !effect.value.edit))) {
        let {pendingBlocks, pointerActive} = value;
        for (const effect of effects) {
          if (effect.is(renderedBlocks)) pendingBlocks = effect.value;
          else pointerActive = effect.value.active;
        }
        if (pendingBlocks === value.pendingBlocks && pointerActive === value.pointerActive) return value;
        return {...value, pendingBlocks, pointerActive};
      }
      const selectionAffectsLayout = (value.editing || searching) && selectionChanged;
      const parsed = value.enabled && syntaxTree(tr.startState) !== syntaxTree(tr.state);
      if (!effects.length && !selectionAffectsLayout && !parsed && !(value.paragraph && tr.selection)) return value;
      if (!effects.length && !parsed && !searching && !value.paragraph && !value.revealed.length) {
        // The native caret and selection paint independently of block widgets.
        // Moving within the same open blocks does not change preview layout.
        const previous = tr.startState.selection.ranges;
        const current = tr.newSelection.ranges;
        const sameBlocks = previous.length === current.length && previous.every((range,index) =>
          blockAt(value.blocks,range.anchor) === blockAt(value.blocks,current[index].anchor) &&
          blockAt(value.blocks,range.head) === blockAt(value.blocks,current[index].head));
        if (sameBlocks) return value;
      }
    }
    const next = {
      ...value,
      paragraph:value.paragraph && {...value.paragraph},
      searching,
      revealed: []
    };
    if (tr.docChanged) {
      next.paragraph = null;
      const {layout} = value;
      if (layout) {
        next.layout = tr.changes.touchesRange(layout.from, layout.to) ? null : {
          ...layout, from:tr.changes.mapPos(layout.from, -1), to:tr.changes.mapPos(layout.to, 1)
        };
      }
      next.pointerBlocks = [];
      next.pointerFrozen = false;
      next.pointerActive = false;
      next.blocks = mapEditedBlocks(value.pendingBlocks ?? value.blocks, tr);
      next.pendingBlocks = null;
    }
    if (tr.selection && next.paragraph) {
      next.paragraph.active = next.paragraph.side === 0 && tr.newSelection.main.empty &&
        tr.newSelection.main.head === next.paragraph.pos;
    }
    for (const effect of effects) {
      if (effect.is(writingParagraph)) {
        next.paragraph = effect.value;
      } else if (effect.is(previewPointer)) {
        updatePointer(next, value, tr.startState, effect.value);
      } else if (effect.is(revealForNavigation)) {
        next.revealed = effect.value;
      } else if (effect.is(renderedBlocks)) {
        if (next.pointerFrozen) next.pendingBlocks = effect.value;
        else {
          next.blocks = effect.value;
          next.pendingBlocks = null;
        }
      } else if (effect.is(renderMode)) {
        next.enabled = effect.value;
        next.paragraph = null;
        next.layout = null;
        next.pointerBlocks = [];
        next.pointerActive = false;
        next.pointerFrozen = false;
        next.editing = false;
      } else if (effect.is(editingBlock)) {
        next.editing = effect.value;
        if (!next.editing && !next.pointerFrozen) next.layout = null;
      }
    }
    if (!next.pointerFrozen && next.pendingBlocks) {
      next.blocks = next.pendingBlocks;
      next.pendingBlocks = null;
    }
    next.decorations = decorations(next, tr.state);
    return next;
  },
  provide: field => [
    liveQuotes,
    fillParagraph,
    scrollWritingRow,
    restoreBlockScroll,
    EditorView.editorAttributes.from(field, ({paragraph}) => {
      const classes = [];
      if (paragraph?.active && paragraph.side) classes.push('studio-virtual-row');
      if (paragraph?.clickedEnd) classes.push('studio-clicked-end');
      return classes.length ? {class:classes.join(' ')} : {};
    }),
    EditorView.decorations.from(field, value => value.decorations),
    // The last line may be outside CodeMirror's mounted viewport.
    EditorView.contentAttributes.compute(['doc'], ({doc}) =>
      doc.line(doc.lines).length === 0 ? {class:'studio-empty-last-line'} : {})
  ]
});
