import {EditorSelection, EditorState, Prec} from '@codemirror/state';
import {Direction, EditorView, keymap} from '@codemirror/view';
import {ensureSyntaxTree, indentUnit, syntaxTree} from '@codemirror/language';
import {insertNewlineAndIndent, isolateHistory} from '@codemirror/commands';
import {insertNewlineContinueMarkupCommand} from '@codemirror/lang-markdown';
import {continuationIndent, indentMarkdown, joinItemContinuation, leaveListItem, nextItemAfterContinuation} from './markdown-indent.js';
import {livePreview, editingBlock, previewPointer, revealForNavigation, prepareParagraph, prepareContinuation, cancelParagraph,
  MarkdownBlock, activeParagraph, activateParagraph, blockAt, parsedHeading, quoteGap, quoteLineInfo,
  previewRowVisible, withinNode} from './preview-state.js';

export {livePreview, renderMode, renderedBlocks, editingBlock, previewPointer, previewHeading,
  previewScrollSnapshot, checkboxChange, togglePreviewCheckbox} from './preview-state.js';
export {liveFocus, copyPreviewMarkdown, createRenderedTextMap, previewSelectionRange,
  continueAtDocumentEnd} from './preview-pointer.js';

const continuePreviewMarkup = insertNewlineContinueMarkupCommand({nonTightLists:false});

// Paragraph separators are hidden in preview. Skip them when navigating, but
// retain blank lines inside blocks such as fenced code, where they are content.
function adjacentPreviewLine(state, lineNumber, forward) {
  const step = forward ? 1 : -1;
  for (let number = lineNumber + step; number >= 1 && number <= state.doc.lines; number += step) {
    const line = state.doc.line(number);
    if (line.text.trim()) return line;
    if (previewRowVisible(state,line)) return line;
  }
  return null;
}

// Provisional rows have no source text. Enter them explicitly when moving
// across their boundary, and keep their layout when the caret leaves them.
function moveThroughParagraph(view, forward, extend) {
  const {state} = view, preview = state.field(livePreview), paragraph = preview.paragraph;
  if (!paragraph?.side || state.selection.ranges.length !== 1 || extend) return false;
  const range = state.selection.main, line = state.doc.lineAt(paragraph.origin);
  if (paragraph.active) {
    let head = paragraph.origin;
    if (forward === (paragraph.side > 0)) {
      const adjacent = adjacentPreviewLine(state,line.number,forward);
      if (!adjacent) {
        if (forward && paragraph.continuation) prepareParagraph(view,paragraph.origin,1,true);
        return true;
      }
      const bounds = visibleLineBounds(state,adjacent);
      head = forward ? bounds.from : bounds.to;
    }
    view.dispatch({selection:{anchor:head},effects:editingBlock.of(true),scrollIntoView:true,userEvent:'select'});
    return true;
  }
  if (!range.empty) return false;
  const current = state.doc.lineAt(range.head);
  const next = adjacentPreviewLine(state,current.number,forward);
  const leavesOrigin = current.number === line.number && forward === (paragraph.side > 0);
  const entersOrigin = next?.number === line.number && forward === (paragraph.side < 0);
  if (!leavesOrigin && !entersOrigin) return false;
  return activateParagraph(view);
}

// Horizontal movement includes editable heading markers; vertical movement
// targets the title text. Quote prefixes remain hidden in either direction.
function visibleLineBounds(state, line, includeHeadingSyntax = false) {
  if (/^ {0,3}>/.test(line.text)) {
    const quote = quoteLineInfo(syntaxTree(state), line);
    if (quote) return {from:quote.contentFrom, to:line.to};
  }
  if (!includeHeadingSyntax && /^ {0,3}#/.test(line.text)) {
    const heading = parsedHeading(syntaxTree(state), line);
    if (heading) return {from:heading.contentFrom, to:heading.contentTo};
  }
  return line;
}

// At folded syntax boundaries, measure the caret against the visible text.
// The zero-width heading separator still has a measurable text-node width,
// so choosing its trailing edge can put the caret inside the first letter.
function visibleCaretSide(state, position, side) {
  const line = state.doc.lineAt(position);
  const bounds = visibleLineBounds(state,line);
  if (position === bounds.from && bounds.from > line.from) return 1;
  if (position === bounds.to && bounds.to < line.to) return -1;
  if (position < bounds.from) {
    const heading = parsedHeading(syntaxTree(state),line);
    if (heading && position === heading.markerEnd) return -1;
  }
  return side;
}

