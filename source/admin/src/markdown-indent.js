import {countColumn, EditorSelection} from '@codemirror/state';
import {ensureSyntaxTree, getIndentUnit} from '@codemirror/language';
import {isolateHistory} from '@codemirror/commands';

function listMarker(state, item) {
  const mark = item.getChild('ListMark'), line = state.doc.lineAt(mark.from);
  const before = state.sliceDoc(line.from, mark.from);
  const marker = state.sliceDoc(mark.from, mark.to);
  const padding = state.sliceDoc(mark.to, line.to).match(/^[ \t]*/)[0];
  // Five or more columns after a marker introduce indented code.
  const markerEnd = before + marker;
  const paddingWidth = countColumn(markerEnd + padding,4) - countColumn(markerEnd,4);
  const space = paddingWidth > 0 && paddingWidth <= 4 ? padding : ' ';
  return {before, marker, space, column:countColumn(before,4),
    bodyColumn:countColumn(before + marker + space,4)};
}

function enclosingItem(node) {
  for (; node; node = node.parent) if (node.name === 'ListItem') return node;
  return null;
}

function paragraphItem(tree, pos) {
  let node = tree.resolve(pos,-1);
  while (node && node.name !== 'Paragraph') node = node.parent;
  return node?.parent?.name === 'ListItem' ? node.parent : null;
}

function siblingItem(item, forward) {
  let node = forward ? item.nextSibling : item.prevSibling;
  while (node?.name === 'QuoteMark') node = forward ? node.nextSibling : node.prevSibling;
  return node?.name === 'ListItem' ? node : null;
}

function afterQuotes(text, depth) {
  let offset = 0;
  for (let level = 0; level < depth; level++) {
    const quote = /^ {0,3}>[ \t]?/.exec(text.slice(offset));
    if (!quote) break;
    offset += quote[0].length;
  }
  return offset;
}

// Copy quote markers and whitespace, replacing list markers with their visual
// width. Only parsed markers count: "> " or "- " in code is literal text.
export function continuationIndent(state, tree, pos) {
  const line = state.doc.lineAt(pos);
  let prefix = '', at = line.from, marked = false;
  while (at < pos) {
    const whitespace = state.sliceDoc(at,pos).match(/^[ \t]*/)[0];
    at += whitespace.length;
    prefix += whitespace;
    if (at === pos) break;
    const node = tree.resolve(at,1);
    if (node.from !== at || node.to > pos || !['QuoteMark','ListMark'].includes(node.name)) break;
    prefix += node.name === 'QuoteMark' ? '>' : ' '.repeat(node.to - node.from);
    at = node.to;
    marked = true;
  }
  let item = enclosingItem(tree.resolve(pos,-1));
  // An empty continuation can fall just outside the parsed list. Its existing
  // indentation still identifies the item it continues (for paste/formatting).
  if (!item && !line.text.trim() && line.number > 1) {
    const above = state.doc.line(line.number - 1);
    const previous = enclosingItem(tree.resolve(above.to,-1));
    if (previous && countColumn(prefix,4) >= listMarker(state,previous).bodyColumn) item = previous;
  }
  if (!item) return marked ? prefix : null;
  if (item.from < line.from) {
    const {bodyColumn} = listMarker(state,item);
    prefix += ' '.repeat(Math.max(0,bodyColumn - countColumn(prefix,4)));
  }
  return prefix;
}

// The Markdown Enter command continues the indentation of a continuation
// line. A completed paragraph on that line should instead start a sibling.
export function nextItemAfterContinuation(view, tree) {
  const {state} = view, cursor = state.selection.main;
  if (!cursor.empty || state.selection.ranges.length !== 1) return false;
  const line = state.doc.lineAt(cursor.head);
  let item = paragraphItem(tree,cursor.head), from = cursor.head;
  if (cursor.head === line.to && /^[ >\t]+$/.test(line.text) && line.number > 1) {
    const above = state.doc.line(line.number - 1);
    if (line.text !== continuationIndent(state,tree,above.to)) return false;
    item = paragraphItem(tree,above.to);
    from = line.from;
  }
  if (!item || item.from >= line.from) return false;
  const {before,marker,space} = listMarker(state,item);
  const ordered = /^\d/.test(marker), number = parseInt(marker,10);
  const next = ordered ? String(number + 1) + marker.at(-1) : marker;
  const task = !ordered && /^\[[ xX]\][ \t]+/.test(state.sliceDoc(item.from + marker.length + space.length,item.to));
  const outer = before.replace(/[-+*\d.)]/g,' ');
  const insert = (from === line.from ? '' : '\n') + outer + next + space + (task ? '[ ] ' : '');
  const changes = [{from,to:cursor.head,insert}];
  if (ordered) {
    let expected = number + 1;
    for (let sibling = siblingItem(item,true); sibling; sibling = siblingItem(sibling,true)) {
      const mark = sibling.getChild('ListMark');
      if (parseInt(state.sliceDoc(mark.from,mark.to),10) !== expected) break;
      changes.push({from:mark.from,to:mark.to - 1,insert:String(++expected)});
    }
  }
  view.dispatch({changes,selection:{anchor:from + insert.length},scrollIntoView:true,userEvent:'input'});
  return true;
}

