export type Point = { x: number; y: number };
export type DrawingTool = 'pen' | 'highlighter' | 'arrow' | 'rectangle';
export type Stroke = { tool: DrawingTool; color: string; width: number; points: Point[] };
export type DrawingState = { strokes: Stroke[]; undo: Stroke[][]; redo: Stroke[][] };
export type DrawingAction =
  | { type: 'reset' }
  | { type: 'commit'; stroke: Stroke }
  | { type: 'undo' }
  | { type: 'redo' }
  | { type: 'clear' };

export const EMPTY_DRAWING: DrawingState = { strokes: [], undo: [], redo: [] };
export const MAX_HISTORY = 100;

export function normalizedPoint(x: number, y: number, width: number, height: number): Point {
  if (!(width > 0) || !(height > 0) || !Number.isFinite(x) || !Number.isFinite(y)) return { x: 0, y: 0 };
  return { x: Math.max(0, Math.min(1, x / width)), y: Math.max(0, Math.min(1, y / height)) };
}

export function addStrokePoint(stroke: Stroke, point: Point): Stroke {
  const last = stroke.points.at(-1);
  if (last?.x === point.x && last?.y === point.y) return stroke;
  const safe = normalizedPoint(point.x, point.y, 1, 1);
  return stroke.tool === 'arrow' || stroke.tool === 'rectangle'
    ? { ...stroke, points: stroke.points.length ? [stroke.points[0], safe] : [safe] }
    : { ...stroke, points: [...stroke.points, safe] };
}

export function drawingReducer(state: DrawingState, action: DrawingAction): DrawingState {
  if (action.type === 'reset') return EMPTY_DRAWING;
  if (action.type === 'commit') {
    if (!action.stroke.points.length) return state;
    return { strokes: [...state.strokes, action.stroke], undo: [...state.undo, state.strokes].slice(-MAX_HISTORY), redo: [] };
  }
  if (action.type === 'undo') {
    if (!state.undo.length) return state;
    return { strokes: state.undo.at(-1)!, undo: state.undo.slice(0, -1), redo: [...state.redo, state.strokes].slice(-MAX_HISTORY) };
  }
  if (action.type === 'redo') {
    if (!state.redo.length) return state;
    return { strokes: [...state.redo.at(-1)!], undo: [...state.undo, state.strokes].slice(-MAX_HISTORY), redo: state.redo.slice(0, -1) };
  }
  if (!state.strokes.length) return state;
  return { strokes: [], undo: [...state.undo, state.strokes].slice(-MAX_HISTORY), redo: [] };
}

export function strokePath(stroke: Stroke, width: number, height: number): string {
  if (!stroke.points.length || width <= 0 || height <= 0) return '';
  const [first, ...rest] = stroke.points;
  const point = (p: Point) => `${(p.x * width).toFixed(2)},${(p.y * height).toFixed(2)}`;
  if (stroke.tool === 'rectangle') {
    const last = rest.at(-1) ?? first;
    const x1 = Math.min(first.x, last.x) * width;
    const y1 = Math.min(first.y, last.y) * height;
    const x2 = Math.max(first.x, last.x) * width;
    const y2 = Math.max(first.y, last.y) * height;
    return `M${x1.toFixed(2)},${y1.toFixed(2)} L${x2.toFixed(2)},${y1.toFixed(2)} L${x2.toFixed(2)},${y2.toFixed(2)} L${x1.toFixed(2)},${y2.toFixed(2)} Z`;
  }
  if (stroke.tool === 'arrow') {
    const last = rest.at(-1) ?? first;
    const x1 = first.x * width, y1 = first.y * height, x2 = last.x * width, y2 = last.y * height;
    const angle = Math.atan2(y2 - y1, x2 - x1);
    const head = Math.min(Math.hypot(x2 - x1, y2 - y1) * .45, Math.min(width, height) * .025);
    const left = `${(x2 - head * Math.cos(angle - Math.PI / 6)).toFixed(2)},${(y2 - head * Math.sin(angle - Math.PI / 6)).toFixed(2)}`;
    const right = `${(x2 - head * Math.cos(angle + Math.PI / 6)).toFixed(2)},${(y2 - head * Math.sin(angle + Math.PI / 6)).toFixed(2)}`;
    return `M${point(first)} L${point(last)} M${left} L${point(last)} L${right}`;
  }
  return `M${point(first)}${rest.map(p => ` L${point(p)}`).join('')}`;
}

export function annotatedImageName(name?: string): string {
  const base = String(name || 'image').split(/[\\/]/).pop() || 'image';
  const safe = base.replace(/\.[^.]+$/, '').replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '').trim().slice(0, 160);
  return `${safe || 'image'}-annotated.png`;
}
