import {syntaxTree} from '@codemirror/language';

const layouts = new WeakMap();
const isProse = (state,node) => node.name === 'Paragraph' &&
  !/^ {0,3}(?:\$\$|\\\[|{%)/.test(state.doc.lineAt(node.from).text);

// One source separator is represented by block margins. Additional blank
// lines remain editable rows. Selection, focus and navigation never change this.
export function previewLayout(state, blocks) {
  const tree = syntaxTree(state), cached = layouts.get(state.doc);
  if (cached?.tree === tree && cached.blocks === blocks) return cached;
  const rows = new Map(), paragraphs = [], listEnds = new Set(), before = new Set(), after = new Set();
  const nodes = [];
  for (let node=tree.topNode.firstChild; node; node=node.nextSibling) {
    nodes.push(node);
  }
  // The incremental syntax parser may not have reached an off-screen block.
  // Use its last complete render until the source parser covers that region.
  const parsedEnd = nodes.at(-1)?.to ?? 0;
  for (const block of blocks) {
    if (block.dirty || block.from < parsedEnd || block.to > state.doc.length) continue;
    const tag = block.html.match(/^<(\w+)/)?.[1];
    const name = {p:'Paragraph',blockquote:'Blockquote',ul:'BulletList',ol:'OrderedList'}[tag] || 'RenderedBlock';
    nodes.push({from:block.from,to:block.to,name});
  }
  for (const node of nodes) if (isProse(state,node)) paragraphs.push({
    from:state.doc.lineAt(node.from).from,to:state.doc.lineAt(node.to).from
  });
  for (const node of nodes) if (['BulletList','OrderedList'].includes(node.name)) {
    listEnds.add(state.doc.lineAt(node.to).from);
  }
  let previous;
  for (const node of nodes) {
    const first = state.doc.lineAt(node.from);
    const end = previous && state.doc.lineAt(previous.to);
    const quotePair = previous?.name === 'Blockquote' && node.name === 'Blockquote';
    const relatedQuote = previous && (quotePair ||
      previous.name === 'Blockquote' && isProse(state,node) ||
      node.name === 'Blockquote' && isProse(state,previous));
    if (relatedQuote) {
      before.add(first.from);
      after.add(end.from);
    }
    const start = end ? end.number + (quotePair ? 1 : 2) : 1;
    for (let n=start;n<first.number;n++) {
      const line=state.doc.line(n);
      if (!line.text.trim()) rows.set(line.from,'paragraph');
    }
    previous=node;
  }
  const end = previous && state.doc.lineAt(previous.to);
  for (let n=end ? end.number+2 : 1;n<=state.doc.lines;n++) {
    const line=state.doc.line(n);
    if (!line.text.trim()) rows.set(line.from,'paragraph');
  }
  // Code and math own their internal blank rows, including while their widget
  // is open. A pending worker response cannot turn a prose separator into code.
  tree.iterate({enter(node) {
    if (node.name === 'Paragraph' && node.node.parent?.name === 'ListItem' && node.node.nextSibling &&
        state.doc.lineAt(node.node.nextSibling.from).number > state.doc.lineAt(node.to).number + 1) {
      listEnds.add(state.doc.lineAt(node.to).from);
    }
    if (!['FencedCode','CodeBlock','HTMLBlock'].includes(node.name)) return;
    for (let n=state.doc.lineAt(node.from).number;n<=state.doc.lineAt(node.to).number;n++) {
      const line=state.doc.line(n);
      if (!line.text.trim()) rows.set(line.from,'literal');
    }
    return false;
  }});
  for (const block of blocks) {
    if (block.to > state.doc.length) continue;
    const first=state.doc.lineAt(block.from);
    if (!/^(?:\$\$|\\\[)$/.test(first.text.trim())) continue;
    for (let i=paragraphs.length-1;i>=0;i--) {
      if (paragraphs[i].from >= block.from && paragraphs[i].from <= block.to) paragraphs.splice(i,1);
    }
    for (let n=first.number+1;n<state.doc.lineAt(block.to).number;n++) {
      const line=state.doc.line(n);
      if (!line.text.trim()) rows.set(line.from,'literal');
    }
  }
  const layout = {tree,blocks,rows,paragraphs,listEnds,before,after};
  layouts.set(state.doc,layout);
  return layout;
}
