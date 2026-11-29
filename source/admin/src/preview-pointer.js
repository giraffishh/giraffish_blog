import {EditorSelection} from '@codemirror/state';
import {EditorView, ViewPlugin} from '@codemirror/view';
import {livePreview, editingBlock, previewPointer, headingOnLine, previewHeading, blockAt, quoteGap,
  activateParagraph, prepareParagraph, previewScrollSnapshot} from './preview-state.js';

const pointerSessions = new WeakMap();

function measurePreviewBlock(view,node) {
  const from=view.posAtDOM(node),block=blockAt(view.state.field(livePreview).blocks,from);
  const child=node.firstElementChild;
  // Headings use shared CSS. Only ordinary single-line paragraphs need a
  // measured minimum height when inline media changes their rendered height.
  if (!block || child?.tagName !== 'P' || node.children.length !== 1 ||
      view.state.doc.lineAt(from).number !== view.state.doc.lineAt(block.to).number ||
      !child.querySelector('img, svg, math, .katex, video, iframe')) return null;
  const style=getComputedStyle(child);
  return {from,to:block.to,style:`box-sizing:border-box;min-height:${node.getBoundingClientRect().height}px;font-size:${style.fontSize};font-weight:${style.fontWeight};line-height:${style.lineHeight};padding-top:${style.marginTop};padding-bottom:${style.marginBottom}`};
}

