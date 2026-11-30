await import('./check-local-document.mjs');
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {lazyGateway} from './build-adapters.mjs';
import {DocumentAnalysis,markdown} from './src/document.js';
import {collectArticleImages,articleRecord} from './src/article-record.js';
import {mediaCatalog,filterMedia} from './src/media-catalog.js';
import {modeAtRatio,dividerRatio} from './src/layout-utils.js';

const toolbar=await import('./src/toolbar-bridge.js');
toolbar.configureToolbar({show_preview_links:false});assert.equal(toolbar.previewLinksEnabled,false);
toolbar.configureToolbar({});assert.equal(toolbar.previewLinksEnabled,true);
toolbar.configureToolbar({collections:[
  {name:'posts',fields:[{name:'body',widget:'studio-markdown'}]},
  {name:'pages',files:[{name:'about',fields:[{name:'body',widget:'studio-markdown'}]}]},
  {name:'settings',fields:[{name:'title',widget:'string'}]}
]});
for (const name of ['posts','pages']) assert.equal(toolbar.usesStudioEditor({get:()=>name}),true);
assert.equal(toolbar.usesStudioEditor({get:()=> 'settings'}),false);
toolbar.configureToolbar({collections:[]});
assert.equal(toolbar.usesStudioEditor({get:()=> 'posts'}),false);


const gateway=await readFile(new URL('./node_modules/decap-cms-backend-git-gateway/dist/esm/implementation.js',import.meta.url),'utf8');
const lazy=lazyGateway(gateway);
for(const provider of ['github','gitlab','bitbucket']) {
  assert.ok(lazy.includes(`import('decap-cms-backend-${provider}')`));
  assert.ok(!lazy.includes(`from 'decap-cms-backend-${provider}'`));
}
assert.ok(lazy.includes('await this.api.hasWriteAccess()'));
assert.throws(()=>lazyGateway(gateway.replace("if (this.backendType === 'github') {",'if (unexpected) {')));