// Leaving a top-level item needs a blank separator. Otherwise Markdown
// parses text typed on the newly unmarked row as part of the previous item.
export function leaveListItem(view, tree, backspace = false) {
  const {state} = view, cursor = state.selection.main;
  if (!cursor.empty || state.selection.ranges.length !== 1) return false;
  const line = state.doc.lineAt(cursor.head);
  if (!backspace && cursor.head !== line.to) return false;
  const prefix = state.sliceDoc(line.from,cursor.head);
  const match = /^((?: {0,3}>[ \t]?)*)([ \t]*)([-+*]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?$/.exec(prefix);
  if (!match) return false;
  const mark = tree.resolve(line.from + match[1].length + match[2].length,1);
  if (mark.name !== 'ListMark') return false;
  const item = mark.parent, parent = enclosingItem(item.parent.parent);
  if (parent) return backspace || /\[[ xX]\]/.test(prefix) ? indentMarkdown(view,true) : false;
  const quote = match[1], previous = line.number > 1 && state.doc.line(line.number - 1);
  const separate = previous && /[^ >\t]/.test(previous.text) && enclosingItem(tree.resolve(previous.to,-1));
  const insert = (separate ? quote.trimEnd() + '\n' : '') + quote;
  const changes = [{from:line.from,to:cursor.head,insert}];
  const sibling = siblingItem(item,true);
  if (sibling && state.doc.lineAt(sibling.from).number === line.number + 1 &&
      item.parent.name === 'OrderedList') changes.push({from:line.to,insert:'\n' + quote.trimEnd()});
  view.dispatch({changes,selection:{anchor:line.from + insert.length},scrollIntoView:true,
    userEvent:backspace ? 'delete.backward' : 'input', annotations:isolateHistory.of('full')});
  return true;
}

export function joinItemContinuation(view, tree, line, pos) {
  const {state} = view;
  if (line.number === 1 || !/^[\t >]*$/.test(state.sliceDoc(line.from,pos))) return false;
  const above = state.doc.line(line.number - 1);
  const item = paragraphItem(tree,above.to);
  if (!item || state.sliceDoc(line.from,pos) !== continuationIndent(state,tree,above.to)) return false;
  if (line.to !== pos && paragraphItem(tree,pos + 1)?.from !== item.from) return false;
  view.dispatch({changes:{from:above.to,to:pos},selection:{anchor:above.to},
    userEvent:'delete.backward',scrollIntoView:true,annotations:isolateHistory.of('full')});
  return true;
}

// Move a list item together with its continuation lines and descendants.
// In a quote, indentation starts after the outer quote markers.
export function indentMarkdown(view, outdent = false) {
  const {state} = view;
  if (state.readOnly || view.composing) return false;
  const tree = ensureSyntaxTree(state,state.selection.ranges.at(-1).to,50);
  if (!tree) return false;
  const changes = [], items = new Map();
  let covered = 0, handled = false;
  for (const range of state.selection.ranges) {
    const first = state.doc.lineAt(range.from).number;
    const last = state.doc.lineAt(range.empty ? range.to : range.to - 1).number;
    for (let n = Math.max(first,covered + 1); n <= last; n++) {
      let line = state.doc.line(n);
      if (range.empty) {
        const owner = paragraphItem(tree,range.head);
        if (owner) {
          n = state.doc.lineAt(owner.from).number;
          line = state.doc.line(n);
        }
      }
      const prefix = line.text.match(/^(?: {0,3}>[ \t]?)*[ \t]*/)[0];
      const mark = tree.resolve(line.from + prefix.length,1);
      const item = mark.name === 'ListMark' ? mark.parent : null;
      const depth = (prefix.match(/>/g) || []).length;
      let delta;
      if (item?.name === 'ListItem') {
        handled = true;
        covered = state.doc.lineAt(item.to).number;
        const current = listMarker(state,item);
        const parent = enclosingItem(item.parent.parent);
        if (outdent) {
          const target = parent ? listMarker(state,parent).column : countColumn(prefix.slice(0,afterQuotes(prefix,depth)),4);
          delta = target - current.column;
        } else {
          const prior = siblingItem(item,false);
          if (!prior) {
            items.set(item.from,current.column);
            n = covered;
            continue;
          }
          const column = items.get(prior.from) ?? listMarker(state,prior).bodyColumn;
          items.set(item.from,column);
          delta = column - current.column;
        }
      } else {
        covered = n;
        const quote = prefix.indexOf('>');
        if (quote >= 0 && tree.resolve(line.from + quote,1).name === 'QuoteMark') handled = true;
        delta = (outdent ? -1 : 1) * getIndentUnit(state);
      }
      for (let i = n; i <= covered; i++) {
        const row = state.doc.line(i);
        if (!row.length) continue;
        const start = afterQuotes(row.text,depth);
        const from = row.from + start;
        if (delta > 0) changes.push({from,insert:' '.repeat(delta)});
        if (delta < 0) {
          const indent = row.text.slice(start).match(/^[ \t]*/)[0];
          if (!indent) continue;
          const remaining = Math.max(0,countColumn(indent,4) + delta);
          changes.push({from,to:from + indent.length,insert:' '.repeat(remaining)});
        }
      }
      n = covered;
    }
  }
  if (handled && changes.length) {
    const edits = state.changes(changes);
    const ranges = state.selection.ranges.map(r => r.empty ? EditorSelection.cursor(edits.mapPos(r.head,1)) : r.map(edits));
    view.dispatch({changes:edits,selection:EditorSelection.create(ranges,state.selection.mainIndex),
      scrollIntoView:true,userEvent:'input.indent',annotations:isolateHistory.of('full')});
  }
  return handled;
}