// Home/End share the text bounds used by vertical navigation. In a nested
// quote the native command can otherwise stop between two hidden > markers.
export function movePreviewBoundary(view, end, extend = false) {
  const {state} = view;
  if (!state.field(livePreview,false)?.enabled || view.composing) return false;
  if (activeParagraph(state)) return true;
  let handled = false;
  const ranges = state.selection.ranges.map(range => {
    const native = view.moveToLineBoundary(range,end,true);
    const bounds = visibleLineBounds(state,state.doc.lineAt(range.head));
    const head = Math.max(bounds.from,Math.min(bounds.to,native.head));
    if (head !== native.head) handled = true;
    const assoc = visibleCaretSide(state,head,0);
    return extend ? EditorSelection.range(range.anchor,head,undefined,undefined,assoc) : EditorSelection.cursor(head,assoc);
  });
  if (!handled) return false;
  view.dispatch({selection:EditorSelection.create(ranges,state.selection.mainIndex),
    effects:editingBlock.of(true),scrollIntoView:true,userEvent:'select'});
  return true;
}

// Only take over horizontal motion at a visible line edge. Inside text,
// CodeMirror handles graphemes, bidirectional runs and wrapped-row affinity.
export function movePreviewChar(view, right, extend = false) {
  const state = view.state, preview = state.field(livePreview, false);
  if (!preview?.enabled || view.composing) return false;
  const main = state.selection.main, mainLine = state.doc.lineAt(main.head);
  const mainBounds = visibleLineBounds(state,mainLine,true);
  const forwardMain = right === (view.textDirectionAt(main.head) === Direction.LTR);
  if ((activeParagraph(state)?.side || main.head === (forwardMain ? mainBounds.to : mainBounds.from)) &&
      moveThroughParagraph(view,forwardMain,extend)) return true;
  let handled = false;
  const ranges = state.selection.ranges.map(range => {
    const forward = right === (view.textDirectionAt(range.head) === Direction.LTR);
    if (!extend && !range.empty) return EditorSelection.cursor(forward ? range.to : range.from);
    const line = state.doc.lineAt(range.head);
    // Heading markers are displayed in the gutter and remain editable.
    // Only visual caret affinity is corrected; no source positions are skipped.
    const bounds = visibleLineBounds(state,line,true);
    const next = view.moveByChar(range, forward);
    const virtual = activeParagraph(state)?.side;
    if (!virtual && next.head >= bounds.from && next.head <= bounds.to) {
      const assoc = visibleCaretSide(state,next.head,next.assoc);
      if (assoc !== next.assoc) handled = true;
      return extend ? EditorSelection.range(range.anchor,next.head,undefined,next.bidiLevel,assoc)
        : EditorSelection.cursor(next.head,assoc,next.bidiLevel,next.goalColumn);
    }
    handled = true;
    let head;
    if (virtual && forward === (virtual < 0)) {
      head = preview.paragraph.origin;
    } else if (!virtual && (range.head < bounds.from && forward || range.head > bounds.to && !forward)) {
      head = forward ? bounds.from : bounds.to;
    } else {
      const adjacent = adjacentPreviewLine(state,line.number,forward);
      const target = adjacent && visibleLineBounds(state,adjacent,true);
      head = target ? (forward ? target.from : target.to) : (forward ? bounds.to : bounds.from);
    }
    const assoc = visibleCaretSide(state,head,forward ? 1 : -1);
    return extend ? EditorSelection.range(range.anchor,head,undefined,undefined,assoc) : EditorSelection.cursor(head,assoc);
  });
  if (!handled) return false;
  view.dispatch({selection:EditorSelection.create(ranges, state.selection.mainIndex),
    effects:editingBlock.of(true), scrollIntoView:true, userEvent:'select'});
  return true;
}