export function copyPreviewMarkdown(text,state) {
  const preview=state.field(livePreview,false);
  if (!preview?.enabled || state.selection.ranges.every(range=>range.empty)) return text;
  return state.selection.ranges.map(range=>{
    let {from,to}=range;
    for(const block of preview.blocks) {
      if(block.to<from || block.from>to) continue;
      const heading=previewHeading(state,block);
      if(heading && from<=heading.contentFrom && to>=heading.contentTo && heading.contentTo>heading.contentFrom) {
        from=Math.min(from,heading.from);to=Math.max(to,heading.to);
      }
    }
    return state.sliceDoc(from,to);
  }).join(state.lineBreak);
}
// Text maps are immutable for the lifetime of a rendered widget. Build the
// decoded source boundaries once, then share them for hit testing and painting.
const textMaps = new WeakMap();
const ignoredText = '.studio-code-toolbar, .studio-heading-syntax, .katex-mathml, script, style';
function decodePreviewEntity(value) {
  const element=document.createElement('textarea');
  element.innerHTML=value;
  return element.value;
}
function lowerBound(values,position) {
  let low=0,high=values.length;
  while(low<high) {const mid=(low+high)>>>1;if(values[mid]<position) low=mid+1;else high=mid;}
  return low;
}
export function createRenderedTextMap(source,texts,decodeEntity=decodePreviewEntity) {
  const normalize=text=>text.replace(/[“”]/g,'"').replace(/[‘’]/g,"'").replace(/\u00a0/g,' ');
  let normalized='';
  const boundaries=[0];
  const literalOnly=texts.every(entry=>typeof entry!=='string' && entry.literal);
  for(const part of source.matchAll(/\\[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]|&(?:#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);|[\s\S]/gi)) {
    const raw=part[0];
    const text=literalOnly ? raw : normalize(raw.length>1 && raw[0]==='\\' ? raw.slice(1) : raw.length>1 && raw[0]==='&' ? decodeEntity(raw) : raw);
    normalized+=text;
    for(let i=0;i<text.length;i++) boundaries.push(literalOnly ? part.index+i+1 : i===text.length-1 ? part.index+raw.length : part.index);
  }
  let cursor=0;
  const segments=texts.map(entry=>{
    const {text,literal=false}=typeof entry==='string' ? {text:entry} : entry;
    const at=literal ? source.indexOf(text,cursor) : normalized.indexOf(normalize(text),lowerBound(boundaries,cursor));
    if(at<0 || (!literal && !text.trim())) return [cursor];
    const offsets=literal ? Array.from({length:text.length+1},(_,i)=>at+i) : boundaries.slice(at,at+text.length+1);
    cursor=offsets.at(-1);
    return offsets;
  });
  return {
    sourceOffset(index,offset) {
      const segment=segments[index];
      return segment ? segment[Math.max(0,Math.min(segment.length-1,offset))] : 0;
    },
    textPoint(position) {
      for(let index=0;index<segments.length;index++) {
        const segment=segments[index];
        if(segment.length>1 && position>=segment[0] && position<=segment.at(-1)) {
          return {index,offset:Math.min(segment.length-1,lowerBound(segment,position))};
        }
      }
      return null;
    }
  };
}
function widgetTextNodes(widget) {
  const nodes=[],walker=widget.ownerDocument.createTreeWalker(widget,NodeFilter.SHOW_TEXT);
  while(walker.nextNode()) {
    const node=walker.currentNode;
    if((node.textContent.trim() || node.parentElement.closest('code')) && !node.parentElement.closest(ignoredText)) nodes.push(node);
  }
  return nodes;
}

function widgetTextMap(view,widget) {
  const from=view.posAtDOM(widget),block=blockAt(view.state.field(livePreview).blocks,from);
  if(!block || block.from!==from) return null;
  let cached=textMaps.get(widget);
  if(cached?.block===block) return cached;
  const hitNodes=widgetTextNodes(widget);
  const nodes=hitNodes.filter(node=>!node.parentElement.closest('.katex'));
  const map=createRenderedTextMap(view.state.sliceDoc(block.from,block.to),nodes.map(node=>({text:node.textContent,literal:!!node.parentElement.closest('code')})));
  cached={block,nodes,hitNodes,map};textMaps.set(widget,cached);
  return cached;
}
function textPointAt(widget,x,y,nodes=widgetTextNodes(widget)) {
  const range=widget.ownerDocument.createRange();
  let best=null, distance=Infinity;
  for(const node of nodes) {
    range.selectNodeContents(node);
    for(const rect of range.getClientRects()) {
      const gap=Math.max(rect.top-y,0,y-rect.bottom)*10000 + Math.max(rect.left-x,0,x-rect.right);
      if(gap<distance) {distance=gap;best=node;}
    }
  }
  if(!best) return {node:widget,offset:0};
  let low=0, high=best.length;
  while(low<high) {
    const mid=(low+high)>>>1;
    range.setStart(best,mid);range.setEnd(best,mid+1);
    const rect=range.getBoundingClientRect();
    if(y>rect.bottom || (y>=rect.top && x>(rect.left+rect.right)/2)) low=mid+1;
    else high=mid;
  }
  return {node:best,offset:low};
}
function quoteMarginPoint(view, element, y) {
  const rendered = element.firstElementChild?.matches('blockquote') && element.matches('.studio-rendered-editable');
  const editable = element.matches('.studio-quote-first,.studio-quote-last');
  if (!rendered && !editable) return null;
  const rect = element.getBoundingClientRect();
  const box = rendered ? element.firstElementChild.getBoundingClientRect() : rect;
  const inset = editable && getComputedStyle(element, '::before');
  let side;
  if ((rendered || element.matches('.studio-quote-first')) && y < box.top + (editable ? parseFloat(inset.top) : 0)) side = -1;
  else if ((rendered || element.matches('.studio-quote-last')) && y >= box.bottom - (editable ? parseFloat(inset.bottom) : 0)) side = 1;
  else return null;
  const state = view.state, from = view.posAtDOM(element, 0);
  const edge = rendered && side > 0 ? blockAt(state.field(livePreview).blocks, from)?.to : from;
  if (edge == null) return null;
  const n = state.doc.lineAt(edge).number + side;
  if (n < 1 || n > state.doc.lines) return null;
  const line = state.doc.line(n);
  if (!quoteGap(state, line)) return null;
  return {...view.domAtPos(line.from), pos:line.from};
}
function pointerPoint(view,event) {
  const doc = view.dom.ownerDocument, rect = view.scrollDOM.getBoundingClientRect();
  const x = Math.max(rect.left+1,Math.min(rect.right-16,event.clientX));
  const y = Math.max(rect.top+1,Math.min(rect.bottom-1,event.clientY));
  const hit=doc.elementFromPoint(x,y);
  if (hit?.closest('.studio-writing-row')) {
    const paragraph = view.state.field(livePreview).paragraph;
    if (paragraph) return {node:hit,offset:0,pos:paragraph.pos,pendingParagraph:true};
  }
  const end = view.state.doc.length;
  if ((hit === view.contentDOM || hit === view.scrollDOM) &&
      event.clientY >= view.documentTop + view.lineBlockAt(end).bottom) {
    return {...view.domAtPos(end), pos:end, belowDocument:true};
  }
  const quoteLine = hit?.closest('.studio-quote-line');
  const widget = hit?.closest('.studio-rendered-editable');
  const quoteElement = quoteLine || widget;
  const gap = quoteElement && quoteMarginPoint(view, quoteElement, y);
  if (gap) return gap;
  if (quoteLine) {
    const line = view.state.doc.lineAt(view.posAtDOM(quoteLine, 0));
    const pos = line.from + Number(quoteLine.dataset.quotePrefix);
    const textLeft = quoteLine.getBoundingClientRect().left + parseFloat(getComputedStyle(quoteLine).paddingLeft);
    if (pos === line.to || x <= textLeft) return {...view.domAtPos(pos, 1), pos};
  }
  const headingLine=hit?.closest('.studio-preview-heading');
  if (headingLine) {
    const line = view.state.doc.lineAt(view.posAtDOM(headingLine, 0));
    const heading = headingOnLine(line);
    if (heading && heading.contentFrom === heading.contentTo) {
      const pos = heading.contentFrom;
      return {...view.domAtPos(pos, -1), pos, needsHeadingSpace:pos === heading.markerEnd};
    }
  }
  if(headingLine && !hit.closest('.studio-heading-syntax')) {
    const point=textPointAt(headingLine,x,y);
    return {...point,pos:view.posAtDOM(point.node,point.offset)};
  }
  if (widget && view.contentDOM.contains(widget)) {
    const blank = hit.closest('.studio-quote-blank[data-quote-row]');
    if (blank) {
      const start = view.posAtDOM(widget);
      const number = view.state.doc.lineAt(start).number + Number(blank.dataset.quoteRow);
      if (Number.isInteger(number) && number >= 1 && number <= view.state.doc.lines) {
        const line = view.state.doc.line(number);
        const block = blockAt(view.state.field(livePreview).blocks, start);
        if (block && line.from >= start && line.to <= block.to && /^[\t ]*(?:>[\t ]*)+$/.test(line.text)) {
          return {node:blank, offset:0, pos:line.to};
        }
      }
    }
    const cached=widgetTextMap(view,widget),point=textPointAt(widget,x,y,cached?.hitNodes);
    const from=cached?.block.from ?? view.posAtDOM(widget),index=cached?.nodes.indexOf(point.node) ?? -1;
    const pos=index>=0 ? from+cached.map.sourceOffset(index,point.offset)
      : (y<widget.getBoundingClientRect().top+widget.getBoundingClientRect().height/2 ? from : cached?.block.to ?? from);
    return {...point,pos};
  }
  const caret = doc.caretPositionFromPoint?.(x,y);
  const range = !caret && doc.caretRangeFromPoint?.(x,y);
  const node = caret?.offsetNode || range?.startContainer;
  const offset = caret?.offset ?? range?.startOffset;
  if (!node || !view.contentDOM.contains(node)) {
    const pos = view.posAtCoords({x,y},false) ?? view.state.selection.main.head;
    return {...view.domAtPos(pos),pos};
  }
  return {node,offset,pos:view.posAtDOM(node,offset)};
}
function pointAtSource(view,pos) {
  for(const widget of view.contentDOM.querySelectorAll('.studio-rendered-editable')) {
    const from=view.posAtDOM(widget),block=blockAt(view.state.field(livePreview).blocks,from);
    if(!block || pos<from || pos>block.to) continue;
    const cached=widgetTextMap(view,widget),point=cached?.map.textPoint(pos-from);
    if(point) return {node:cached.nodes[point.index],offset:point.offset,pos};
  }
  return {...view.domAtPos(pos),pos};
}
const highlightName='studio-preview-selection';
let highlightOwner=null;
function clearPointerSelection(view) {
  if(highlightOwner!==view) return;
  globalThis.CSS?.highlights?.delete(highlightName);
  highlightOwner=null;
}
function disposePointerSession(view) {
  const session=pointerSessions.get(view);
  if(!session) return;
  session.abort.abort();
  view.dom.ownerDocument.defaultView.cancelAnimationFrame(session.paintFrame);
  pointerSessions.delete(view);
}
function paintPointerSelection(view,session) {
  if(pointerSessions.get(view)!==session || !view.dom.isConnected || !view.state.field(livePreview).pointerFrozen ||
    !globalThis.CSS?.highlights || !globalThis.Highlight) return;
  const ranges=[];
  for(const selection of view.state.selection.ranges) {
    if(selection.empty) continue;
    const resolve=pos=>{
      const point=[session.anchor,session.head].find(point=>point?.pos===pos && view.contentDOM.contains(point.node));
      return point || pointAtSource(view,pos);
    };
    const first=resolve(selection.from),last=resolve(selection.to),range=view.dom.ownerDocument.createRange();
    // Include only the mounted portion of a selection spanning virtualized blocks.
    if(view.contentDOM.contains(first.node)) range.setStart(first.node,first.offset);else range.setStart(view.contentDOM,0);
    if(view.contentDOM.contains(last.node)) range.setEnd(last.node,last.offset);else range.setEnd(view.contentDOM,view.contentDOM.childNodes.length);
    ranges.push(range);
  }
  if(!ranges.length) {clearPointerSelection(view);return;}
  CSS.highlights.set(highlightName,new Highlight(...ranges));highlightOwner=view;
}
function schedulePointerPaint(view,session) {
  if(session.paintFrame) return;
  session.paintFrame=view.dom.ownerDocument.defaultView.requestAnimationFrame(()=>{
    session.paintFrame=0;paintPointerSelection(view,session);
  });
}
export function previewSelectionRange(state,anchor,head,clicks=1) {
  const forward=anchor<=head;
  if(clicks===2) {
    const first=state.wordAt(anchor),last=state.wordAt(head);
    if(first && last) return EditorSelection.range(forward?first.from:first.to,forward?last.to:last.from);
  } else if(clicks>=3) {
    const first=state.doc.lineAt(anchor),last=state.doc.lineAt(head);
    return EditorSelection.range(forward?first.from:first.to,forward?last.to:last.from);
  }
  return EditorSelection.range(anchor,head);
}
// Start a paragraph after the final block, or reuse the trailing writing space.
export function continueAtDocumentEnd(view) {
  if (view.state.readOnly) view.dispatch({selection:{anchor:view.state.doc.length}});
  else prepareParagraph(view, view.state.doc.length, 1);
  view.focus();
}

function finishPreviewPointer(view,session,click) {
  if (!view.dom.isConnected || pointerSessions.get(view)!==session) return;
  session.abort.abort();
  if (!click) {view.dispatch({effects:previewPointer.of({active:false})});return;}
  if (session.head.pendingParagraph) {
    activateParagraph(view);
    view.focus();
    return;
  }
  if (session.anchor.belowDocument && session.head.belowDocument) {
    continueAtDocumentEnd(view);
    return;
  }
  const pos=session.head.pos;
  const point=view.contentDOM.contains(session.head.node) ? session.head : pointAtSource(view,pos);
  const element=point.node.nodeType===1 ? point.node : point.node.parentElement;
  const node=element?.closest('.studio-rendered-editable');
  const layout=node ? measurePreviewBlock(view,node) : null;
  // Preserve the reading position across the layout change. A rendered glyph
  // and its Markdown caret can be several lines apart, particularly inside math.
  const effects=[session.head.needsHeadingSpace ? view.scrollSnapshot() : previewScrollSnapshot(view),
    editingBlock.of(true),previewPointer.of({active:false,edit:true,layout})];
  if (session.head.needsHeadingSpace && !view.state.readOnly) {
    view.dispatch({changes:{from:pos, insert:' '}, selection:{anchor:pos + 1}, effects, userEvent:'input'});
  } else {
    view.dispatch({selection:{anchor:pos}, effects});
  }
  view.focus();
}
const previewMouseSelection = EditorView.mouseSelectionStyle.of((view,event) => {
  if (event.button!==0 || !view.state.field(livePreview).enabled ||
    event.target.closest?.('a,summary,button,input,iframe,select,textarea,.cm-gutters')) return null;
  const point = pointerPoint(view,event), original = view.state.selection;
  const previous = pointerSessions.get(view);
  disposePointerSession(view);
  const anchor = event.shiftKey ? previous?.anchor || pointAtSource(view,original.main.anchor) : point;
  const session = {abort:new AbortController(),anchor,head:point,moved:false,paintFrame:0};
  pointerSessions.set(view,session);
  view.dispatch({selection:{anchor:point.pos},effects:previewPointer.of({active:true})});
  const finish = up => queueMicrotask(()=>finishPreviewPointer(view,session,
    up.type==='mouseup' && !session.moved && !event.shiftKey && event.detail<2));
  view.dom.ownerDocument.addEventListener('mouseup',finish,{once:true,signal:session.abort.signal});
  view.dom.ownerDocument.defaultView.addEventListener('blur',finish,{once:true,signal:session.abort.signal});
  return {
    get(move,extend,multiple) {
      session.moved ||= Math.hypot(move.clientX-event.clientX,move.clientY-event.clientY)>4;
      session.head = pointerPoint(view,move);
      const range=previewSelectionRange(view.state,anchor.pos,session.head.pos,event.detail);
      if(event.detail>=2) {
        session.anchor=pointAtSource(view,range.anchor);session.head=pointAtSource(view,range.head);
      }
      schedulePointerPaint(view,session);
      return multiple ? original.addRange(range) : EditorSelection.create([range]);
    },
    update(update) {
      if (update.docChanged) disposePointerSession(view);
    }
  };
});

function releasePointerSelection(view) {
  if(view.state.field(livePreview).pointerFrozen) view.dispatch({effects:previewPointer.of({active:false,edit:true})});
}
export const liveFocus = [EditorView.clipboardOutputFilter.of(copyPreviewMarkdown), previewMouseSelection, EditorView.domEventHandlers({
  compositionstart(event,view) { releasePointerSelection(view);return false; },
  keydown(event,view) {
    const preview=view.state.field(livePreview);
    if (!event.isComposing && !view.composing && event.keyCode!==229 && preview.pointerFrozen && !['Control','Meta','Shift','Alt'].includes(event.key) &&
      !((event.ctrlKey || event.metaKey) && event.key.toLowerCase()==='c')) {
      releasePointerSelection(view);
    }
    return false;
  },
  focus(event, view) {
    if (event.target !== view.contentDOM) return;
    queueMicrotask(() => {
      if (view.dom.isConnected && view.hasFocus) view.dispatch({
        effects: editingBlock.of(true)
      });
    });
  },
  blur(event, view) {
    queueMicrotask(() => {
      if (view.dom.isConnected && !view.hasFocus) view.dispatch({
        effects: [editingBlock.of(false),previewScrollSnapshot(view)]
      });
    });
  }
}), ViewPlugin.fromClass(class {
  constructor(view) { this.view=view; }
  update(update) {
    const preview=update.state.field(livePreview);
    const painted=preview.pointerFrozen && !!globalThis.CSS?.highlights && !!globalThis.Highlight;
    update.view.dom.classList.toggle('studio-preview-selecting',painted);
    if(!preview.pointerFrozen) {
      clearPointerSelection(this.view);disposePointerSession(this.view);
    } else if(update.selectionSet || update.viewportChanged || update.geometryChanged) {
      const session=pointerSessions.get(this.view);
      if(session) schedulePointerPaint(this.view,session);
    }
  }
  destroy() { disposePointerSession(this.view);clearPointerSelection(this.view); }
})];
