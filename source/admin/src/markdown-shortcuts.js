import {EditorSelection, EditorState, Prec} from '@codemirror/state';
import {keymap} from '@codemirror/view';
import {isolateHistory, redo} from '@codemirror/commands';
import {syntaxTree} from '@codemirror/language';
import {editingBlock, quotePrefix} from './live-preview.js';
import {activeParagraph,commitContinuation} from './preview-state.js';
import {continuationIndent} from './markdown-indent.js';
import {element, button} from './studio-ui.js';

export const markdownShortcuts = [
  ['Mod-b','加粗','bold'], ['Mod-i','斜体','italic'], ['Mod-u','下划线','underline'],
  ['Mod-Shift-x','删除线','strike'], ['Mod-e','行内代码','code'],
  ['Mod-k','链接','link'], ['Mod-Shift-i','图片','image'],
  ['Mod-Shift-k','代码块','fence'], ['Mod-Shift-m','公式块','math'],
  ...Array.from({length:6}, (_,i) => [`Mod-${i+1}`,`${i+1} 级标题`,`heading${i+1}`]),
  ['Mod-0','普通段落','heading0'], ['Mod-Shift-q','引用','quote'],
  ['Mod-Shift-7','有序列表','ordered'], ['Mod-Shift-8','无序列表','unordered']
];
const markers = {bold:'**',italic:'*',underline:'<u>',strike:'~~'};
function hasItalicMarkers(before,after) {
  return (before.match(/\*+$/)?.[0].length || 0)%2===1 && (after.match(/^\*+/)?.[0].length || 0)%2===1;
}
// Formatting an existing selection keeps its active end, including backward drags.
function contentSelection(original, from, to) {
  return original.anchor > original.head
    ? EditorSelection.range(to, from)
    : EditorSelection.range(from, to);
}
function inlineChange(state, range, kind) {
  const text = state.sliceDoc(range.from, range.to);
  if (kind === 'link' || kind === 'image') {
    const label = (text || (kind === 'link' ? '链接文字' : '图片描述')).replace(/[\\\[\]]/g, '\\$&').replace(/[\r\n]+/g, ' ');
    const prefix = kind === 'image' ? '![' : '[';
    const insert = `${prefix}${label}](https://)`;
    const from = range.from + (text ? prefix.length + label.length + 2 : prefix.length);
    return {changes:{from:range.from,to:range.to,insert},range:EditorSelection.range(from,from+(text ? 8 : label.length))};
  }
  if (kind === 'fence' || kind === 'math') {
    const longest = Math.max(0,...Array.from(text.matchAll(/`+/g), match=>match[0].length));
    const fence = kind === 'math' ? '$$' : '`'.repeat(Math.max(3,longest+1));
    const line = state.doc.lineAt(range.from);
    const container = continuationIndent(state,syntaxTree(state),range.from);
    if (container) {
      const content = text.split('\n').map((part,i)=>i && part.startsWith(container) ? part.slice(container.length) : part).join('\n'+container);
      const before = (range.from > line.from+container.length ? '\n'+container : '') + fence+'\n'+container;
      const after = '\n'+container+fence+(range.to < state.doc.length && state.sliceDoc(range.to,range.to+1)!=='\n' ? '\n'+container : '');
      return {changes:{from:range.from,to:range.to,insert:before+content+after},range:contentSelection(range, range.from+before.length,range.from+before.length+content.length)};
    }
    const before = (range.from && state.sliceDoc(range.from-1,range.from) !== '\n' ? '\n' : '') + fence + '\n';
    const after = '\n' + fence + (range.to < state.doc.length && state.sliceDoc(range.to,range.to+1) !== '\n' ? '\n' : '');
    return {changes:{from:range.from,to:range.to,insert:before+text+after},range:contentSelection(range, range.from+before.length,range.from+before.length+text.length)};
  }
  let open = markers[kind], close = kind === 'underline' ? '</u>' : open;
  if (kind === 'code') {
    open = close = '`'.repeat(Math.max(0,...Array.from(text.matchAll(/`+/g), match=>match[0].length))+1);
    // A selected code span can be toggled off just like other inline formats.
    const span = text.match(/^(`+)([\s\S]*?)\1$/);
    if (span) { open = close = span[1]; }
  }
  if (text.length >= open.length + close.length && text.startsWith(open) && text.endsWith(close) &&
    (kind!=='italic' || hasItalicMarkers(text.match(/^\*+/)?.[0] || '',text.match(/\*+$/)?.[0] || ''))) {
    const insert = text.slice(open.length,-close.length);
    return {changes:{from:range.from,to:range.to,insert},range:contentSelection(range, range.from,range.from+insert.length)};
  }
  if (range.from >= open.length && state.sliceDoc(range.from-open.length,range.from) === open && state.sliceDoc(range.to,range.to+close.length) === close &&
    (kind!=='italic' || hasItalicMarkers(state.sliceDoc(state.doc.lineAt(range.from).from,range.from),state.sliceDoc(range.to,state.doc.lineAt(range.to).to)))) {
    return {changes:[{from:range.from-open.length,to:range.from},{from:range.to,to:range.to+close.length}],range:contentSelection(range, range.from-open.length,range.to-open.length)};
  }
  if (kind === 'code') {
    const pad = /^`|`$/.test(text) || (/^ .+ $/s.test(text) && text.trim()) ? ' ' : '';
    if (pad && state.sliceDoc(Math.max(0,range.from-open.length-1),range.from) === open+pad && state.sliceDoc(range.to,range.to+close.length+1) === pad+close) {
      return {changes:[{from:range.from-open.length-1,to:range.from},{from:range.to,to:range.to+close.length+1}],range:contentSelection(range, range.from-open.length-1,range.to-open.length-1)};
    }
    const from = range.from + open.length + pad.length;
    return {changes:{from:range.from,to:range.to,insert:open+pad+text+pad+close},range:contentSelection(range, from,from+text.length)};
  }
  // Whitespace outside emphasis markers keeps Markdown's delimiter rules valid.
  const leading = text.match(/^\s*/)[0].length;
  const trailing = text.length === leading ? 0 : text.match(/\s*$/)[0].length;
  const content = text.slice(leading,text.length-trailing);
  const insert = text.slice(0,leading)+open+content+close+(trailing ? text.slice(-trailing) : '');
  const from = range.from+leading+open.length;
  return {changes:{from:range.from,to:range.to,insert},range:contentSelection(range, from,from+content.length)};
}
function formatSpec(state, kind) {
  let spec;
  if (kind.startsWith('heading') || ['quote','ordered','unordered'].includes(kind)) {
    const lines = new Map();
    for (const range of state.selection.ranges) {
      const first = state.doc.lineAt(range.from).number;
      const last = state.doc.lineAt(range.to > range.from && state.doc.lineAt(range.to).from === range.to ? range.to-1 : range.to).number;
      for (let n=first;n<=last;n++) lines.set(n,state.doc.line(n));
    }
    const pattern = kind.startsWith('heading') ? /^#{1,6} / : kind === 'quote' ? /^> / : /^(?:[-+*]|\d+\.) /;
    const prefix = kind.startsWith('heading') ? '#'.repeat(Number(kind.slice(7))) : kind === 'quote' ? '>' : kind === 'ordered' ? '1.' : '-';
    const selected = [...lines.values()].sort((a,b)=>a.from-b.from).map(line => {
      const quote = kind === 'quote' ? '' : quotePrefix(line.text);
      const indent = kind === 'quote' ? '' : line.text.slice(quote.length).match(/^[ \t]*/)[0];
      const offset = quote.length + indent.length;
      return {line,offset,text:line.text.slice(offset),level:quote+indent};
    });
    const remove = prefix && selected.every(item => kind === 'ordered' ? /^\d+\. /.test(item.text) : item.text.startsWith(prefix+' '));
    const counters = new Map();
    const prefixEdits = selected.map(({line,offset,text,level}) => {
      const number = (counters.get(level) || 0) + 1; counters.set(level,number);
      return {from:line.from+offset,to:line.from+offset+(text.match(pattern)?.[0].length || 0),insert:remove || !prefix ? '' : (kind==='ordered' ? `${number}.` : prefix)+' '};
    });
    const changes = state.changes(prefixEdits);
    const contentStarts = new Map();
    for (const edit of prefixEdits) {
      if (edit.from !== edit.to || edit.insert.length) {
        contentStarts.set(state.doc.lineAt(edit.from).number, edit.to);
      }
    }

    // The start of a replaced marker maps to its left edge in CodeMirror.
    // Anchor the caret to the original body, even inside a marker or its indentation.
    const ranges = state.selection.ranges.map(range => {
      const firstLine = state.doc.lineAt(range.from);
      const bodyStart = contentStarts.get(firstLine.number) ?? range.from;
      const from = changes.mapPos(Math.max(range.from, bodyStart), 1);
      if (range.empty) return EditorSelection.cursor(from);
      const to = Math.max(from, changes.mapPos(range.to, -1));
      return contentSelection(range, from, to);
    });
    spec = {changes, selection:EditorSelection.create(ranges, state.selection.mainIndex)};
  } else spec = state.changeByRange(range => inlineChange(state,range,kind));
  return spec;
}
export function formatMarkdown(view, kind) {
  if (view.state.readOnly || view.composing) return false;
  const state = view.state, paragraph = activeParagraph(state);
  let spec;
  if (paragraph?.continuation) {
    const planned = paragraph.continuation.state;
    const formatted = planned.update(formatSpec(planned,kind));
    if (!formatted.docChanged) return true;
    spec = commitContinuation(state,formatted);
  } else if (paragraph) {
    // A block shortcut belongs to the new paragraph, even when its source
    // insertion point is still on the preceding title or formula.
    const empty = EditorState.create();
    const draft = empty.update(formatSpec(empty, kind));
    if (!draft.docChanged) return true;
    const {anchor, head} = draft.newSelection.main;
    spec = {changes:{from:paragraph.pos, insert:draft.newDoc},
      selection:{anchor:paragraph.pos + anchor, head:paragraph.pos + head}};
  } else spec = formatSpec(state, kind);
  const formatted = state.update({...spec, effects:[...(spec.effects || []),editingBlock.of(true)],
    annotations:isolateHistory.of('full'), scrollIntoView:true, userEvent:'input.format'});
  view.dispatch(formatted);
  // History otherwise reconstructs the redo selection from the old offsets.
  // Record the actual typing position for wrappers, placeholders and replaced prefixes.
  if (formatted.docChanged && !formatted.newSelection.eq(state.selection.map(formatted.changes, 1))) {
    view.dispatch(view.state.update({selection:formatted.newSelection, userEvent:'select.format'}));
  }
  return true;
}

let helpId = 0;
export class MarkdownShortcuts {
  constructor(studio, localFiles) {
    this.studio = studio;
    this.localFiles = localFiles;
    this.extension = Prec.high(keymap.of([
      ...markdownShortcuts.map(([key,,kind]) => ({key,run:view=>formatMarkdown(view,kind)})),
      {key:'Mod-Shift-z',run:redo},
      {key:'F1',run:()=>{this.open();return true;}}
    ]));
  }
  open() {
    if (this.dialog?.open) return;
    const dialog = this.dialog = element('dialog','studio-dialog studio-shortcut-help');
    const header = element('div','studio-shortcut-head');
    const title = element('h2','','快捷键');
    title.id = `studio-shortcuts-${++helpId}`; title.tabIndex = -1;
    dialog.setAttribute('aria-labelledby',title.id);
    const platform = element('div','studio-shortcut-platform');
    platform.setAttribute('role','radiogroup'); platform.setAttribute('aria-label','快捷键系统');
    let selectedPlatform = this.platform || (/Mac|iPhone|iPad/.test(navigator.platform) ? 'mac' : 'win');
    platform.dataset.platform = selectedPlatform;
    for (const [value,text] of [['win','Win'],['mac','Mac']]) {
      const label = element('label'), input = element('input');
      input.type='radio'; input.name=title.id+'-platform'; input.value=value;
      input.checked=value===selectedPlatform;
      label.append(input,element('span','',text)); platform.append(label);
      input.addEventListener('change',()=>{
        if (!input.checked) return;
        selectedPlatform=this.platform=value; platform.dataset.platform=value; update();
      });
    }
    const close = button('×',()=>dialog.close()); close.setAttribute('aria-label','关闭快捷键说明');
    header.append(title,platform,close);
    const table = element('table');
    const rows = [...markdownShortcuts.map(([key,label])=>[key,label]),['Mod-f','查找 / 替换'],['Mod-z','撤销'],['Mod-Shift-z','重做'],['Mod-s','保存'],['F1','快捷键帮助']];
    if (this.localFiles) rows.push(['Mod-o','打开文件'],['Mod-Shift-s','另存为']);
    const keys = rows.map(([key,label])=>{
      const row=element('tr'), name=element('td','',label), cell=element('td'), keycap=element('kbd');
      cell.append(keycap); row.append(name,cell); table.append(row); return [key,keycap];
    });
    const update = () => {for (const [key,node] of keys) node.textContent = key.split('-').map(part=>part==='Mod' ? (selectedPlatform==='mac' ? '⌘' : 'Ctrl') : part==='Shift' && selectedPlatform==='mac' ? '⇧' : part.toUpperCase()).join(' + ');};
    update();
    dialog.append(header,table);
    dialog.addEventListener('close',()=>{dialog.remove();this.dialog=null;},{once:true});
    this.studio.root.append(dialog); dialog.showModal(); title.focus();
  }
  destroy() { this.dialog?.remove(); this.dialog=null; }
}