// Keep wrapped-row motion native. Cross block boundaries using source positions
// so collapsed separators cannot become temporary rows or skip visible content.
export function moveRenderedLine(view, forward, extend = false) {
  const state = view.state;
  const preview = state.field(livePreview, false);
  if (!preview?.enabled || view.composing) return false;

  const plans = state.selection.ranges.map(range => {
    const line = state.doc.lineAt(range.head);
    const bounds = visibleLineBounds(state, line);
    const collapse = !extend && !range.empty;
    const boundary = view.moveToLineBoundary(range, forward, true).head;
    const wrapped = !collapse && !activeParagraph(state)?.side && (forward ? boundary < bounds.to : boundary > bounds.from);
    const adjacent = adjacentPreviewLine(state,line.number,forward);
    return {range, line, bounds, collapse, wrapped, adjacent};
  });
  if (plans.every(plan => plan.wrapped) && !preview.pointerFrozen) return false;
  if (moveThroughParagraph(view,forward,extend)) return true;
  if (forward && !extend && !state.readOnly && plans.length === 1 &&
      !plans[0].collapse && !plans[0].wrapped && !plans[0].adjacent) {
    const {range} = plans[0];
    const tree = syntaxTree(state), node = tree.resolveInner(range.head,-1);
    const closesFence = node.name === 'CodeMark' && node.parent?.name === 'FencedCode' && node.from > node.parent.from;
    if (closesFence || !withinNode(tree,range.head,['FencedCode','CodeBlock','HTMLBlock','Table']) && !withinMathBlock(state,tree,range.head)) {
      prepareParagraph(view,range.head,1,true);
      return true;
    }
  }

  const left = view.contentDOM.getBoundingClientRect().left;
  for (const plan of plans) {
    const {range, line} = plan;
    const caretLeft = view.coordsAtPos(range.head, range.assoc || 1)?.left;
    const fallbackLeft = left + (range.head - line.from) * view.defaultCharacterWidth;
    plan.goal = range.goalColumn ?? ((caretLeft ?? fallbackLeft) - left);
  }

  const targets = new Set();
  const reveal = position => {
    preview.decorations.between(position, position, (from, to, decoration) => {
      if (decoration.spec.widget instanceof MarkdownBlock) targets.add(from);
    });
  };
  for (const {range, adjacent, collapse} of plans) {
    reveal(range.head);
    if (collapse) reveal(forward ? range.to : range.from);
    else if (adjacent) reveal(forward ? adjacent.from : adjacent.to);
  }
  const needsReveal = targets.size > 0 || preview.pointerFrozen || !preview.editing;
  if (needsReveal) {
    view.dispatch({effects: [
      previewPointer.of({active:false, edit:true}),
      editingBlock.of(true),
      revealForNavigation.of([...targets])
    ]});
  }

  try {
    const ranges = plans.map(({range, bounds, adjacent, collapse, wrapped, goal}) => {
      let head, assoc = forward ? 1 : -1, bidiLevel;
      if (collapse) head = forward ? range.to : range.from;
      else if (wrapped) ({head, assoc, bidiLevel} = view.moveVertically(range, forward));
      else if (!adjacent) head = forward ? bounds.to : bounds.from;
      else {
        const target = visibleLineBounds(state, adjacent);
        const edge = forward ? target.from : target.to;
        const rect = view.coordsAtPos(edge, forward ? 1 : -1);
        const hit = rect ? view.posAndSideAtCoords({
          x: view.contentDOM.getBoundingClientRect().left + goal,
          y: (rect.top + rect.bottom) / 2
        }, false) : null;
        // A pending measurement must not move past the intended visible line.
        head = Math.max(target.from, Math.min(target.to, hit?.pos ?? edge));
        if (head === hit?.pos) assoc = hit.assoc;
      }
      assoc = visibleCaretSide(state,head,assoc);
      return extend
        ? EditorSelection.range(range.anchor, head, goal, bidiLevel, assoc)
        : EditorSelection.cursor(head, assoc, bidiLevel, goal);
    });
    view.dispatch({
      selection: EditorSelection.create(ranges, state.selection.mainIndex),
      effects: needsReveal ? revealForNavigation.of([]) : [],
      scrollIntoView: true,
      userEvent: 'select'
    });
    return true;
  } finally {
    if (view.state.field(livePreview).revealed.length) {
      view.dispatch({effects: revealForNavigation.of([])});
    }
  }
}