const parser=new DocumentAnalysis();
const body='# 标题\n\n正文 $x^2$\n\n{% fold info @详情 %}\n内容\n{% endfold %}\n\n<iframe src="/widgets/demo.html"></iframe>';
const first=parser.analyze(body);
assert.ok(first.blocks.some(block=>block.html.includes('katex')));
assert.ok(first.blocks.some(block=>block.html.includes('details')));
assert.ok(first.blocks.some(block=>block.html.includes('iframe')));
assert.equal(first.blocks,parser.analyze(body).blocks);
assert.equal(parser.analyze(body,false).blocks,undefined);
assert.notEqual(first.blocks,parser.analyze(body+'\n新内容').blocks);
assert.equal(first.headings[0].text,'标题');
assert.ok(markdown.render('**粗体**').includes('<strong>粗体</strong>'));
const fences=[
  ['python','def greet(name):\n    return "hello"'],['C++','int main() { return 42; }'],
  ['java','public class Demo { int value = 2; }'],['postgresql','SELECT * FROM users WHERE id = 1;'],
  ['bash','if true; then echo "hello"; fi'],['powershell','function Test { return "hello" }'],
  ['javascript','const value = "hello";'],['json','{"value":42}'],['yaml','value: true'],
  ['r','function(x) { return(42) }'],['html','<div class="card">hello</div>']
];
for(const [language,code] of fences) {
  const rendered=markdown.render('~~~'+language+'\n'+code+'\n~~~');
  assert.match(rendered,/class="hljs-/,'Missing rendered highlighting: '+language);
}
assert.ok(!markdown.render('~~~text\nSELECT * FROM users\n~~~').includes('hljs-'));
const escaped=markdown.render('~~~unknown\n<script>alert(1)</script>\n~~~');
assert.ok(escaped.includes('&lt;script&gt;'));assert.ok(!escaped.includes('<script>'));
const {highlightCode}=await import('./src/code-highlight.js');
assert.equal(highlightCode('x'.repeat(100001),'python'),'');
const {sourceCodeLanguage}=await import('./src/source-code.js');
const {highlightTree,classHighlighter}=await import('@lezer/highlight');
const {EditorState}=await import('@codemirror/state');
const {ensureSyntaxTree}=await import('@codemirror/language');
const {markdown:sourceMarkdown}=await import('@codemirror/lang-markdown');
for(const [language,code] of fences) {
  const doc='~~~'+language+'\n'+code+'\n~~~';
  const state=EditorState.create({doc,extensions:[sourceMarkdown({codeLanguages:sourceCodeLanguage})]});
  const ranges=[];
  highlightTree(ensureSyntaxTree(state,doc.length,1000),classHighlighter,(from,to,classes)=>{
    if(from>doc.indexOf('\n')&&to<doc.lastIndexOf('\n'))ranges.push(classes);
  });
  assert.ok(ranges.length,'Missing source highlighting: '+language);
}


// Widget ranges must match CodeMirror's normalized document, including CRLF files.
{
  const {renderBlocks} = await import('./src/document.js');
  const text = '## 标题\n\n中文正文 😀\n\n***\n\n$$\nh_t=f(h_{t-1})\n$$\n\n末尾';
  const expected = renderBlocks(text);
  for (const separator of ['\r\n', '\r']) {
    const original = text.replaceAll('\n', separator);
    const editorText = EditorState.create({doc:original}).doc.toString();
    const blocks = renderBlocks(original);
    assert.equal(editorText, text);
    assert.deepEqual(blocks, expected);
    let cursor = 0;
    for (const block of blocks) {
      assert.equal(editorText.slice(cursor, block.from).trim(), '');
      assert.ok(block.to <= editorText.length);
      cursor = block.to;
    }
    assert.equal(editorText.slice(cursor).trim(), '');
  }
  for (const source of ['行内 \\(x_t\\) 与行末', 'Policy \\[ a_t=\\pi_\\theta(z_t) \\]，概率分布', '\\[\nx_t=1\n\n+y_t\n\\]']) {
    assert.match(markdown.render(source), /class="katex"/);
    assert.ok(!markdown.render(source).includes('katex-error'));
  }
  const standalone = renderBlocks('前文\n\\[\nx_t=1\n\\]\n后文');
  assert.equal(standalone.length, 3);
  assert.deepEqual(standalone.map(b=>b.line), [1,2,5]);
  for (const source of ['`\\(x\\)`', '~~~tex\n\\[x\\]\n~~~', '    \\[x\\]', '\\\\[x\\]', '\\[not closed']) {
    assert.ok(!markdown.render(source).includes('class="katex"'), source);
  }
  assert.match(markdown.render('**SimNorm: **正文'), /\*\*SimNorm: \*\*/);
}
// Format source delimiters without touching literal Markdown or a partial selection.
{
  const {formulaChanges, FormulaFormatter} = await import('./src/formula-formatter.js');
  const {history, undo, redo} = await import('@codemirror/commands');
  const tex = 'Before \\(x\\), \\[y\\] after.\n\n> \\[\n> a+b\n> \\]';
  const dollars = 'Before $x$, $$y$$ after.\n\n> $$\n> a+b\n> $$';
  const literal = '\n\n`$code$`\n\n```tex\n\\(example\\)\n```\n\n    $literal$\n\n\\$5';
  function converted(doc, mode, ranges = []) {
    return EditorState.create({doc}).update({changes:formulaChanges(doc, mode, ranges)}).newDoc.toString();
  }
  assert.equal(converted(tex + literal, 'dollar'), dollars + literal);
  assert.equal(converted(dollars + literal, 'tex'), tex + literal);
  assert.equal(converted(tex, 'dollar', [{from:7,to:12}]), tex.replace('\\(x\\)', '$x$'));
  assert.equal(converted(tex, 'dollar', [{from:8,to:11}]), tex);
  assert.equal(converted('Costs $5 and $10. Then \\( z \\).', 'dollar'), 'Costs $5 and $10. Then $z$.');
  assert.equal((markdown.render(dollars).match(/class="katex-display"/g) || []).length, 2);
  assert.match(markdown.render('$$x$$ after'), /katex-display[\s\S]* after/);
  const adjacent = '\\(x\\)\\(y\\)';
  assert.equal(converted(adjacent, 'dollar'), '$x$$y$');
  assert.equal(converted('$x$$y$', 'tex'), adjacent);
  const formatter = new FormulaFormatter();
  const view = {state:EditorState.create({doc:tex,extensions:[formatter.extension,history()]}), dispatch(tr) {
    view.state = (tr.state ? tr : view.state.update(tr)).state;
  }};
  formatter.mode = 'dollar';
  formatter.convert(view, 'dollar', false);
  assert.equal(view.state.doc.toString(), dollars);
  view.dispatch({changes:{from:view.state.doc.length,insert:'\n\n\\(new\\)'},userEvent:'input.paste'});
  assert.equal(view.state.doc.toString(), dollars+'\n\n$new$');
  undo(view); assert.equal(view.state.doc.toString(), dollars);
  redo(view); assert.equal(view.state.doc.toString(), dollars+'\n\n$new$');
  formatter.mode = 'off';
  view.dispatch({changes:{from:0,insert:'\\(raw\\) '},userEvent:'input.paste'});
  assert.ok(view.state.doc.toString().startsWith('\\(raw\\) '));
}
// Delimiter changes update source offsets while retaining rendered math. A real
// edit combined with automatic conversion must still invalidate the edited block.
{
  const {FormulaFormatter} = await import('./src/formula-formatter.js');
  const {livePreview, renderedBlocks, renderMode} = await import('./src/live-preview.js');
  const source = 'First \\(x\\).\n\n$$\ny\n$$';
  const analysis = new DocumentAnalysis();
  const original = analysis.analyze(source);
  const formatter = new FormulaFormatter();
  const view = {
    state:EditorState.create({doc:source, extensions:[formatter.extension, livePreview]}),
    dispatch(spec) { this.state = this.state.update(spec).state; }
  };
  view.dispatch({effects:[renderedBlocks.of(original.blocks), renderMode.of(true)]});
  formatter.convert(view, 'dollar', false);
  const mapped = view.state.field(livePreview).blocks;
  assert.ok(mapped.every(block => !block.dirty));
  assert.equal(view.state.sliceDoc(mapped[1].from, mapped[1].to), '$$\ny\n$$');

  const render = markdown.renderer.render;
  let calls = 0;
  markdown.renderer.render = function(...args) { calls++; return render.apply(this, args); };
  try {
    const converted = analysis.analyze(view.state.doc.toString(), true, true);
    assert.equal(calls, 0, 'Equivalent blocks must not run Markdown or KaTeX rendering again');
    assert.deepEqual(converted.blocks.map(block => block.html), original.blocks.map(block => block.html));
    formatter.mode = 'tex';
    view.dispatch({changes:{from:0,insert:'New '}, userEvent:'input.type'});
    const edited = view.state.field(livePreview).blocks;
    assert.equal(edited[0].dirty, true);
    assert.equal(edited[1].dirty, false);
    const updated = analysis.analyze(view.state.doc.toString(), true, true);
    assert.equal(calls, 1);
    assert.match(updated.blocks[0].html, /New First/);
  } finally {
    markdown.renderer.render = render;
  }
}
// A click below EOF starts one editable paragraph without exposing the final widget.
{
  const {livePreview, renderMode, renderedBlocks, continueAtDocumentEnd} = await import('./src/live-preview.js');
  const {EditorView} = await import('@codemirror/view');
  const hasEndRow = state => state.facet(EditorView.contentAttributes)
    .some(attributes => attributes.class === 'studio-empty-last-line');
  for (const source of ['Final sentence', '### Batch normalisation', '$$\nx=1\n$$', 'Final sentence\n', 'Final sentence\n\n', '']) {
    const blocks = new DocumentAnalysis().analyze(source).blocks;
    const view = {
      state:EditorState.create({doc:source, extensions:[livePreview]}),
      dispatch(spec) { this.state = this.state.update(spec).state; },
      focus() {}
    };
    view.dispatch({effects:[renderMode.of(true), renderedBlocks.of(blocks)]});
    const expected = source ? source.trimEnd() + '\n\n' : '';
    assert.equal(hasEndRow(view.state), source === '' || source.endsWith('\n'));
    for (let click = 0; click < 2; click++) {
      view.dispatch({selection:{anchor:0}});
      continueAtDocumentEnd(view);
      assert.equal(view.state.doc.toString(), source);
      assert.equal(view.state.selection.main.head, source.length);
      const preview = view.state.field(livePreview);
      for (const block of blocks) {
        let stillRendered = false;
        preview.decorations.between(block.from, block.to, (from, to, decoration) => {
          if (from === block.from && to === block.to && decoration.spec.widget) stillRendered = true;
        });
        assert.ok(stillRendered, 'Appending must keep the preceding block rendered');
      }
      assert.equal(hasEndRow(view.state), source === '' || source.endsWith('\n'));
    }
    view.dispatch(view.state.replaceSelection('Next'));
    assert.equal(view.state.doc.toString(), expected + 'Next');
    assert.equal(hasEndRow(view.state), false);
  }
}
// Preparing a paragraph must not trigger formatting or modify the saved document.
{
  const {FormulaFormatter} = await import('./src/formula-formatter.js');
  const {livePreview, renderMode, renderedBlocks, continueAtDocumentEnd} = await import('./src/live-preview.js');
  const source = 'Before \\(x\\).\n\nLast paragraph';
  const formatter = new FormulaFormatter();
  const view = {
    state:EditorState.create({doc:source, extensions:[formatter.extension, livePreview]}),
    dispatch(spec) { this.state = this.state.update(spec).state; },
    focus() {}
  };
  const blocks = new DocumentAnalysis().analyze(source).blocks;
  view.dispatch({effects:[renderedBlocks.of(blocks), renderMode.of(true)]});
  formatter.mode = 'dollar';
  continueAtDocumentEnd(view);
  assert.equal(view.state.doc.toString(), source);
  view.dispatch(view.state.replaceSelection('Next'));
  assert.equal(view.state.doc.toString(), 'Before $x$.\n\nLast paragraph\n\nNext');
}
// Toggle the clicked occurrence while preserving unrelated Fluid parameters.
{
  const {checkboxChange} = await import('./src/live-preview.js');
  function toggle(text, tag, index = 0, count = 1, checked = true) {
    const state = EditorState.create({doc:text, extensions:[sourceMarkdown()]});
    const edit = checkboxChange(state, {from:0, to:text.length}, tag, index, count, checked);
    return edit ? state.update({changes:edit.changes}).newDoc.toString() : text;
  }
  const tag = '{% cb 待办事项,  false , true, false %}';
  const updated = tag.replace('  false ', '  true ');
  assert.equal(toggle('`'+tag+'` '+tag+' '+tag, tag, 1, 2), '`'+tag+'` '+tag+' '+updated);
  assert.equal(toggle(updated, updated, 0, 1, false), tag);
  assert.equal(toggle('{% checkbox 新任务 %}', '{% checkbox 新任务 %}'), '{% checkbox 新任务, true %}');
  for (const locked of ['{% cb 锁定, false, true, true %}', '{% cb false %}']) {
    assert.equal(toggle(locked, locked), locked);
    assert.match(markdown.render(locked), /aria-disabled="true"/);
  }
}
// Vertical navigation skips hidden paragraph separators without changing the
// document, while preserving meaningful blank lines inside editable blocks.
{
  const {livePreview,renderedBlocks,renderMode,editingBlock,moveRenderedLine,movePreviewChar,movePreviewBoundary,previewNewline,previewBackspace}=await import('./src/live-preview.js');
  const {Direction} = await import('@codemirror/view');
  const {EditorSelection}=await import('@codemirror/state');
  const {history,undo,cursorCharLeft,cursorCharRight,selectCharLeft,deleteCharBackward} = await import('@codemirror/commands');
  const doc='## Heading\n\nBody\n\n## Next\n\n$$\nx=1\n$$\n\nEnd';
  const create=(position, document=doc)=>{
    const blocks=new DocumentAnalysis().analyze(document).blocks;
    const view={
      state:EditorState.create({doc:document,selection:{anchor:position},extensions:[sourceMarkdown(),livePreview,history()]}),
      textDirectionAt:()=>Direction.LTR,
      moveByChar:(range,forward)=>EditorSelection.cursor(Math.max(0,Math.min(document.length,range.head+(forward?1:-1)))),
      contentDOM:{getBoundingClientRect:()=>({left:20})},defaultCharacterWidth:8,
      coordsAtPos:position=>{const line=view.state.doc.lineAt(position);return {left:20+(position-line.from)*8,top:line.number*24,bottom:line.number*24+20};},
      posAtCoords:({x,y})=>{const line=view.state.doc.line(Math.max(1,Math.min(view.state.doc.lines,Math.floor(y/24))));return Math.min(line.to,line.from+Math.max(0,Math.round((x-20)/8)));},
      posAndSideAtCoords:coords=>({pos:view.posAtCoords(coords),assoc:1}),
      moveToLineBoundary:(range,forward)=>{const line=view.state.doc.lineAt(range.head);return EditorSelection.cursor(forward?line.to:line.from);},
      moveVertically:()=>assert.fail('Cross-block movement must not use native pixel scanning'),
      dispatch:tr=>{view.state=(tr.state?tr:view.state.update(tr)).state;}
    };
    view.dispatch({effects:[renderedBlocks.of(blocks),renderMode.of(true),editingBlock.of(true)]});
    return view;
  };
  for(const forward of [false,true]) for(const extend of [false,true]) {
    const view=create(forward?3:doc.length);
    const original=view.state.selection.main.anchor;
    const expectedLines = forward ? [3,5,7,8,9,11] : [9,8,7,5,3,1];
    for (const expectedLine of expectedLines) {
      assert.equal(moveRenderedLine(view,forward,extend),true);
      assert.equal(view.state.doc.lineAt(view.state.selection.main.head).number,expectedLine);
      if(extend) assert.equal(view.state.selection.main.anchor,original);
      assert.equal(view.state.field(livePreview).revealed.length,0);
      assert.equal(view.state.doc.toString(),doc);
    }
    view.dispatch({effects:renderMode.of(false)});
    assert.equal(moveRenderedLine(view,forward),false);
  }
  const view=create(3);
  const sameBlock = create(2,'Alpha\n\nBeta');
  const originalDecorations = sameBlock.state.field(livePreview).decorations;
  for (const selection of [{anchor:3},{anchor:1,head:4},{anchor:5}]) {
    sameBlock.dispatch({selection});
    assert.equal(sameBlock.state.field(livePreview).decorations,originalDecorations,
      'Caret/selection motion inside an unchanged block reuses its decorations');
  }
  sameBlock.dispatch({selection:{anchor:8}});
  assert.notEqual(sameBlock.state.field(livePreview).decorations,originalDecorations,
    'Crossing a block boundary still updates the editable block');
  const quoteMovement = create(2,'> Alpha\n> Beta');
  const quoteDecorations = quoteMovement.state.field(livePreview).decorations;
  moveRenderedLine(quoteMovement,true);
  assert.equal(quoteMovement.state.doc.lineAt(quoteMovement.state.selection.main.head).number,2);
  assert.equal(quoteMovement.state.field(livePreview).decorations,quoteDecorations,
    'Moving between already visible quote rows needs no reveal/rebuild cycle');
  view.posAtCoords=()=>doc.length; // Simulate stale/zero-height layout coordinates.
  moveRenderedLine(view,true);
  assert.equal(view.state.selection.main.head,view.state.doc.line(3).to);
  moveRenderedLine(view,true);
  assert.equal(view.state.doc.lineAt(view.state.selection.main.head).number,5);
  view.dispatch({selection:{anchor:3,head:doc.length}});
  moveRenderedLine(view,false);
  assert.equal(view.state.selection.main.head,3,'Up collapses a selection to its start');
  view.moveToLineBoundary=range=>EditorSelection.cursor(range.head+1);
  assert.equal(moveRenderedLine(view,true),false,'Wrapped rows retain native visual navigation');
  view.composing=true;
  assert.equal(moveRenderedLine(view,true),false,'Do not interrupt composition');
  const separated = create(1, 'First\n\n \n\nSecond\n\n');
  for (const n of [3,4,5]) {
    moveRenderedLine(separated,true);
    assert.equal(separated.state.doc.lineAt(separated.state.selection.main.head).number,n);
  }
  assert.equal(separated.state.doc.lineAt(separated.state.selection.main.head).text,'Second');
  let preservesSpacing = false;
  separated.state.field(livePreview).decorations.between(0,separated.state.doc.length,(from,to,decoration)=>{
    if (decoration.spec.class === 'studio-preview-paragraph') preservesSpacing = true;
  });
  assert.ok(preservesSpacing,'Entering a paragraph by keyboard preserves its spacing');

  moveRenderedLine(separated,true);
  assert.equal(separated.state.doc.lineAt(separated.state.selection.main.head).number,7,'Explicit trailing blank rows stay reachable');
  const code = create(9, '```txt\none\n\ntwo\n```');
  moveRenderedLine(code,true);
  assert.equal(code.state.doc.lineAt(code.state.selection.main.head).number,3,'Blank code lines remain navigable');
  moveRenderedLine(code,true);
  assert.equal(code.state.doc.lineAt(code.state.selection.main.head).text,'two');
  const newlyEmpty = create(7, 'First\n\n\nSecond');
  moveRenderedLine(newlyEmpty,false);
  assert.equal(newlyEmpty.state.doc.lineAt(newlyEmpty.state.selection.main.head).text,'First','A newly entered empty paragraph can navigate back to the previous paragraph');
  const pendingParse = create(5, 'First\n\nSecond');
  pendingParse.dispatch({changes:{from:5,insert:'\n\n'},selection:{anchor:7}});
  moveRenderedLine(pendingParse,false);
  assert.equal(pendingParse.state.doc.lineAt(pendingParse.state.selection.main.head).text,'First','New paragraph separators stay hidden while parsing catches up');
  const quoted = '## Title\n\n> QQQ\n> \n> sdf\n\n> > nested\n\nEnd';
  const q = create(quoted.indexOf('sdf'), quoted);
  const empty = q.state.doc.line(4).to, firstEnd = q.state.doc.line(3).to;
  for (const [right, expected] of [[false,empty],[false,firstEnd],[true,empty],[true,quoted.indexOf('sdf')]]) {
    assert.equal(movePreviewChar(q,right),true);
    assert.equal(q.state.selection.main.head,expected);
  }
  q.posAtCoords=()=>0; // A physical hit on the gutter must land after every hidden marker.
  for (const [down,expected] of [[false,empty],[false,quoted.indexOf('QQQ')],[true,empty],[true,quoted.indexOf('sdf')],[true,q.state.doc.line(6).from],[true,quoted.indexOf('nested')]]) {
    moveRenderedLine(q,down,true);
    assert.equal(q.state.selection.main.head,expected);
    assert.equal(q.state.selection.main.anchor,quoted.indexOf('sdf'));
  }
  q.dispatch({selection:{anchor:firstEnd}});
  movePreviewChar(q,true,true);
  assert.equal(q.state.selection.main.anchor,firstEnd);
  assert.equal(q.state.selection.main.head,empty);
  assert.equal(q.state.doc.toString(),quoted);
  const virtual = create(0, 'Alpha');
  for (let level = 1; level <= 6; level++) {
    const source = '#'.repeat(level) + ' CNN\n\nBody';
    const start = level + 1;
    const heading = create(start,source);
    for (let position = start - 1; position >= 0; position--) {
      if (!movePreviewChar(heading,false)) cursorCharLeft(heading);
      assert.equal(heading.state.selection.main.head,position,
        'Left must reach every heading marker and separator position');
    }
    for (let position = 1; position <= start; position++) {
      if (!movePreviewChar(heading,true)) cursorCharRight(heading);
      assert.equal(heading.state.selection.main.head,position);
    }
    assert.equal(heading.state.selection.main.assoc,1,
      'Returning from the markers measures the caret from the visible title');
    if (!movePreviewChar(heading,false)) cursorCharLeft(heading);
    if (!previewBackspace(heading)) deleteCharBackward(heading);
    assert.equal(heading.state.doc.toString(),source.slice(1),'The reached # is editable');
    undo(heading);
    assert.equal(heading.state.doc.toString(),source);
    heading.dispatch({selection:{anchor:start}});
    for (let i = 0; i < start; i++) {
      if (!movePreviewChar(heading,false,true)) selectCharLeft(heading);
    }
    assert.equal(heading.state.sliceDoc(heading.state.selection.main.from,heading.state.selection.main.to),'#'.repeat(level)+' ',
      'Shift+Left can select the heading syntax without changing it');
    heading.dispatch({selection:{anchor:source.indexOf('Body')}});
    heading.posAndSideAtCoords = () => ({pos:start,assoc:-1});
    moveRenderedLine(heading,false);
    assert.equal(heading.state.selection.main.head,start);
    assert.equal(heading.state.selection.main.assoc,1,
      'Up into a title must not attach the caret to the hidden separator');
    assert.equal(heading.state.doc.toString(),source);
  }
  const closingHeading = create(6,'## CNN ##');
  for (let position = 7; position <= 9; position++) {
    if (!movePreviewChar(closingHeading,true)) cursorCharRight(closingHeading);
    assert.equal(closingHeading.state.selection.main.head,position,'Closing heading markers remain editable too');
  }
  for (const source of ['> Quote','> > Quote','> > > Quote','## Heading']) for (const extend of [false,true]) {
    const view=create(source.length,source);
    assert.ok(movePreviewBoundary(view,false,extend));
    assert.equal(view.state.selection.main.head,source.lastIndexOf(' ')+1);
    if (extend) assert.equal(view.state.selection.main.anchor,source.length);
    else {
      previewNewline(view);
      assert.equal(view.state.doc.toString(),source,'Home then Enter must not split hidden quote/heading markers');
    }
  }
  for (const source of ['> abc','> A\n> abc','> > abc','> abc\n','> ',
    'Alpha','## Heading','- Item','1. Item','```\nx\n```','$$\nx=1\n$$','\\[\nx=1\n\\]']) {
    const position = source.trimEnd().length;
    const quote = create(position,source);
    for (let i=0;i<6;i++) {
      assert.ok(moveRenderedLine(quote,true));
      assert.ok(quote.state.field(livePreview).paragraph.active);
      assert.equal(quote.state.doc.toString(),source);
      assert.ok(moveRenderedLine(quote,false));
      assert.equal(quote.state.selection.main.head,position);
    }
    moveRenderedLine(quote,true);
    quote.dispatch(quote.state.replaceSelection('Outside'));
    assert.equal(quote.state.doc.toString(),source.replace(/\n+$/,'') + '\n\nOutside');
  }
  const {previewRowVisible,previewPointer} = await import('./src/preview-state.js');
  const prefix = '> kasjdf\n> aksdjfh\n\ndf\n\ndf';
  const sample = prefix + '\n\n\n\n\n> ';
  const gap = create(prefix.length,sample);
  const expected = [8,9,10];
  const expectedRows = () => {
    const drawn = [], reachable = [];
    const {state} = gap;
    for (const d=state.field(livePreview).decorations.iter();d.value;d.next()) {
      if (d.value.spec.class === 'studio-preview-empty') drawn.push(state.doc.lineAt(d.from).number);
    }
    for (let n=7;n<state.doc.lines;n++) {
      if (previewRowVisible(state,state.doc.line(n))) reachable.push(n);
    }
    assert.deepEqual(drawn,expected);
    assert.deepEqual(reachable,expected);
    assert.equal(state.doc.toString(),sample);
  };
  for (const extend of [false,true]) for (const down of [true,false]) {
    const path = down ? [...expected,gap.state.doc.lines] : [...expected].reverse().concat(6);
    for (const n of path) {
      moveRenderedLine(gap,down,extend);
      assert.equal(gap.state.doc.lineAt(gap.state.selection.main.head).number,n);
      if (extend) assert.equal(gap.state.selection.main.anchor,prefix.length);
      expectedRows();
    }
  }
  gap.dispatch({effects:editingBlock.of(false)}); expectedRows();
  gap.dispatch({effects:previewPointer.of({active:true})}); expectedRows();
  gap.dispatch({effects:previewPointer.of({active:false,edit:true})}); expectedRows();
  for (const soft of [false,true]) for (const source of ['Alpha\n\nBeta', '> A\n\nAlpha\n\n> B']) {
    const start = source.indexOf('Alpha') + 5, pending = create(start,source);
    for (let i=0;i<12;i++) {
      previewNewline(pending,soft);
      previewNewline(pending,soft);
      assert.equal(pending.state.doc.toString(),source);
      moveRenderedLine(pending,false);
      moveRenderedLine(pending,true);
      assert.equal(pending.state.field(livePreview).paragraph.active,true);
      assert.equal(pending.state.doc.toString(),source);
    }
    pending.dispatch(pending.state.replaceSelection('Next'));
    const expected = source.slice(0,start) + (soft ? '\n' : '\n\n') + 'Next' + source.slice(start);
    assert.equal(pending.state.doc.toString(),expected);
  }
  // Repeated Enter/Shift+Enter and navigation cannot accumulate empty quote
  // markers, list items or Markdown separators. Only real input commits them.
  for (const soft of [false,true]) for (const [source,prefix] of [
    ['Alpha',''],['## Heading',''],['> Quote','> '],['> > Nested','> > '],
    ['- Item','  '],['10. Item','    '],['> - Item','>   '],
    ['- Top\n  - Child','    '],['```\nx\n```',''],['$$\nx=1\n$$','']
  ]) {
    const pending = create(source.length,source);
    for (let i=0;i<12;i++) {
      previewNewline(pending,soft);
      assert.equal(pending.state.doc.toString(),source,source);
      moveRenderedLine(pending,false);
      moveRenderedLine(pending,true);
      assert.ok(pending.state.field(livePreview).paragraph.active,source);
      assert.equal(pending.state.doc.toString(),source);
    }
    pending.dispatch(pending.state.replaceSelection('Next'));
    assert.equal(pending.state.doc.toString(),source + (soft ? '\n'+prefix : '\n\n') + 'Next',source);
    undo(pending);
    assert.equal(pending.state.doc.toString(),source,'Undo includes the committed container and its separators');
  }
  const endQuote = create(7,'> Quote');
  previewNewline(endQuote);
  moveRenderedLine(endQuote,true);
  assert.ok(!endQuote.state.field(livePreview).paragraph.continuation,'Down from the last empty quote row leaves the quote');
  endQuote.dispatch(endQuote.state.replaceSelection('Outside'));
  assert.equal(endQuote.state.doc.toString(),'> Quote\n\nOutside');
  for (const extend of [false, true]) {
    const wrap = create(10, 'ABCDEFGH\n\nEnd');
    wrap.posAndSideAtCoords = () => ({pos:4, assoc:1}); // Start of the last visual row.
    moveRenderedLine(wrap,false,extend);
    assert.equal(wrap.state.selection.main.head,4);
    assert.equal(wrap.state.selection.main.assoc,1);
  }
  previewNewline(virtual);
  movePreviewChar(virtual,true);
  assert.equal(virtual.state.selection.main.head,0);
  assert.equal(virtual.state.field(livePreview).paragraph.active,false);
}
// Quote prefix normalization follows parsed Markdown and joins the input's undo step.
{
  const {quoteEditing,livePreview,renderMode} = await import('./src/live-preview.js');
  const {history,undo,redo} = await import('@codemirror/commands');
  const existing = EditorState.create({doc:'>abc',selection:{anchor:4},extensions:[sourceMarkdown(),quoteEditing]});
  const typed = existing.update(existing.replaceSelection('d'),{userEvent:'input.type'}).state;
  assert.equal(typed.doc.toString(),'> abcd');
  assert.equal(typed.selection.main.head,6);
  for (const enabled of [false,true]) for (const [input,expected] of [
    ['>abc','> abc'],['>>abc','> > abc'],['>','> '],
    ['> a\n>b\n>\n>>c','> a\n> b\n> \n> > c'],
    ['- >abc','- > abc'],['> a > b','> a > b'],
    ['~~~md\n>literal\n~~~','~~~md\n>literal\n~~~'],
    ['>~~~md\n> >literal\n>~~~','> ~~~md\n> >literal\n> ~~~'],
    ['\x60>abc\x60\n\n\\>literal','\x60>abc\x60\n\n\\>literal'],
    ['<div>\n>literal\n</div>','<div>\n>literal\n</div>']
  ]) {
    const view = {state:EditorState.create({extensions:[sourceMarkdown(),livePreview,quoteEditing,history()]}),
      dispatch:tr=>{view.state=(tr.state ? tr : view.state.update(tr)).state;}};
    view.dispatch({effects:renderMode.of(enabled)});
    view.dispatch(view.state.update(view.state.replaceSelection(input),{userEvent:'input.paste'}));
    assert.equal(view.state.doc.toString(),expected);
    assert.equal(view.state.selection.main.head,expected.length);
    undo(view); assert.equal(view.state.doc.length,0);
    redo(view); assert.equal(view.state.doc.toString(),expected);
  }
}
// Shared formatting commands: toggles, selection/caret placement and undo in both modes.
{
  const {formatMarkdown,markdownShortcuts} = await import('./src/markdown-shortcuts.js');
  const {history,undo,redo} = await import('@codemirror/commands');
  const {EditorSelection} = await import('@codemirror/state');
  const {livePreview,renderMode,renderedBlocks} = await import('./src/live-preview.js');
  function editor(doc, from=0, to=doc.length, render=false) {
    const view={state:EditorState.create({doc,selection:{anchor:from,head:to},extensions:[sourceMarkdown(),history(),livePreview]}),
      dispatch:tr=>{view.state=(tr.state ? tr : view.state.update(tr)).state;}};
    view.dispatch({effects:[renderedBlocks.of(new DocumentAnalysis().analyze(doc).blocks),renderMode.of(render)]});
    return view;
  }
  for (const render of [false,true]) {
    for (const [kind,wrapped] of [['bold','**文字**'],['italic','*文字*'],['underline','<u>文字</u>'],['strike','~~文字~~'],['code','`文字`']]) {
      const view=editor('文字',0,2,render);
      assert.equal(formatMarkdown(view,kind),true);
      assert.equal(view.state.doc.toString(),wrapped);
      assert.equal(view.state.sliceDoc(view.state.selection.main.from,view.state.selection.main.to),'文字');
      if(render) view.state.field(livePreview).decorations.between(0,view.state.doc.length,(from,to,decoration)=>assert.ok(!decoration.spec.widget,'Formatted content stays editable'));
      formatMarkdown(view,kind); assert.equal(view.state.doc.toString(),'文字');
      undo(view); assert.equal(view.state.doc.toString(),wrapped);
      undo(view); assert.equal(view.state.doc.toString(),'文字');
      redo(view); assert.equal(view.state.doc.toString(),wrapped);
    }
    const empty=editor('',0,0,render);formatMarkdown(empty,'bold');
    assert.equal(empty.state.doc.toString(),'****'); assert.equal(empty.state.selection.main.head,2);
  }
  // Type immediately after formatting, including when the old caret was on
  // the marker itself. Undo/redo must restore both text and insertion point.
  for (const render of [false,true]) {
    for (const [kind, initial, pos, expected] of [
      ...Array.from({length:6}, (_,i) => [`heading${i+1}`, '', 0, '#'.repeat(i+1)+' X']),
      ['ordered', '', 0, '1. X'], ['unordered', 'abc', 0, '- Xabc'],
      ['quote', 'abc', 2, '> abXc'], ['heading3', '## title', 0, '### Xtitle'],
      ['heading0', '## title', 1, 'Xtitle'], ['ordered', '> - abc', 3, '> 1. Xabc'],
      ['unordered', '  abc', 0, '  - Xabc'], ['unordered', '- abc', 3, 'aXbc'],
      ['heading0', '  abc', 0, 'X  abc'],
      ['code', '', 0, '`X`'], ['fence', '', 0, '```\nX\n```'], ['math', '', 0, '$$\nX\n$$'],
      ['link', '', 0, '[X](https://)'], ['image', '', 0, '![X](https://)']
    ]) {
      const view=editor(initial,pos,pos,render);
      formatMarkdown(view,kind);
      const typed=()=>view.state.update(view.state.replaceSelection('X')).newDoc.toString();
      assert.equal(typed(),expected,kind);
      if (view.state.doc.toString() !== initial) {
        undo(view);
        assert.equal(view.state.doc.toString(),initial);
        assert.equal(view.state.selection.main.head,pos);
        redo(view);
        assert.equal(typed(),expected);
      }
    }
    for(const kind of ['bold','italic','strike','underline','code','math','fence','heading2','quote','ordered','unordered']) {
      const view=editor('abc',3,0,render);
      formatMarkdown(view,kind);
      const range=view.state.selection.main;
      assert.equal(view.state.sliceDoc(range.from,range.to),'abc',kind);
      assert.ok(range.head<range.anchor,kind+' preserves the active end');
    }
  }
  const spaced=editor(' text ');formatMarkdown(spaced,'bold');assert.equal(spaced.state.doc.toString(),' **text** ');
  const url=editor('标题');formatMarkdown(url,'link');assert.equal(url.state.doc.toString(),'[标题](https://)');
  assert.equal(url.state.sliceDoc(url.state.selection.main.from,url.state.selection.main.to),'https://');
  const quote=editor('第一行\n第二行\n第三行',0,8);formatMarkdown(quote,'quote');
  assert.equal(quote.state.doc.toString(),'> 第一行\n> 第二行\n第三行');
  formatMarkdown(quote,'quote');assert.equal(quote.state.doc.toString(),'第一行\n第二行\n第三行');
  const heading=editor('## 原标题');formatMarkdown(heading,'heading3');assert.equal(heading.state.doc.toString(),'### 原标题');
  formatMarkdown(heading,'heading0');assert.equal(heading.state.doc.toString(),'原标题');
  const list=editor('a\nb');formatMarkdown(list,'ordered');assert.equal(list.state.doc.toString(),'1. a\n2. b');
  formatMarkdown(list,'unordered');assert.equal(list.state.doc.toString(),'- a\n- b');
  const fence=editor('a\n```\nb');formatMarkdown(fence,'fence');assert.match(fence.state.doc.toString(),/^````\na\n```\nb\n````$/);
  // Enable multiple selections explicitly; ordinary editor defaults keep one selection.
  const multiple={state:EditorState.create({doc:'a b',extensions:[EditorState.allowMultipleSelections.of(true)],selection:EditorSelection.create([EditorSelection.range(0,1),EditorSelection.range(2,3)])}),dispatch:tr=>{multiple.state=tr.state;}};
  formatMarkdown(multiple,'bold');assert.equal(multiple.state.doc.toString(),'**a** **b**');
  const tick=editor('a`');formatMarkdown(tick,'code');assert.ok(markdown.render(tick.state.doc.toString()).includes('<code>a`</code>'));
  formatMarkdown(tick,'code');assert.equal(tick.state.doc.toString(),'a`');
  const bracketed=editor('标题 [A]');formatMarkdown(bracketed,'link');assert.ok(bracketed.state.doc.toString().includes('\\[A\\]'));
  const locked={state:EditorState.create({doc:'locked',extensions:[EditorState.readOnly.of(true)]}),dispatch:()=>assert.fail('read-only')};
  assert.equal(formatMarkdown(locked,'bold'),false);
  assert.equal(new Set(markdownShortcuts.map(s=>s[0])).size,markdownShortcuts.length);
}
// Exercise the same list operations in the source/split editor and live preview.
{
  const {indentMarkdown} = await import('./src/markdown-indent.js');
  const {livePreview,renderMode,previewNewline,previewBackspace} = await import('./src/live-preview.js');
  const {history,undo} = await import('@codemirror/commands');
  const editor = (marked, enabled) => {
    const state = EditorState.create({doc:marked.replace('§',''),selection:{anchor:marked.indexOf('§')},
      extensions:[sourceMarkdown(),livePreview,history()]});
    const view = {state,dispatch:t=>{view.state=(t.state ? t : view.state.update(t)).state;}};
    view.dispatch({effects:renderMode.of(enabled)});
    return view;
  };
  for (const enabled of [false,true]) {
    for (const [original,indent,sibling] of [
      ['- One§','  ','- '],['10) One§','    ','11) '],
      ['- [x] Done§','  ','- [ ] '],['> 9. One§','>    ','> 10. '],
      ['- Top\n  - Child§','    ','  - ']
    ]) {
      const view = editor(original,enabled), text = original.replace('§','');
      assert.ok(previewNewline(view,true));
      assert.equal(view.state.doc.toString(),enabled ? text : text + '\n' + indent);
      assert.ok(previewBackspace(view));
      assert.equal(view.state.doc.toString(),text);
      previewNewline(view,true);
      view.dispatch(view.state.replaceSelection('continued'));
      assert.ok(previewNewline(view));
      const continued = text + '\n' + indent + 'continued';
      assert.equal(view.state.doc.toString(),continued + (enabled ? '' : '\n' + sibling));
      view.dispatch(view.state.replaceSelection('Next'));
      assert.equal(view.state.doc.toString(),continued + '\n' + sibling + 'Next');
    }
    for (const [original,expected] of [
      ['10. Root\n11. Child§','10. Root\n    11. Child'],
      ['> - Root\n> - Child§\n>   more\n>   - Nested','> - Root\n>   - Child\n>     more\n>     - Nested'],
      ['- Root\n- Child\n  more§','- Root\n  - Child\n    more']
    ]) {
      const view = editor(original,enabled);
      assert.ok(indentMarkdown(view)); assert.equal(view.state.doc.toString(),expected);
      assert.ok(indentMarkdown(view,true)); assert.equal(view.state.doc.toString(),original.replace('§',''));
      assert.equal(view.state.selection.main.head,original.indexOf('§'));
      undo(view); assert.equal(view.state.doc.toString(),expected);
    }
    for (const soft of [false,true]) {
      const fence = editor('> ~~~\n>   code§\n> ~~~',enabled);
      assert.ok(previewNewline(fence,soft));
      assert.equal(fence.state.doc.toString(),'> ~~~\n>   code\n>   \n> ~~~');
    }
    for (const [original,expected] of [
      ['- A\n- §','- A\n\nX'],['> - A\n> - §','> - A\n>\n> X'],
      ['- [x] A\n- [ ] §','- [x] A\n\nX'],['1. A\n2. §\n3. B','1. A\n\nX\n\n3. B']
    ]) {
      const view = editor(original,enabled);
      assert.ok(previewNewline(view));
      view.dispatch(view.state.replaceSelection('X'));
      assert.equal(view.state.doc.toString(),expected);
      assert.ok(!markdown.render(expected).includes('A<br>\nX'));
    }
    const emptyBreak = editor('10. A§',enabled);
    previewNewline(emptyBreak,true); previewNewline(emptyBreak);
    assert.equal(emptyBreak.state.doc.toString(),enabled ? '10. A' : '10. A\n11. ');
    emptyBreak.dispatch(emptyBreak.state.replaceSelection('B'));
    assert.equal(emptyBreak.state.doc.toString(),'10. A\n11. B');
    const unlist = editor('- A\n- §B',enabled);
    assert.ok(previewBackspace(unlist));
    assert.equal(unlist.state.doc.toString(),'- A\n\nB');
    const group = editor('> 9. A\n> 10. B§\n> 11. C\n\nTail',enabled);
    const first = group.state.doc.line(2).from, end = group.state.doc.line(4).from;
    group.dispatch({selection:{anchor:end,head:first}});
    assert.ok(indentMarkdown(group));
    assert.equal(group.state.doc.toString(),'> 9. A\n>    10. B\n>    11. C\n\nTail');
    assert.ok(group.state.selection.main.anchor > group.state.selection.main.head);
    assert.ok(indentMarkdown(group,true));
    assert.equal(group.state.doc.toString(),'> 9. A\n> 10. B\n> 11. C\n\nTail');
    const renumber = editor('8. A\n   more§\n9. B\n10. C',enabled);
    previewNewline(renumber);
    assert.equal(renumber.state.doc.toString(),enabled ? '8. A\n   more\n9. B\n10. C' : '8. A\n   more\n9. \n10. B\n11. C');
    renumber.dispatch(renumber.state.replaceSelection('Next'));
    assert.equal(renumber.state.doc.toString(),'8. A\n   more\n9. Next\n10. B\n11. C');
  }
}
// Boundary paragraphs and container continuations stay provisional. Splitting
// existing text and editing literal blocks changes the source immediately.
{
  const {previewNewline,livePreview,renderMode,quoteEditing} = await import('./src/live-preview.js');
  const {history,undo,redo,insertNewlineAndIndent} = await import('@codemirror/commands');
  const cases = [
    ['## §',''], ['###§',''], ['##   ###§',''], ['前文\n\n## §\n\n后文','前文\n\n\n\n后文'],
    ['```md\n## §\n```','```md\n## \n\n```'],
    ['前§后','前\n\n后'],
    ['- 第一项§','- 第一项'], ['1. 第一项§','1. 第一项'],
    ['> 引用§','> 引用'],
    ['```js\nvalue§\n```','```js\nvalue\n\n```'],
    ['$$\nx_t=1§\n$$','$$\nx_t=1\n\n$$'],
    ['\\[\nx_t=1§\n\\]','\\[\nx_t=1\n\n\\]']
  ];
  function editor(marked, enabled=true) {
    const pos=marked.indexOf('§'), doc=marked.replace('§','');
    const view={state:EditorState.create({doc,selection:{anchor:pos},extensions:[sourceMarkdown(),livePreview,history()]}),dispatch:tr=>{view.state=(tr.state?tr:view.state.update(tr)).state;}};
    view.dispatch({effects:renderMode.of(enabled)}); return view;
  }
  for (const [marked,expected] of cases) {
    const view=editor(marked);
    assert.equal(previewNewline(view),true,marked);
    assert.equal(view.state.doc.toString(),expected,marked);
    undo(view);assert.equal(view.state.doc.toString(),marked.replace('§',''));
  }
  for (const block of ['$$\nx=1\n$$', '\\[\nx=1\n\\]', '## 标题', '正文']) {
    for (const before of ['', '前文\n\n', '前文\n\n\n\n']) {
      const view = editor(before + '§' + block);
      for (let i = 0; i < 3; i++) {
        previewNewline(view);
        previewNewline(view);
        assert.equal(view.state.doc.toString(), before + block);
        view.dispatch({selection:{anchor:before.length}});
        assert.equal(view.state.field(livePreview).paragraph.active,false);
      }
      previewNewline(view);
      view.dispatch(view.state.replaceSelection('补充说明'));
      const pos = before.endsWith('\n\n\n') ? before.length - 1 : before.length;
      const expected = before.slice(0, pos) + '补充说明\n\n' + block;
      assert.equal(view.state.doc.toString(), expected);
      assert.equal(view.state.selection.main.head, pos + '补充说明'.length);
      undo(view);
      assert.equal(view.state.doc.toString(), before + block);
      redo(view);
      assert.equal(view.state.doc.toString(), expected);
    }
  }
  const {formatMarkdown} = await import('./src/markdown-shortcuts.js');
  for (const [marked,input,expected] of [
    ['正文§','X','正文\n\nX'], ['## 标题§','X','## 标题\n\nX'],
    ['## §标题 ##','X','X\n\n## 标题 ##'], ['## 标题§ ##','X','## 标题 ##\n\nX'],
    ['$$\nx=1\n$$§','X','$$\nx=1\n$$\n\nX'],
    ['正文\n\n§','X','正文\n\nX'], ['§','X','X'],
    ['§正文','X\n\n','X\n\n正文']
  ]) {
    const view = editor(marked);
    previewNewline(view);
    assert.equal(view.state.doc.toString(), marked.replace('§',''));
    view.dispatch(view.state.replaceSelection(input));
    assert.equal(view.state.doc.toString(), expected);
  }
  const title = editor('## 原标题§');
  previewNewline(title);
  formatMarkdown(title,'unordered');
  title.dispatch(title.state.replaceSelection('条目'));
  assert.equal(title.state.doc.toString(),'## 原标题\n\n- 条目');
  const indented = editor('正文§\n\n后文');
  previewNewline(indented);
  indented.dispatch(indented.state.replaceSelection('  '));
  indented.dispatch(indented.state.replaceSelection('正文'));
  assert.equal(indented.state.doc.toString(),'正文\n\n  正文\n\n后文','Typing after indentation must reuse its paragraph');
  const changeMode = editor('§正文');
  previewNewline(changeMode);
  changeMode.dispatch({effects:renderMode.of(false)});
  assert.equal(changeMode.state.field(livePreview).paragraph,null);
  assert.equal(changeMode.state.doc.toString(),'正文');
  const soft=editor('前§后'); previewNewline(soft,true);assert.equal(soft.state.doc.toString(),'前\n后');
  const plain=editor('正文§',false);assert.equal(previewNewline(plain),false);assert.equal(plain.state.doc.toString(),'正文');
  const exiting=editor('- 第一项\n- §');previewNewline(exiting);assert.ok(!exiting.state.doc.toString().endsWith('- '));
  for (const marked of ['§',' \t§','正文\n\n§','正文\n\n \t§','> §','> > §','- §','> - §']) {
    const view=editor(marked);
    previewNewline(view);
    const settled=view.state.doc.toString();
    for(let i=0;i<12;i++) {
      previewNewline(view);
      previewNewline(view,true);
    }
    assert.ok(view.state.doc.length<=settled.length,marked+' cannot add empty source rows');
  }
  for (const [marked,hard,soft] of [
    ['> §Text','> X\n> Text','> X\n> Text'],
    ['> > §Text','> > X\n> > Text','> > X\n> > Text'],
    ['- §Item','- X\n- Item','- X\n  Item'],
    ['- [ ] §Task','- [ ] X\n- [ ] Task','- [ ] X\n  Task'],
    ['> > - [x] §Task','> > - [x] X\n> > - [ ] Task','> > - [x] X\n> >   Task'],
    ['10. §Item','10. X\n11. Item','10. X\n    Item'],
    ['> - §Item','> - X\n> - Item','> - X\n>   Item'],
    ['> A\n> §B','> A\n> X\n> B','> A\n> X\n> B']
  ]) for (const isSoft of [false,true]) {
    const view=editor(marked), original=marked.replace('§','');
    previewNewline(view,isSoft);
    assert.equal(view.state.doc.toString(),original);
    view.dispatch(view.state.replaceSelection('X'));
    assert.equal(view.state.doc.toString(),isSoft ? soft : hard);
    undo(view); assert.equal(view.state.doc.toString(),original);
    view.dispatch({selection:{anchor:marked.indexOf('§')}});
    for (let i=0;i<12;i++) previewNewline(view,isSoft);
    assert.equal(view.state.doc.toString(),original);
    view.dispatch(view.state.replaceSelection('X'));
    const start=original.lastIndexOf('\n',marked.indexOf('§'))+1;
    const before=original.slice(0,start), after=original.slice(start);
    assert.equal(view.state.doc.toString(),isSoft ? soft : before.replace(/\n$/,'\n\n')+'X\n\n'+after);
  }
  // Literal block content is the deliberate exception; source/split editors
  // also retain their normal direct Markdown behavior.
  for (const marked of ['```\ntext§\n```','$$\nx=1§\n$$','> $$\n> x=1§\n> $$']) {
    const view=editor(marked), lines=view.state.doc.lines;
    for(let i=0;i<4;i++) previewNewline(view,i%2===0);
    assert.equal(view.state.doc.lines,lines+4);
    assert.equal(view.state.field(livePreview).paragraph,null);
  }
  // Include positions inside markers/padding, as native selection and stale
  // pointer coordinates can briefly put a preview caret there.
  for (const doc of ['Alpha\n\nBeta','> A\n> B','> A\n> > BC','- AB\n- CD',
    '- [ ] AB\n- [ ] CD','> - A\n>   BC','- A\n  > BC','10. A\n    > BC',
    '> A\n\n\n> B','- A\n  BC']) {
    for (let at=0;at<=doc.length;at++) for (const soft of [false,true]) {
      const view={state:EditorState.create({doc,selection:{anchor:at},extensions:[sourceMarkdown(),livePreview,quoteEditing]}),
        dispatch:tr=>{view.state=(tr.state ? tr : view.state.update(tr)).state;}};
      view.dispatch({effects:renderMode.of(true)});
      let settled;
      for (let i=0;i<20;i++) {
        if (!previewNewline(view,soft)) insertNewlineAndIndent(view);
        if (i===4) settled=view.state.doc.toString();
        if (i>4) assert.equal(view.state.doc.toString(),settled,'Repeated empty breaks must settle at every caret position');
      }
      view.dispatch({...view.state.replaceSelection('X'),userEvent:'input'});
      assert.ok(view.state.doc.lines<=doc.split('\n').length+4,'First input cannot commit accumulated blank rows');
    }
  }
}
// Deferred quote/list rows keep the context of paste and formatting and
// commit their delimiters/numbering with the first input in a single undo.
{
  const {livePreview,renderMode,previewNewline,previewBackspace,quotedPaste,quoteEditing} = await import('./src/live-preview.js');
  const {formatMarkdown} = await import('./src/markdown-shortcuts.js');
  const {FormulaFormatter} = await import('./src/formula-formatter.js');
  const {history,undo,redo} = await import('@codemirror/commands');
  function editor(source) {
    const formatter = new FormulaFormatter(); formatter.mode='tex';
    const view = {state:EditorState.create({doc:source,selection:{anchor:source.length},
      extensions:[sourceMarkdown(),livePreview,quoteEditing,formatter.extension,history()]}),
      dispatch:tr=>{view.state=(tr.state ? tr : view.state.update(tr)).state;}};
    view.dispatch({effects:renderMode.of(true)});
    return view;
  }
  for (const [source,soft,prefix] of [
    ['> Text',false,'> '],['> > Text',true,'> > '],['> - Text',true,'>   '],
    ['- Text',true,'  '],['10. Text',false,'11. ']
  ]) {
    const view=editor(source);
    previewNewline(view,soft);
    assert.equal(view.state.doc.toString(),source);
    formatMarkdown(view,'bold');
    view.dispatch({...view.state.replaceSelection('Next'),userEvent:'input'});
    assert.equal(view.state.doc.toString(),source+'\n'+prefix+'**Next**');
  }
  for (const source of ['> Text','> > Text','> - Text','- Text']) {
    const view=editor(source);
    previewNewline(view,true);
    const prefix=source==='- Text' ? '  ' : source==='> - Text' ? '>   ' : source==='> > Text' ? '> > ' : '> ';
    formatMarkdown(view,'math');
    view.dispatch({...view.state.replaceSelection('x=1'),userEvent:'input'});
    assert.equal(view.state.doc.toString(),source+'\n'+prefix+'\\[\n'+prefix+'x=1\n'+prefix+'\\]');
  }
  const pasted=editor('> Text');
  previewNewline(pasted);
  pasted.dispatch({...pasted.state.replaceSelection(quotedPaste('$$\nx=1\n$$',pasted.state)),userEvent:'input.paste'});
  assert.equal(pasted.state.doc.toString(),'> Text\n> \\[\n> x=1\n> \\]');
  undo(pasted); assert.equal(pasted.state.doc.toString(),'> Text');
  redo(pasted); assert.equal(pasted.state.doc.toString(),'> Text\n> \\[\n> x=1\n> \\]');
  const cancelled=editor('> > Text');
  previewNewline(cancelled);
  assert.ok(previewBackspace(cancelled));
  assert.equal(cancelled.state.field(livePreview).paragraph,null);
  assert.equal(cancelled.state.selection.main.head,cancelled.state.doc.length);
  assert.equal(cancelled.state.doc.toString(),'> > Text');
}
{
  const {savePresentation,saveIconPaths} = await import('./src/studio-ui.js');
  assert.deepEqual(savePresentation(true,false),{state:'dirty',label:'未保存',icon:'save'});
  assert.deepEqual(savePresentation(false,false),{state:'saved',label:'已保存',icon:'saved'});
  assert.deepEqual(savePresentation(true,true),{state:'saving',label:'保存中',icon:'saving'});
  for (const icon of ['save','saved','saving']) assert.ok(saveIconPaths[icon]);
}
// A new paragraph after a quote has its own paste and soft-break context.
{
  const {continueAtDocumentEnd,livePreview,renderMode,previewNewline,quotedPaste} = await import('./src/live-preview.js');
  const doc = '> 原段落';
  const view = {state:EditorState.create({doc, extensions:[sourceMarkdown(),livePreview]}),
    dispatch:tr => { view.state = (tr.state ? tr : view.state.update(tr)).state; }, focus() {}};
  view.dispatch({effects:renderMode.of(true)});
  continueAtDocumentEnd(view);
  const pasted = quotedPaste('第一行\n第二行', view.state);
  assert.equal(pasted, '第一行\n第二行');
  assert.equal(view.state.update(view.state.replaceSelection(pasted)).newDoc.toString(), doc + '\n\n' + pasted);
  previewNewline(view, true);
  view.dispatch(view.state.replaceSelection('正文'));
  assert.equal(view.state.doc.toString(), doc + '\n\n正文');
}
// Backspace deletes one visible boundary and restores the source and caret on undo.
{
  const {previewBackspace,previewNewline,livePreview,renderMode} = await import('./src/live-preview.js');
  const {activeParagraph} = await import('./src/preview-state.js');
  const {history,undo,redo,isolateHistory} = await import('@codemirror/commands');
  const editor = (marked, render = true) => {
    const state = EditorState.create({doc:marked.replace('§',''), selection:{anchor:marked.indexOf('§')},
      extensions:[sourceMarkdown(),livePreview,history()]});
    const view = {state, dispatch:spec => {view.state = (spec.state ? spec : view.state.update(spec)).state;}};
    view.dispatch({effects:renderMode.of(render)});
    return view;
  };
  const markedDoc = view => view.state.sliceDoc(0,view.state.selection.main.head) + '§' + view.state.sliceDoc(view.state.selection.main.head);
  for (const soft of [false, true]) {
    const gap = editor('> A\n§\n> B');
    for (let i = 0; i < 3; i++) assert.ok(previewNewline(gap,soft));
    assert.equal(gap.state.doc.toString(),'> A\n\n> B');
    assert.ok(activeParagraph(gap.state));
    assert.ok(previewBackspace(gap));
    assert.equal(markedDoc(gap),'> A\n§\n> B');
  }
  for (const input of ['正文','甲\n乙',' ']) {
    const gap = editor('> A\n§\n> B');
    gap.dispatch(gap.state.replaceSelection(input));
    const before = input.trim() ? '> A\n\n' : '> A\n';
    const after = input.trim() ? '\n\n> B' : '\n> B';
    assert.equal(markedDoc(gap),before + input + '§' + after);
    undo(gap); assert.equal(markedDoc(gap),'> A\n§\n> B');
  }
  for (const original of ['> A\n§\n> B', '> A\n\n §\n\n> B']) {
    const gap = editor(original);
    gap.dispatch(gap.state.update(gap.state.replaceSelection('字'),{userEvent:'input.type'}));
    const withText = markedDoc(gap), head = gap.state.selection.main.head;
    gap.dispatch({changes:{from:head - 1,to:head},userEvent:'delete.backward',annotations:isolateHistory.of('before')});
    const deleted = markedDoc(gap);
    assert.ok(undo(gap)); assert.equal(markedDoc(gap),withText);
    assert.ok(redo(gap)); assert.equal(markedDoc(gap),deleted);
  }
  const exit = editor('> A\n> §\n\n> B');
  previewNewline(exit);
  assert.equal(markedDoc(exit),'> A\n§\n\n> B');
  exit.dispatch(exit.state.replaceSelection('正文'));
  assert.equal(markedDoc(exit),'> A\n\n正文§\n\n> B');
  const prose = editor('> A\n\n甲§\n> B');
  previewNewline(prose);
  prose.dispatch(prose.state.replaceSelection('乙'));
  assert.equal(markedDoc(prose),'> A\n\n甲\n\n乙§\n\n> B');
  prose.dispatch({selection:{anchor:prose.state.selection.main.head - 1}});
  assert.ok(previewBackspace(prose));
  assert.equal(markedDoc(prose),'> A\n\n甲§乙\n\n> B');
  for (const after of ['\n> sds','\n\n> sds']) {
    const body = '> kasjdf\n> aksdjfh\n\nkasdjfh1';
    for (const soft of [false,true]) {
      const initial = body + '§' + after;
      const view = editor(initial);
      const gap = soft ? '\n' : '\n\n';
      assert.ok(previewNewline(view,soft));
      assert.equal(markedDoc(view),initial);
      assert.ok(activeParagraph(view.state));
      assert.ok(previewBackspace(view));
      assert.equal(markedDoc(view),initial);
      previewNewline(view,soft);
      view.dispatch(view.state.update(view.state.replaceSelection('df'),{annotations:isolateHistory.of('before')}));
      assert.equal(markedDoc(view),body + gap + 'df§\n\n> sds');
      assert.equal(markdown.parse(view.state.doc.toString(),{}).filter(t=>t.type==='paragraph_open' && t.level===0).length,soft ? 1 : 2);
      undo(view);
      assert.equal(view.state.doc.toString(),body + after);
      view.dispatch({selection:{anchor:body.length}});
      redo(view);
      assert.equal(view.state.doc.toString(),body + gap + 'df\n\n> sds');
    }
  }
  for (const [initial, expected] of [
    ['> A\n\n> §B','> A\n\n§B'], ['> A\n   §\n> B','> A\n> §B'],
    ['> A\n\n§正文\n> B','> A§正文\n\n> B'],
    ['>§\n>text','§\n>text'], ['> §\n> \n> text','§\n> \n> text'],
    ['> > §\n> > nested','> §\n> > nested'], ['> 甲\n> §乙','> 甲§乙'],
    ['> 甲\n> §','> 甲\n§'], ['> 甲\n> §\n> 乙','> 甲\n§\n> 乙'],
    ['甲\n\n§乙','甲§乙'], ['### §标题 ###','§标题'], ['## §','§']
  ]) {
    const view = editor(initial);
    assert.equal(previewBackspace(view),true,initial);
    assert.equal(markedDoc(view),expected);
    undo(view); assert.equal(markedDoc(view),initial);
    redo(view); assert.equal(markedDoc(view),expected);
  }
  for (const prefix of ['', '> aksdfjh\n\n']) {
    const steps = ['> §\n> asd', '§\n> asd', '> §asd'].map(part => prefix + part);
    const view = editor(steps[0]);
    for (const step of steps.slice(1)) {
      assert.equal(previewBackspace(view),true);
      assert.equal(markedDoc(view),step);
    }
    for (const step of [steps[1], steps[0]]) {
      assert.ok(undo(view));
      assert.equal(markedDoc(view),step);
    }
    for (const step of steps.slice(1)) {
      assert.ok(redo(view));
      assert.equal(markedDoc(view),step);
    }
  }
  for (const source of ['abc§','> 正文§','```\n> §code\n```',
    '$$\nx=1\n$$\n\n§后文','> $$\n> x=1\n> $$\n> §后文','甲\n\n\n§乙']) {
    const view = editor(source);
    assert.equal(previewBackspace(view),false,source);
    assert.equal(markedDoc(view),source);
  }
  const draft = editor('§正文');
  previewNewline(draft); assert.ok(draft.state.field(livePreview).paragraph);
  previewBackspace(draft); assert.equal(markedDoc(draft),'§正文');
  assert.equal(draft.state.field(livePreview).paragraph,null);
  const selection = editor('> §文字');
  selection.dispatch({selection:{anchor:2, head:4}});
  assert.equal(previewBackspace(selection),false);
  const raw = editor('> §\n> sdf',false);
  assert.equal(previewBackspace(raw),false);
}
// Quote gaps have the same physical rows before and after the render worker,
// while typing, and while a pointer selection freezes the rendered widgets.
{
  const {livePreview,renderMode,renderedBlocks,editingBlock,previewPointer} = await import('./src/preview-state.js');
  const doc = '> A\n\n\n> B';
  let state = EditorState.create({doc,extensions:[sourceMarkdown(),livePreview]});
  const update = spec => { state = state.update(spec).state; };
  const rows = () => {
    const numbers = [];
    for (const d = state.field(livePreview).decorations.iter(); d.value; d.next()) {
      if (d.value.spec.class === 'studio-preview-empty') numbers.push(state.doc.lineAt(d.from).number);
    }
    return numbers;
  };
  for (const change of [
    {effects:renderMode.of(true)},
    {effects:renderedBlocks.of(new DocumentAnalysis().analyze(doc).blocks)},
    {selection:{anchor:4},effects:editingBlock.of(true)},
    {effects:previewPointer.of({active:true})},
    {selection:{anchor:doc.length},effects:previewPointer.of({active:false,edit:true})},
    {effects:editingBlock.of(false)}
  ]) {
    update(change);
    assert.deepEqual(rows(),[2,3]);
  }
  update({changes:{from:4,insert:'\nX\n'}});
  assert.deepEqual(rows(),[5]);
  update({effects:renderedBlocks.of(new DocumentAnalysis().analyze(state.doc.toString()).blocks)});
  assert.deepEqual(rows(),[5]);
}
// The editable row gets its final paragraph spacing before the worker replies.
{
  const {previewNewline,livePreview,renderMode,editingBlock,renderedBlocks} = await import('./src/live-preview.js');
  for (const soft of [false,true]) {
    const doc = '> A\n\n> B', parser = new DocumentAnalysis();
    const view = {state:EditorState.create({doc,selection:{anchor:4},extensions:[sourceMarkdown(),livePreview]}),
      dispatch:t=>{view.state=(t.state ? t : view.state.update(t)).state;}};
    view.dispatch({effects:[renderMode.of(true),editingBlock.of(true),renderedBlocks.of(parser.analyze(doc).blocks)]});
    view.dispatch(view.state.replaceSelection('j'));
    previewNewline(view,soft);
    for (const text of ['', 'd']) {
      if (text) view.dispatch(view.state.replaceSelection(text));
      const row = view.state.doc.line(3);
      const classes = [];
      view.state.field(livePreview).decorations.between(row.from,row.from,(_a,_b,d)=>classes.push(d.spec.class));
      assert.equal(classes.includes('studio-preview-paragraph'),!soft,'Paragraph spacing must be correct before the first analysis of the typed text');
    }
  }
  for (const soft of [false,true]) for (const caret of [2,5]) {
    const doc = 'Alpha\n\nOmega';
    const parser = new DocumentAnalysis();
    const view = {state:EditorState.create({doc,selection:{anchor:caret},extensions:[sourceMarkdown(),livePreview]}),
      dispatch:tr => { view.state = (tr.state ? tr : view.state.update(tr)).state; }};
    const refresh = () => view.dispatch({effects:renderedBlocks.of(parser.analyze(view.state.doc.toString()).blocks)});
    const margins = () => {
      const lines = [];
      view.state.field(livePreview).decorations.between(0,view.state.doc.length,(from,to,d) => {
        if (d.spec.class === 'studio-preview-paragraph') lines.push(from);
      });
      return lines;
    };
    view.dispatch({effects:[renderMode.of(true),editingBlock.of(true)]});
    refresh();
    previewNewline(view, soft);
    const line = view.state.doc.lineAt(view.state.selection.main.head).from;
    const provisional = view.state.field(livePreview).paragraph;
    if (!provisional) {
      assert.ok(margins().includes(line), 'Reserve the paragraph margin immediately on Enter');
      assert.equal(margins().includes(0), !soft, 'A soft break has no paragraph gap between its two rows');
    }
    refresh();
    if (!provisional) assert.ok(margins().includes(line));
    view.dispatch(view.state.replaceSelection('X'));
    const typedLine = view.state.doc.lineAt(view.state.selection.main.head).from;
    assert.ok(margins().includes(typedLine), 'Typing the first character keeps the row height');
    refresh();
    assert.ok(margins().includes(typedLine));
    if (soft) assert.ok(!margins().includes(0));
  }
}
// Quote containers survive multi-line paste, list formatting, and math Enter.
{
  const rows = source => [...new DocumentAnalysis().analyze(source).blocks.map(b => b.html).join('')
    .matchAll(/data-quote-row="(\d+)"/g)].map(match => Number(match[1]));
  assert.deepEqual(rows('前文\n\n>\n> \n> 内容\n>'), [0,1,3]);
  assert.deepEqual(rows('> A\n> \n> \n> B'), [1,2]);
  assert.deepEqual(rows('> >\n> > 内层\n>\n> 外层'), [0,2]);
  assert.deepEqual(rows('> ~~~\n>\n> ~~~'), []);
  assert.deepEqual(rows('段落\n\n\n段落'), []);
}
{
  const {editableQuotes,livePreview,renderMode,renderedBlocks,editingBlock} = await import('./src/preview-state.js');
  const {quoteLineInfo,quoteRowLayout} = await import('./src/preview-state.js');
  const {syntaxTree} = await import('@codemirror/language');
  for (const [source,expected] of [
    ['> Outer\n> > Inner\n> > Last',[[1,0,0],[1,0,1],[0,2,0]]],
    ['> > > Inner\n> > > Last',[[3,0,0],[0,3,0]]],
    ['> Outer\n> > Inner\n>\n> Again',[[1,0,0],[1,1,1],[0,0,1],[0,1,0]]],
    ['> Outer\n> \n> > Inner\n> > \n> Again',[[1,0,0],[0,0,0],[1,0,1],[0,1,0],[0,1,1]]]
  ]) {
    const nested = EditorState.create({doc:source,extensions:[sourceMarkdown()]});
    const tree = syntaxTree(nested), result = [];
    let previous;
    for(let n=1;n<=nested.doc.lines;n++) {
      const line=nested.doc.line(n), quote=quoteLineInfo(tree,line);
      const geometry=quoteRowLayout(line,quote,previous);
      result.push([geometry.opened,geometry.closed,geometry.gap]);
      previous=quote;
    }
    assert.deepEqual(result,expected);
  }
  const doc = ['>aksdfjh','> ','> > nested','> > ','','```','> literal','```','','> ```','> > literal','> ```'].join('\n');
  let state = EditorState.create({doc,extensions:[sourceMarkdown(),livePreview]});
  const quotes = () => editableQuotes({state, visibleRanges:[{from:0,to:doc.length}]});
  assert.equal(quotes().marks.size,0);
  state = state.update({effects:[renderMode.of(true),editingBlock.of(true)]}).state;
  const markers = [];
  for (let entry = quotes().marks.iter(); entry.value; entry.next()) {
    markers.push([state.doc.lineAt(entry.from).number, state.sliceDoc(entry.from,entry.to)]);
  }
  assert.deepEqual(markers,[[1,'>'],[2,'> '],[3,'> '],[3,'> '],[4,'> '],[4,'> '],[10,'> '],[11,'> '],[12,'> ']]);
  const depths = [];
  for (let entry = quotes().lines.iter(); entry.value; entry.next()) {
    const style = entry.value.spec.attributes?.style;
    if (style) depths.push(style);
  }
  assert.deepEqual(depths.map(s=>s.match(/--studio-quote-depth:(\d+)/)[1]),['1','1','2','2','1','1','1']);
  state = state.update({effects:[renderedBlocks.of(new DocumentAnalysis().analyze(doc).blocks),editingBlock.of(false)]}).state;
  assert.equal(quotes().lines.size,0, 'Collapsed widgets already render their own blockquotes');
}
{
  const {quotedPaste,previewNewline,livePreview,renderMode} = await import('./src/live-preview.js');
  const {formatMarkdown} = await import('./src/markdown-shortcuts.js');
  const create = (doc,position=doc.length) => EditorState.create({doc,selection:{anchor:position},extensions:[sourceMarkdown(),livePreview]});
  for (const [initial, expected] of [['>abc\n>', '>abc\n\n'], ['> > abc\n> > ', '> > abc\n>\n> ']]) {
    const view = {state:create(initial),dispatch(tr) {this.state=(tr.state ? tr : this.state.update(tr)).state;}};
    view.dispatch({effects:renderMode.of(true)});
    assert.equal(previewNewline(view),true);
    assert.equal(view.state.doc.toString(),expected);
  }
  const math = '$$\n\\begin{aligned}\nx&=1\\\\\n\ny&=2\n\\end{aligned}\n$$';
  const quoted = '> '+quotedPaste(math,create('> '));
  assert.equal(quoted,math.split('\n').map(line=>'> '+line).join('\n'));
  const html = markdown.render(quoted+'\n\n后文');
  assert.ok(!html.includes('katex-error'));
  assert.match(html,/<blockquote>[\s\S]*class="katex-display"[\s\S]*<\/blockquote>\s*<p>后文<\/p>/);
  const lists = '> '+quotedPaste('- 一\n- 二\n\n1. 三\n2. 四',create('> '));
  assert.match(markdown.render(lists),/<blockquote>[\s\S]*<ul>[\s\S]*<ol>[\s\S]*<\/blockquote>/);
  assert.equal(quotedPaste('> 一\n> 二',create('> ')),'一\n> 二');
  assert.equal(quotedPaste('a\nb',create('> > ')),'a\n> > b');
  assert.equal(quotedPaste('$$\nx=1\n$$',create('> - ')),'$$\n>   x=1\n>   $$');
  assert.equal(quotedPaste('$$\nx=1\n$$',create('> 说明')),'\n> \n> $$\n> x=1\n> $$');
  assert.equal(quotedPaste('a\nb',create('正文')),'a\nb');
  assert.equal(quotedPaste('a\n> b',create('> ~~~\n> code')),'a\n> > b');
  assert.equal(quotedPaste('a\nb',create('> ~~~\n> > literal')),'a\n> b');
  assert.equal(quotedPaste('a\nb',create('~~~\n> literal')),'a\nb');
  for (const enabled of [false,true]) {
    const view={state:create('> 第一行\n> 第二行'),dispatch:tr=>{view.state=(tr.state?tr:view.state.update(tr)).state;}};
    view.dispatch({selection:{anchor:2,head:view.state.doc.length},effects:renderMode.of(enabled)});
    formatMarkdown(view,'ordered');assert.equal(view.state.doc.toString(),'> 1. 第一行\n> 2. 第二行');
    formatMarkdown(view,'unordered');assert.equal(view.state.doc.toString(),'> - 第一行\n> - 第二行');
    formatMarkdown(view,'unordered');assert.equal(view.state.doc.toString(),'> 第一行\n> 第二行');
    for (const [text,expected] of [['> $$\n> x=1','> $$\n> x=1\n> '],['> - $$','> - $$\n>   '],['> $$\n> ','> $$\n> \n> '],['> > $$\n> > x','> > $$\n> > x\n> > ']]) {
      view.state=create(text);view.dispatch({effects:renderMode.of(enabled)});
      assert.equal(previewNewline(view),true);
      assert.equal(view.state.doc.toString(),expected);
    }
    for (const kind of ['math','fence']) {
      view.state=create('> x=1\n> y=2');
      view.dispatch({selection:{anchor:2,head:view.state.doc.length}});
      formatMarkdown(view,kind);
      const delimiter=kind==='math' ? '$$' : '```';
      assert.equal(view.state.doc.toString(),`> ${delimiter}\n> x=1\n> y=2\n> ${delimiter}`);
      const rendered=markdown.render(view.state.doc.toString());
      assert.ok(!rendered.includes('katex-error'));
      assert.ok(rendered.startsWith('<blockquote>'));
    }
    view.state=create('> - 引用内文本');view.dispatch({effects:renderMode.of(enabled)});
    assert.equal(previewNewline(view,true),true);
    assert.equal(view.state.doc.toString(),enabled ? '> - 引用内文本' : '> - 引用内文本\n>   ');
    view.dispatch(view.state.replaceSelection('续行'));
    assert.equal(view.state.doc.toString(),'> - 引用内文本\n>   续行');
    if (enabled) {
      for (const text of ['> - 一','> 1. 一','> $$\n> x\n\n外部']) {
        view.state=create(text);view.dispatch({effects:renderMode.of(true)});previewNewline(view);
        assert.equal(view.state.doc.toString(),text);
      }
    }
  }
}
// Typing a separate paragraph at either edge must not unfold the formula
// while waiting for the next render-worker response.
{
  const {livePreview,renderMode,renderedBlocks,previewNewline} = await import('./src/live-preview.js');
  for (const source of ['$$\nx=1\n$$','\\[\nx=1\n\\]','```js\nlet x=1;\n```']) for (const before of [false,true]) {
    const view = {state:EditorState.create({doc:source,selection:{anchor:before ? 0 : source.length},
      extensions:[sourceMarkdown(),livePreview]}),
      dispatch:tr=>{view.state=(tr.state ? tr : view.state.update(tr)).state;}};
    view.dispatch({effects:[renderMode.of(true),renderedBlocks.of(new DocumentAnalysis().analyze(source).blocks)]});
    previewNewline(view);
    view.dispatch(view.state.replaceSelection('X'));
    const block=view.state.field(livePreview).blocks[0];
    assert.equal(Boolean(block.dirty),false);
    assert.equal(view.state.sliceDoc(block.from,block.to),source);
    assert.equal(view.state.doc.toString(),before ? 'X\n\n'+source : source+'\n\nX');
  }
}
// The source line at the viewport edge can disappear when a multi-line formula folds.
{
  const {EditorView} = await import('@codemirror/view');
  const {livePreview,renderMode,renderedBlocks,previewScrollSnapshot} = await import('./src/live-preview.js');
  const doc = 'Intro\n\n$$\na=b\n+c\n$$\n\nOutro';
  const blocks = new DocumentAnalysis().analyze(doc).blocks;
  const formula = blocks[1];
  const state = EditorState.create({doc,extensions:[livePreview]});
  let height = 80;
  const view = {
    state:state.update({effects:[renderMode.of(true), renderedBlocks.of(blocks)]}).state,
    scaleY:1.25,
    scrollDOM:{scrollTop:240, getBoundingClientRect:() => ({top:100})},
    get documentTop() { return 100 - this.scrollDOM.scrollTop * this.scaleY; },
    lineBlockAtHeight:() => ({from:height === 80 ? formula.from : formula.from + 5}),
    lineBlockAt:() => ({top:280,bottom:280 + height}),
    scrollSnapshot:() => 'native'
  };
  for (let i = 0; i < 10; i++) {
    for (const nextHeight of [160,80]) {
      const target = previewScrollSnapshot(view).value;
      height = nextHeight;
      assert.ok(view.state.facet(EditorView.scrollHandler).some(handler => handler(view,target.range,target)));
      assert.equal(view.scrollDOM.scrollTop,(280 + height / 4) / view.scaleY);
    }
  }
  view.state = view.state.update({effects:renderMode.of(false)}).state;
  assert.equal(previewScrollSnapshot(view),'native');
}
// Mouse selection must not open or close any block, including its endpoints.
{
  const {livePreview,renderMode,renderedBlocks,editingBlock,previewPointer,createRenderedTextMap} = await import('./src/live-preview.js');
  const text=Array.from({length:40},(_,i)=>`## Heading ${i}\n\nParagraph ${i}`).join('\n\n');
  const blocks=new DocumentAnalysis().analyze(text).blocks;
  let state=EditorState.create({doc:text,extensions:[livePreview]});
  state=state.update({effects:[renderedBlocks.of(blocks),renderMode.of(true)]}).state;
  const widgets=state.field(livePreview).decorations.size;
  state=state.update({effects:[previewPointer.of({active:true}),editingBlock.of(true)]}).state;
  state=state.update({selection:{anchor:5,head:text.length-3}}).state;
  assert.equal(state.field(livePreview).decorations.size,widgets,'Dragging keeps every rendered block, including endpoints');
  const refreshed = blocks.map(block => ({...block}));
  const frozen = state.field(livePreview).decorations;
  state = state.update({effects:renderedBlocks.of(refreshed)}).state;
  assert.equal(state.field(livePreview).blocks, blocks, 'Async analysis cannot replace blocks under a drag');
  assert.equal(state.field(livePreview).decorations, frozen);
  assert.deepEqual(state.field(livePreview).pointerBlocks,[],'Dragging must not expose new source blocks');
  state=state.update({effects:previewPointer.of({active:false})}).state;
  assert.equal(state.field(livePreview).decorations.size,widgets,'Release preserves the preview selection');
  state=state.update({effects:previewPointer.of({active:true})}).state;
  state=state.update({selection:{anchor:blocks[2].from+3}}).state;
  assert.equal(state.field(livePreview).decorations.size,widgets,'A new press still does not expand anything');
  state=state.update({effects:previewPointer.of({active:false,edit:true,layout:{from:blocks[2].from,to:blocks[2].to,heading:true,style:'min-height:64px'}})}).state;
  assert.equal(state.field(livePreview).pointerFrozen,false,'Only a confirmed click enters editing');
  assert.equal(state.field(livePreview).blocks, refreshed, 'Apply the latest analysis when editing resumes');
  assert.equal(state.field(livePreview).layout.from,blocks[2].from);
  const clicked=state.field(livePreview).decorations.size;
  state=state.update({effects:previewPointer.of({active:true})}).state;
  state=state.update({selection:{anchor:blocks[2].from+3,head:blocks[7].to}}).state;
  assert.equal(state.field(livePreview).decorations.size,clicked,'Dragging from an open source line also freezes layout');
  state=state.update({effects:previewPointer.of({active:false})}).state;
  assert.equal(state.field(livePreview).decorations.size,clicked);
  state=state.update({changes:{from:0,insert:'x'}}).state;
  assert.equal(state.field(livePreview).pointerFrozen,false,'Typing/formatting releases the selection layout lock');
  assert.equal(state.field(livePreview).layout.to,blocks[2].to+1);
  state=state.update({effects:renderMode.of(false)}).state;
  assert.equal(state.field(livePreview).decorations.size,0);
  assert.equal(createRenderedTextMap('## Hello **world**, world',['Hello ','world',', world']).sourceOffset(2,7),25);
  assert.equal(createRenderedTextMap('> Quote\n> - item',['\n','Quote','\n','item']).sourceOffset(1,2),4);
  assert.equal(createRenderedTextMap('Say "hello"',['Say “hello”']).sourceOffset(0,5),5);
  assert.equal(createRenderedTextMap('A &amp; B',['A & B'],markdown.utils.unescapeAll).sourceOffset(0,3),7);
  assert.equal(createRenderedTextMap('A &#x1f600; B',['A 😀 B'],markdown.utils.unescapeAll).sourceOffset(0,4),11);
  assert.equal(createRenderedTextMap('a\\*b',['a*b']).sourceOffset(0,2),3);

}
// Heading styling/copying must be independent of whether its widget was clicked.
{
  const {livePreview,renderMode,renderedBlocks,editingBlock,previewPointer,copyPreviewMarkdown}=await import('./src/live-preview.js');
  const text='## DinoWM - 2024\n\nBody\n\n### Next';
  const blocks=new DocumentAnalysis().analyze(text).blocks;
  let state=EditorState.create({doc:text,extensions:[livePreview]});
  state=state.update({effects:[renderedBlocks.of(blocks),renderMode.of(true),editingBlock.of(true)]}).state;
  const headingLevel=()=>{let level;state.field(livePreview).decorations.between(0,blocks[0].to,(from,to,deco)=>{level ||= deco.spec.attributes?.['data-heading-level'];});return level;};
  assert.equal(headingLevel(),'2','Heading style exists without click measurements');
  state=state.update({effects:editingBlock.of(false)}).state;
  state=state.update({effects:editingBlock.of(true)}).state;
  assert.equal(headingLevel(),'2','Blur/refocus cannot shrink a heading');
  state=state.update({effects:previewPointer.of({active:true})}).state;
  state=state.update({effects:previewPointer.of({active:false,edit:true})}).state;
  assert.equal(headingLevel(),'2','Repeated clicks do not need a connected old widget');
  for(const [anchor,head,expected] of [[3,16,'## DinoWM - 2024'],[16,3,'## DinoWM - 2024'],[3,9,'DinoWM'],[0,16,'## DinoWM - 2024'],[3,22,'## DinoWM - 2024\n\nBody']]) {
    state=state.update({selection:{anchor,head}}).state;
    const raw=state.sliceDoc(Math.min(anchor,head),Math.max(anchor,head));
    assert.equal(copyPreviewMarkdown(raw,state),expected);
  }
  state=state.update({effects:renderMode.of(false),selection:{anchor:3,head:16}}).state;
  assert.equal(copyPreviewMarkdown('DinoWM - 2024',state),'DinoWM - 2024','Source/split copy stays verbatim');
}
// Cached text maps preserve source boundaries in both directions, including code.
{
  const {createRenderedTextMap,previewSelectionRange}=await import('./src/live-preview.js');
  let decodes=0;
  const mapped=createRenderedTextMap('A &amp; B', ['A & B'],entity=>{decodes++;return markdown.utils.unescapeAll(entity);});
  assert.equal(mapped.sourceOffset(0,3),7);
  assert.deepEqual(mapped.textPoint(7),{index:0,offset:3});
  for(let i=0;i<100;i++) {mapped.sourceOffset(0,3);mapped.textPoint(7);}
  assert.equal(decodes,1,'Repeated pointer lookups must not decode the source again');
  const raw=String.raw`a\*b &amp; c`;
  const code=createRenderedTextMap(raw,[{text:raw,literal:true}]);
  for(let i=0;i<=raw.length;i++) {
    assert.equal(code.sourceOffset(0,i),i);
    assert.deepEqual(code.textPoint(i),{index:0,offset:i});
  }
  const mixed=createRenderedTextMap('Text `a\\*b &amp;` end',[
    {text:'Text '},{text:String.raw`a\*b &amp;`,literal:true},{text:' end'}
  ],markdown.utils.unescapeAll);
  assert.equal(mixed.sourceOffset(1,3),9);
  assert.equal(mixed.sourceOffset(2,4),21);
  const state=EditorState.create({doc:'first line\nsecond line\nthird line'});
  assert.deepEqual([previewSelectionRange(state,3,17,3).anchor,previewSelectionRange(state,3,17,3).head],[0,22]);
  assert.deepEqual([previewSelectionRange(state,17,3,3).anchor,previewSelectionRange(state,17,3,3).head],[22,0]);
  const word=previewSelectionRange(state,7,2,2);
  assert.equal(state.sliceDoc(word.from,word.to),'first line');
}
// Frozen dragging updates the selection without rebuilding 2,000 block widgets.
{
  const {livePreview,renderMode,renderedBlocks,editingBlock,previewPointer}=await import('./src/live-preview.js');
  const text=Array.from({length:2000},(_,i)=>`Paragraph ${i}`).join('\n\n');
  let position=0;
  const blocks=text.split('\n\n').map(text=>{const block={from:position,to:position+text.length,html:`<p>${text}</p>`,height:40};position+=text.length+2;return block;});
  let state=EditorState.create({doc:text,extensions:[livePreview]});
  state=state.update({effects:[renderedBlocks.of(blocks),renderMode.of(true),previewPointer.of({active:true}),editingBlock.of(true)]}).state;
  const decorations=state.field(livePreview).decorations;
  assert.equal(decorations.size,2000);
  for(let i=1;i<200;i++) {
    state=state.update({selection:{anchor:3,head:blocks[i].from+4}}).state;
    assert.equal(state.field(livePreview).decorations,decorations);
  }
  state=state.update({effects:previewPointer.of({active:false})}).state;
  assert.equal(state.field(livePreview).pointerFrozen,true);
  assert.equal(state.field(livePreview).decorations,decorations);
  state=state.update({effects:renderMode.of(false)}).state;
  assert.equal(state.field(livePreview).pointerFrozen,false);
  assert.equal(state.field(livePreview).decorations.size,0);
}
// Italic must not remove half of an existing bold delimiter.
{
  const {formatMarkdown}=await import('./src/markdown-shortcuts.js');
  const {livePreview,renderMode}=await import('./src/live-preview.js');
  for(const enabled of [false,true]) {
    const view={state:EditorState.create({doc:'**word**',selection:{anchor:2,head:6},extensions:[livePreview]}),dispatch(tr){this.state=(tr.state?tr:this.state.update(tr)).state;}};
    view.dispatch({effects:renderMode.of(enabled)});
    formatMarkdown(view,'italic');assert.equal(view.state.doc.toString(),'***word***');
    formatMarkdown(view,'italic');assert.equal(view.state.doc.toString(),'**word**');
    view.dispatch({selection:{anchor:0,head:8}});
    formatMarkdown(view,'italic');assert.equal(view.state.doc.toString(),'***word***');
  }
}
const url='https://example.com/a.webp';
const images=collectArticleImages(`![A](${url})\n\n<img src="${url}"/>\n\n\`\`\`md\n![忽略](https://example.com/code.png)\n\`\`\``,{banner_img:url});
assert.equal(images.length,1);
assert.equal(images[0].count,3);
assert.deepEqual(images[0].fields,['banner_img']);
const articles=[articleRecord('a',{title:'文章甲',date:'2026-01-01',body:`![A](${url})`,banner_img:url}),articleRecord('b',{title:'文章乙',date:'2026-02-01',body:'![B](https://example.com/b.png)'})];
const catalog=mediaCatalog(articles);
assert.equal(filterMedia(catalog,{sort:'recent'})[0].name,'b.png');
assert.equal(filterMedia(catalog,{sort:'most'})[0].count,2);
assert.equal(filterMedia(catalog,{query:'banner_img'}).length,1);
assert.equal(filterMedia(catalog,{article:'b',format:'webp'}).length,0);
assert.equal(modeAtRatio(0),'render');assert.equal(modeAtRatio(50),'split');assert.equal(modeAtRatio(100),'source');
assert.equal(dividerRatio('source',50),100);assert.equal(dividerRatio('render',50),0);
for(const reversed of [false,true]) for(const mode of ['source','render']) assert.equal(modeAtRatio(dividerRatio(mode,50,reversed),reversed),mode);
assert.equal(dividerRatio('split',35,true),35);

const originalWorker=globalThis.Worker;
const workers=[];
class FakeWorker {
  constructor(){this.messages=[];workers.push(this);}
  postMessage(message){this.messages.push(message);}
  terminate(){this.terminated=true;}
  reply(data={}){this.onmessage({data:{id:this.messages.at(-1).id,...data}});}
}
try {
  globalThis.Worker=FakeWorker;
  const {DocumentRenderer,requestArticleRecord}=await import('./src/analysis-client.js');
  const articleA=requestArticleRecord('a',{}),articleB=requestArticleRecord('b',{});
  const results=[];const renderer=new DocumentRenderer(result=>results.push(result));
  renderer.request(1,'old',true);renderer.request(2,'latest',true);
  const worker=workers[0];worker.reply({article:{id:'a'}});
  assert.equal(worker.messages.at(-1).text,'latest'); // Interactive work wins.
  worker.onmessage({data:{id:-1,blocks:[]}});assert.equal(results.length,0);
  worker.reply({blocks:[],headings:[],images:[]});
  assert.equal(results[0].id,2);
  assert.equal(worker.messages.at(-1).articleId,'b');worker.reply({article:{id:'b'}});
  await Promise.all([articleA,articleB]);
  const count=worker.messages.length;renderer.request(3,'latest',true);await Promise.resolve();
  assert.equal(worker.messages.length,count);assert.equal(results.at(-1).id,3);
  renderer.request(4,'fails',true);worker.onerror();assert.ok(results.at(-1).error);
  renderer.request(5,'retry',true);assert.equal(workers.length,2);workers[1].reply({blocks:[]});assert.equal(results.at(-1).id,5);
  renderer.request(6,'destroyed',true);renderer.destroy();const before=results.length;workers[1].reply({blocks:[]});assert.equal(results.length,before);
  const {renderExportSnapshot,exportFilename}=await import('./src/export-utils.js');
  assert.equal(exportFilename('论文: A/B?'), '论文_ A_B_');
  assert.equal(exportFilename('...  '), '文章正文');
  const exported=renderExportSnapshot('export body');
  workers.at(-1).reply({blocks:[{html:'<p>export body</p>'}]});
  assert.equal((await exported).blocks[0].html,'<p>export body</p>');
  const cancelled=new AbortController();
  const pendingExport=renderExportSnapshot('cancelled export',cancelled.signal);
  cancelled.abort();await assert.rejects(pendingExport,/导出已取消/);
  workers.at(-1).reply({blocks:[]});
  const messageCount=workers.at(-1).messages.length;
  await assert.rejects(renderExportSnapshot('never queued',cancelled.signal),/导出已取消/);
  assert.equal(workers.at(-1).messages.length,messageCount);
  const failedExport=renderExportSnapshot('broken export');
  workers.at(-1).reply({error:'解析失败'});
  await assert.rejects(failedExport,/解析失败/);
  globalThis.Worker=class {constructor(){throw new Error('blocked worker');}};
  const failed=await import('./src/analysis-client.js?constructor-failure');
  await assert.rejects(failed.requestArticleRecord('failure',{}),/解析器加载失败/);
  globalThis.Worker=FakeWorker;
  const recovered=failed.requestArticleRecord('recovered',{});workers.at(-1).reply({article:{id:'recovered'}});
  assert.equal((await recovered).id,'recovered');
} finally {globalThis.Worker=originalWorker;}
const {reloadDocumentImages}=await import('./src/images.js');
const originalFetch=globalThis.fetch;
try {
  let inFlight=0,peak=0;
  const requests=[];
  globalThis.fetch=async (url,options)=>{
    requests.push({url,options});peak=Math.max(peak,++inFlight);
    await Promise.resolve();inFlight--;
    return {blob:async()=>new Blob()};
  };
  const root={querySelectorAll:()=>[]};
  const records=Array.from({length:7},(_,i)=>({url:'https://images.example/'+i+'.png?signature=keep'}));
  const count=await reloadDocumentImages(root,[...records,records[0]],new AbortController().signal,()=>{});
  assert.equal(count,7);assert.equal(requests.length,7);assert.ok(peak<=4);
  assert.equal(requests[0].url,records[0].url);
  assert.ok(requests.every(({options})=>options.cache==='reload' && options.credentials==='omit'));
  const cancelled=new AbortController();cancelled.abort();
  await reloadDocumentImages(root,records,cancelled.signal,()=>{});
  assert.equal(requests.length,7);
} finally {globalThis.fetch=originalFetch;}
// Editor backup compatibility and lifecycle: old drafts, cancelled timers and blocked storage.
{
  const {EditorBackup, preference, storePreference} = await import('./src/studio-storage.js');
  const records = new Map();
  let writes = 0, body = 'original';
  const notices = [];
  const storage = {getItem:key => records.get(key) ?? null,
    setItem:(key,value) => { records.set(key,value); writes++; }, removeItem:key => records.delete(key)};
  const backup = new EditorBackup({entryKey:'posts/example', value:body, getValue:() => body,
    notice:message => notices.push(message), storage:() => storage});
  const key = 'studio:backup:v1:posts/example:body';
  records.set(key, JSON.stringify({version:1, body:'older draft', base:'original', time:123}));
  assert.equal(backup.read().body, 'older draft');
  assert.equal(new EditorBackup({entryKey:'posts/other', value:body, getValue:() => body,
    notice:() => {}, storage:() => storage}).read(), null);
  for (const invalid of ['{bad', JSON.stringify({version:2,body:'draft',time:123}),
    JSON.stringify({version:1,body:'original\n',time:123}), JSON.stringify({version:1,body:'draft',time:null})]) {
    records.set(key, invalid);
    assert.equal(backup.read(), null);
  }
  body = 'changed'; backup.changed(); backup.flush();
  assert.equal(JSON.parse(records.get(key)).body, body);
  assert.equal(JSON.parse(records.get(key)).base, 'original');
  body = 'original'; backup.changed(); backup.flush();
  assert.equal(records.has(key), false);
  body = 'saved body'; backup.changed(); backup.saved();
  assert.equal(records.has(key), false);
  body = 'edit after save'; backup.changed(); backup.destroy();
  assert.equal(JSON.parse(records.get(key)).base, 'saved body');
  assert.equal(JSON.parse(records.get(key)).body, body);
  const savedWrites = writes;
  // A disposed editor or completed CMS save must not leave delayed writes.
  await new Promise(resolve => setTimeout(resolve, 550));
  assert.equal(writes, savedWrites);
  backup.saved(); assert.equal(records.has(key), false);
  const blocked = new EditorBackup({entryKey:'blocked', value:'', getValue:() => 'draft',
    storage:() => {throw Error('storage disabled');}, notice:message => notices.push(message)});
  assert.equal(blocked.read(), null);
  blocked.changed(); blocked.destroy();
  assert.match(notices.at(-1), /本地空间不足或不可用/);
  assert.doesNotThrow(() => blocked.saved());
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  try {
    Object.defineProperty(globalThis, 'localStorage', {configurable:true, get:() => storage});
    storePreference('mode', 'split');
    assert.equal(records.get('studio:mode'), 'split');
    assert.equal(preference('mode', 'render'), 'split');
    Object.defineProperty(globalThis, 'localStorage', {configurable:true, get:() => {throw Error('blocked');}});
    assert.equal(preference('mode', 'render'), 'render');
    assert.doesNotThrow(() => storePreference('mode', 'source'));
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor);
    else delete globalThis.localStorage;
  }
}
console.log('Passed: editor draft compatibility, save/disposal timer cancellation and storage failure fallback.');
console.log('Passed: guarded gateway imports; Markdown/Fluid/math/HTML; media indexing/filtering; split endpoints; worker priority/coalescing/cache/failure/retry/disposal; source/render syntax highlighting; export snapshots/cancellation/names; image reload deduplication/concurrency/cancellation.');
