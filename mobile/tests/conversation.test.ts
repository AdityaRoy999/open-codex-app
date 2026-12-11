import assert from 'node:assert/strict';
import test from 'node:test';
import { drawingReducer, EMPTY_DRAWING, normalizedPoint, strokePath } from '../src/features/conversation/drawing';
import { markdownBlocks, markdownPlainText } from '../src/features/conversation/markdown';

test('markdown preserves siblings after nested inline emphasis', () => {
  const blocks = markdownBlocks('before **bold *inside* tail** after [link](https://example.com)');
  const paragraph = blocks[0];
  assert.equal(paragraph?.type, 'paragraph');
  assert.equal(markdownPlainText('before **bold *inside* tail** after [link](https://example.com)'), 'before bold inside tail after link');
  assert.equal(paragraph?.children?.at(-1)?.type, 'link');
  assert.equal(paragraph?.children?.at(-2)?.text, ' after ');
});

test('markdown retains all table rows and cells', () => {
  const table = markdownBlocks('| Name | Value |\n| --- | ---: |\n| one | 1 |\n| two | 2 |')[0];
  assert.equal(table?.type, 'table');
  const rows: typeof table[] = [];
  const visit = (node: typeof table) => {
    if (node?.type === 'tableRow') rows.push(node);
    node?.children?.forEach(visit);
  };
  visit(table);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map(row => row?.children?.map(cell => cell.children?.[0]?.text)), [['Name', 'Value'], ['one', '1'], ['two', '2']]);
});

test('drawing coordinates stay normalized and render in the target aspect ratio', () => {
  assert.deepEqual(normalizedPoint(150, -5, 100, 50), { x: 1, y: 0 });
  const stroke = { tool: 'pen' as const, color: '#fff', width: 0.02, points: [{ x: 0, y: 0 }, { x: 1, y: 1 }] };
  assert.equal(strokePath(stroke, 200, 100), 'M0.00,0.00 L200.00,100.00');
  const committed = drawingReducer(EMPTY_DRAWING, { type: 'commit', stroke });
  assert.equal(committed.strokes.length, 1);
  assert.equal(drawingReducer(committed, { type: 'undo' }).strokes.length, 0);
  assert.equal(drawingReducer(drawingReducer(committed, { type: 'undo' }), { type: 'redo' }).strokes.length, 1);
});

console.log('Conversation markdown and drawing tests passed.');