// Share container handling between paste, block shortcuts and math editing.
export function quotePrefix(text) { return text.match(/^ {0,3}>[ \t]?(?: {0,3}>[ \t]?)*/)?.[0] || ''; }
export function quotedPaste(text, state) {
  if (!/[\r\n]/.test(text) || state.selection.ranges.length !== 1) return text;
  const pending = activeParagraph(state);
  if (pending) return pending.continuation ? quotedPaste(text,pending.continuation.state) : text;
  const range = state.selection.main, line = state.doc.lineAt(range.from);
  if (state.doc.lineAt(range.to).number !== line.number) return text;
  const tree = ensureSyntaxTree(state,range.to,50);
  const info = tree && quoteLineInfo(tree,line);
  if (info?.markerFrom == null || range.from < info.contentFrom) return text;
  const quote = state.sliceDoc(line.from,info.contentFrom);
  const lines = text.replace(/\r\n?/g,'\n').split('\n');
  if (withinNode(tree,range.from,['FencedCode','CodeBlock','HTMLBlock'])) return lines.join('\n'+quote);
  if (withinNode(tree,range.from,['InlineCode'])) return text;
  const prefix = continuationIndent(state,tree,range.from);
  if (!prefix) return text;
  // A copied quote already has its container markers. Reuse, rather than nest, them.
  if (lines[0].startsWith(quote)) lines[0] = lines[0].slice(quote.length);
  let result = lines.map((part,i) => i && !quotePrefix(part) ? prefix+part : part).join('\n');
  const beginsBlock = /^\s*(?:\$\$|\\\[|`{3,}|~{3,}|[-+*]\s|\d+[.)]\s)/.test(lines[0]);
  const before = state.sliceDoc(Math.min(line.from+prefix.length,range.from),range.from);
  if (beginsBlock && before.trim()) result = '\n'+prefix+'\n'+prefix+result;
  if (beginsBlock && state.sliceDoc(range.to,line.to).trim()) result += '\n'+prefix+'\n'+prefix;
  return result;
}
// Normalize only parsed quote markers on edited rows. Quote-like text in code,
// HTML, inline examples and escaped text retains its literal meaning.
function spaceQuoteMarkers(tr) {
  if (!tr.docChanged || tr.startState.readOnly || !tr.isUserEvent('input') || tr.isUserEvent('input.formula')) return tr;
  const doc = tr.newDoc, rows = new Set();
  let lastRow = 0;
  tr.changes.iterChanges((_from,_to,from,to) => {
    const first = doc.lineAt(from).number, last = doc.lineAt(to).number;
    for (let n=first;n<=last;n++) if (doc.line(n).text.includes('>')) {
      rows.add(n);
      lastRow = n;
    }
  });
  if (!lastRow) return tr;
  const tree = ensureSyntaxTree(tr.state,doc.line(lastRow).to,50);
  if (!tree) return tr;
  const changes = [];
  for (const n of rows) {
    const line = doc.line(n);
    tree.iterate({from:line.from,to:line.to,enter(node) {
      if (node.name !== 'QuoteMark' || node.from < line.from || node.to > line.to) return;
      if (node.to === line.to || !/^[ \t]/.test(doc.sliceString(node.to,node.to+1))) {
        changes.push({from:node.to,insert:' '});
      }
    }});
  }
  if (!changes.length) return tr;
  const edits = tr.state.changes(changes);
  return [tr,{changes:edits,selection:tr.newSelection.map(edits,1),sequential:true}];
}
export const quoteEditing = [
  EditorView.clipboardInputFilter.of(quotedPaste),
  EditorState.transactionFilter.of(spaceQuoteMarkers)
];

function withinMathBlock(state, tree, position) {
  let delimiter = null, quoteDepth = 0, nextLineFrom = 0;
  const last = state.doc.lineAt(position).number;
  for (const line of state.doc.iterLines(1, last + 1)) {
    const from = nextLineFrom, to = from + line.length;
    nextLineFrom = to + 1;
    const raw = to > position ? line.slice(0, position - from) : line;
    if (!delimiter && !raw.includes('$$') && !raw.includes('\\[')) continue;
    if (withinNode(tree, Math.min(from + 1, to), ['FencedCode','CodeBlock','HTMLBlock'])) continue;
    const prefix = quotePrefix(raw);
    const depth = (prefix.match(/>/g) || []).length;
    if (delimiter && depth !== quoteDepth) delimiter = null;
    quoteDepth = depth;
    const text = raw.slice(prefix.length).replace(/^[ \t]*(?:[-+*]|\d+[.)])[ \t]+/, '').trim();
    if (delimiter) {
      if (text.endsWith(delimiter)) delimiter = null;
    } else if (text.startsWith('$$')) {
      if (text.length === 2 || !text.slice(2).trimEnd().endsWith('$$')) delimiter = '$$';
    } else if (text.startsWith('\\[')) {
      if (!text.slice(2).trimEnd().endsWith('\\]')) delimiter = '\\]';
    }
  }
  return delimiter !== null;
}
// Remove one empty quote level. Separate it from the preceding quote so
// subsequent text isn't parsed as a lazy continuation of that paragraph.
function exitEmptyQuote(view,tree) {
  const {state} = view, cursor = state.selection.main;
  if (!cursor.empty || state.selection.ranges.length !== 1) return false;
  const line = state.doc.lineAt(cursor.head);
  if (cursor.head !== line.to) return false;
  const prefix = quotePrefix(line.text), marker = prefix.lastIndexOf('>');
  if (marker < 0 || line.text.slice(prefix.length).trim()) return false;
  let node = tree?.resolve(line.from + marker, 1);
  if (node?.name !== 'QuoteMark' || withinNode(tree,cursor.head,['FencedCode','CodeBlock','HTMLBlock']) ||
      withinMathBlock(state, tree, cursor.head)) return false;
  while (node.parent && node.name !== 'Blockquote') node = node.parent;
  const parent = prefix.slice(0, marker).trimEnd();
  const nextPrefix = parent ? parent + ' ' : '';
  let below = line.number + 1;
  while (below <= state.doc.lines && !state.doc.line(below).text.trim()) below++;
  const beforeQuote = !parent && below <= state.doc.lines && quoteLineInfo(tree, state.doc.line(below))?.markerFrom != null;
  const insert = node.from < line.from && !beforeQuote ? parent + '\n' + nextPrefix : nextPrefix;
  view.dispatch({changes:{from:line.from, to:line.to, insert}, selection:{anchor:line.from + insert.length},
    effects:editingBlock.of(true), scrollIntoView:true, userEvent:'input'});
  return true;
}
export function previewNewline(view, soft = false) {
  const state = view.state;
  if (state.readOnly || view.composing) return false;
  const preview = state.field(livePreview, false);
  const cursor = state.selection.main;
  const pending = activeParagraph(state);
  if (pending) {
    if (!soft && pending.continuation) {
      const planned = pending.continuation.state;
      const target = {state:planned,dispatch:tr=>prepareContinuation(view,tr.state ? tr : planned.update(tr))};
      const tree = ensureSyntaxTree(planned,planned.selection.main.head,50);
      if (tree) leaveListItem(target,tree) || nextItemAfterContinuation(target,tree) ||
        exitEmptyQuote(target,tree) || continuePreviewMarkup(target);
    }
    return true;
  }
  const tree = ensureSyntaxTree(state, state.selection.ranges.reduce((end,r)=>Math.max(end,r.to),0), 50);
  // If parsing is still catching up, prefer the existing safe Markdown behavior.
  if (!tree) return false;
  const mathPositions=new Map();
  const inMath=position=>{
    if(!mathPositions.has(position)) mathPositions.set(position,withinMathBlock(state,tree,position));
    return mathPositions.get(position);
  };
  const closesFence = position => {
    const node = tree.resolveInner(position,-1);
    return node.name === 'CodeMark' && node.parent?.name === 'FencedCode' &&
      node.from > node.parent.from && position === state.doc.lineAt(position).to;
  };
  const literal = range => !closesFence(range.head) &&
    (withinNode(tree,range.head,['FencedCode','CodeBlock','HTMLBlock','Table']) || inMath(range.head));
  const line = state.doc.lineAt(cursor.head);
  const emptyMarkup = /^[ \t>]*(?:(?:[-+*]|\d+[.)])(?:[ \t]+(?:\[[ xX]\][ \t]*)?)?)?$/.test(line.text);
  let contentFrom = line.from, container = false, lastMark;
  while (contentFrom < line.to) {
    contentFrom += state.sliceDoc(contentFrom,line.to).match(/^[ \t]*/)[0].length;
    const mark = tree.resolve(contentFrom,1);
    if (mark.from !== contentFrom || !['QuoteMark','ListMark','TaskMarker'].includes(mark.name)) break;
    container = true;
    lastMark = mark.name;
    contentFrom = mark.to;
  }
  // The default Markdown syntax tree does not expose task-list markers.
  const task = lastMark === 'ListMark' && state.sliceDoc(contentFrom,line.to).match(/^\[[ xX]\][ \t]+/);
  if (task) contentFrom += task[0].length;
  if (!container) container = continuationIndent(state,tree,line.to) !== null;
  if (preview?.enabled && cursor.empty && state.selection.ranges.length === 1 &&
      container && cursor.head < contentFrom && !literal(cursor)) {
    // Hidden markers and their padding are one visible boundary. A stale
    // mouse/native caret must not split a >, list number or task marker.
    view.dispatch({selection:{anchor:contentFrom},effects:editingBlock.of(true)});
    return previewNewline(view,soft);
  }
  const atContainerStart = container && cursor.head === contentFrom && cursor.head < line.to;
  const singleBoundary = preview?.enabled && cursor.empty && state.selection.ranges.length === 1 &&
    (cursor.head === line.to || atContainerStart) && !literal(cursor);
  // Repeated soft breaks on an empty container row reuse that writing row.
  if (singleBoundary && soft && emptyMarkup && continuationIndent(state,tree,cursor.head) !== null) return true;
  const target = singleBoundary && !emptyMarkup
    ? {state,dispatch:tr=>prepareContinuation(view,tr.state ? tr : state.update(tr),soft,atContainerStart ? -1 : 1)}
    : view;
  // A soft break, code line or equation keeps the current Markdown container.
  const continuations = new Map();
  for (const range of state.selection.ranges) {
    const indent = continuationIndent(state,tree,range.from);
    if (indent !== null && (soft || literal(range) || closesFence(range.from))) {
      continuations.set(range.from,indent);
    }
  }
  if (continuations.size === state.selection.ranges.length) {
    const spec = state.changeByRange(range => {
      const insert = '\n' + continuations.get(range.from);
      return {changes:{from:range.from,to:range.to,insert},range:EditorSelection.cursor(range.from+insert.length)};
    });
    target.dispatch(state.update({...spec,effects:editingBlock.of(true),scrollIntoView:true,userEvent:'input'}));
    return true;
  }
  if (!soft && (leaveListItem(target,tree) || nextItemAfterContinuation(target,tree) || exitEmptyQuote(target,tree))) return true;
  if (!preview?.enabled) return false;
  if (state.selection.ranges.some(range => withinNode(tree, range.head, ['ListItem','Blockquote'])) &&
      continuePreviewMarkup(target)) return true;
  if (state.selection.ranges.every(literal)) return insertNewlineAndIndent(view);
  const range = state.selection.main;
  if (state.selection.ranges.length === 1 && range.empty) {
    const line = state.doc.lineAt(range.head);
    const heading = parsedHeading(tree, line);
    const atStart = range.head === line.from || range.head === heading?.contentFrom;
    const atEnd = range.head === line.to || range.head === heading?.contentTo;
    if ((atStart || atEnd) && !(heading && heading.contentFrom === heading.contentTo)) {
      prepareParagraph(view, range.head, atStart && line.length ? -1 : 1, true, soft);
      return true;
    }
  }
  if (soft) return insertNewlineAndIndent(view);
  const spec = state.changeByRange(range => {
    const line = state.doc.lineAt(range.from);
    const newParagraph = Boolean(line.text.trim()) && !literal(range);
    const heading = newParagraph && range.empty && parsedHeading(tree, line);
    if (heading && heading.contentFrom === heading.contentTo) {
      return {changes:{from:line.from, to:line.to, insert:''}, range:EditorSelection.cursor(line.from)};
    }
    // One Enter creates a new paragraph; an already blank line needs no extra separator.
    const insert = newParagraph ? '\n\n' : '\n';
    // At the start of a paragraph, the new editable paragraph is above the existing text.
    const insertBefore = newParagraph && range.empty && range.from === line.from;
    const caret = insertBefore ? range.from : range.from + insert.length;
    return {changes:{from:range.from,to:range.to,insert}, range:EditorSelection.cursor(caret)};
  });
  view.dispatch(state.update({...spec,effects:editingBlock.of(true),scrollIntoView:true,userEvent:'input'}));
  return true;
}
function plainParagraph(state, blocks, tree, pos, side) {
  let node = tree.resolveInner(pos, side);
  while (node.parent && !node.parent.type.isTop) node = node.parent;
  if (node.name !== 'Paragraph') return false;
  const block = blockAt(blocks, pos);
  if (block && !block.dirty && !block.html.startsWith('<p>')) return false;
  return !/^ {0,3}(?:\$\$|\\[\[\]]|{%)/.test(state.doc.lineAt(node.from).text);
}

// Handle visible structural boundaries. Ordinary characters, selections, IME
// composition and literal source keep their standard CodeMirror deletion paths.
export function previewBackspace(view) {
  const {state} = view, cursor = state.selection.main;
  const preview = state.field(livePreview, false);
  if (state.readOnly || view.composing) return false;
  if (preview?.paragraph && cancelParagraph(view)) return true;
  if (!cursor.empty || state.selection.ranges.length !== 1) return false;
  const line = state.doc.lineAt(cursor.head);
  const offset = cursor.head - line.from;
  if (offset && !/^[ \t>#\d.)+*[\]xX-]*$/.test(line.text.slice(0, offset))) return false;
  const next = line.number < state.doc.lines ? state.doc.line(line.number + 1) : null;
  const tree = ensureSyntaxTree(state, next?.to ?? line.to, 50);
  if (!tree) return false;
  if (leaveListItem(view,tree,true) || joinItemContinuation(view,tree,line,cursor.head)) return true;
  if (!preview?.enabled) return false;
  const apply = (changes, caret) => {
    const edit = state.update({changes, selection:{anchor:caret}, effects:editingBlock.of(true),
      annotations:isolateHistory.of('full'), userEvent:'delete.backward', scrollIntoView:true});
    view.dispatch(edit);
    // History maps a deleted row to its left edge. Redo should restore the
    // visible insertion point after the surviving row's hidden quote markers.
    if (!edit.newSelection.eq(state.selection.map(edit.changes, 1))) {
      view.dispatch({selection:edit.newSelection, userEvent:'select.backward'});
    }
    return true;
  };
  const previous = line.number > 1 ? state.doc.line(line.number - 1) : null;
  const quote = quoteLineInfo(tree, line);
  if (quote?.markerFrom != null && !state.sliceDoc(quote.contentFrom, line.to).trim()) {
    // Unquote this row one level at a time. Its line break belongs to the
    // next Backspace, even when the next row is part of the same quote.
    return apply({from:quote.markerFrom, to:line.to}, quote.markerFrom);
  }
  if (!line.text.trim()) {
    const gap = quoteGap(state, line);
    if (gap && line.number < gap.last) return apply({from:line.from, to:next.from}, line.from);
    // Keep the caret in the gap while more editable rows remain.
    if (gap && previous && gap.last - gap.first >= 2) return apply({from:previous.to, to:line.to}, previous.to);
    const following = next && quoteLineInfo(tree, next);
    if (following?.markerFrom != null) {
      return apply({from:line.from, to:next.from}, line.from + following.contentFrom - next.from);
    }
  }
  if (quote && quote.contentFrom > line.from && cursor.head <= quote.contentFrom) {
    const preceding = previous && quoteLineInfo(tree, previous);
    if (preceding?.inner.from === quote.inner.from &&
        (previous.to === preceding.contentFrom || withinNode(tree, previous.to, ['Paragraph'])) &&
        withinNode(tree, quote.contentFrom + 1, ['Paragraph']) &&
        !withinNode(tree, previous.to, ['ListItem','FencedCode','CodeBlock','HTMLBlock','Table']) &&
        !/^(?:\$\$|\\[\[\]]|{%)/.test(state.sliceDoc(quote.contentFrom, line.to).trimStart()) &&
        !/^(?:\$\$|\\[\[\]]|{%)/.test(state.sliceDoc(preceding.contentFrom, previous.to).trimStart()) &&
        !withinMathBlock(state, tree, previous.to)) {
      return apply({from:previous.to, to:quote.contentFrom}, previous.to);
    }
    // At the start of a separate quote, remove its innermost marker as one unit.
    if (quote.inner.from >= line.from) return apply({from:quote.markerFrom, to:quote.contentFrom}, quote.markerFrom);
    return false;
  }
  const heading = parsedHeading(tree, line);
  if (heading && cursor.head === heading.contentFrom) {
    const changes = [{from:line.from, to:heading.contentFrom}];
    if (heading.contentTo < line.to) changes.push({from:heading.contentTo, to:line.to});
    return apply(changes, line.from);
  }
  if (offset === 0 && line.length && previous && !previous.length && line.number > 2) {
    const above = state.doc.line(line.number - 2);
    const upperQuote = above.length && quoteLineInfo(tree, above);
    if (upperQuote && !/^(?:\$\$|\\[\[\]]|{%)/.test(state.sliceDoc(upperQuote.contentFrom, above.to).trimStart()) &&
        withinNode(tree, above.to, ['Paragraph']) &&
        !withinMathBlock(state, tree, above.to) && !withinNode(tree, above.to, ['ListItem']) &&
        plainParagraph(state, preview.blocks, tree, line.from, 1)) {
      const changes = [{from:above.to, to:line.from}];
      // Only join the current row. A following quote or prose row must
      // remain independent of the quote that now contains this text.
      if (next?.text.trim()) changes.push({from:line.to, insert:'\n'});
      return apply(changes, above.to);
    }
    if (above.length && plainParagraph(state, preview.blocks, tree, above.to, -1) &&
        plainParagraph(state, preview.blocks, tree, line.from, 1) && !withinMathBlock(state, tree, above.to)) {
      return apply({from:above.to, to:line.from}, above.to);
    }
  }
  return false;
}

function indentEditor(view, outdent = false) {
  if (view.state.readOnly || view.composing) return false;
  const pending = activeParagraph(view.state);
  if (!pending) return indentMarkdown(view,outdent);
  if (pending.continuation) {
    const state = pending.continuation.state;
    const target = {state,dispatch:tr=>prepareContinuation(view,tr.state ? tr : state.update(tr),pending.soft)};
    if (!pending.soft && indentMarkdown(target,outdent)) return true;
    const head = state.selection.main.head, line = state.doc.lineAt(head);
    const content = state.sliceDoc(line.from,head).slice(quotePrefix(line.text).length);
    const whitespace = content.match(/[ \t]*$/)[0];
    const unit = state.facet(indentUnit);
    const from = outdent ? head - Math.min(whitespace.length,unit.length) : head;
    const insert = outdent ? '' : unit;
    target.dispatch({changes:{from,to:head,insert},selection:{anchor:from+insert.length}});
    return true;
  }
  if (!outdent) view.dispatch(view.state.update(view.state.replaceSelection(view.state.facet(indentUnit)),
    {scrollIntoView:true,userEvent:'input.indent'}));
  return true;
}

export const liveNavigation = Prec.high([EditorView.domEventHandlers({
  beforeinput(event, view) {
    if (event.isComposing || !event.cancelable) return false;
    if (event.inputType === 'deleteContentBackward') return previewBackspace(view);
    return event.inputType === 'deleteContentForward' && cancelParagraph(view);
  }
}), keymap.of([
  {key:'Tab',run:view=>indentEditor(view),shift:view=>indentEditor(view,true)},
  ...['Home','End'].map(key=>({key,run:view=>movePreviewBoundary(view,key==='End'),
    shift:view=>movePreviewBoundary(view,key==='End',true)})),
  ...['Escape', 'Delete', 'Mod-Backspace', 'Mod-Delete', 'Mod-z'].map(key => ({key, run:cancelParagraph})),
  {key:'Backspace', run:previewBackspace},
  {key:'Enter', run:view => previewNewline(view), shift:view => previewNewline(view, true)},
  {key:'ArrowLeft', run:view => movePreviewChar(view, false), shift:view => movePreviewChar(view, false, true)},
  {key:'ArrowRight', run:view => movePreviewChar(view, true), shift:view => movePreviewChar(view, true, true)},
  {key:'ArrowUp', run:view => moveRenderedLine(view, false), shift:view => moveRenderedLine(view, false, true)},
  {key:'ArrowDown', run:view => moveRenderedLine(view, true), shift:view => moveRenderedLine(view, true, true)}
])]);
