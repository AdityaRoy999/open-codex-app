import React, { useCallback, useMemo, useReducer, useRef, useState } from 'react';
import { ActivityIndicator, Image, Modal, Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { Gesture, GestureDetector, GestureHandlerRootView } from 'react-native-gesture-handler';
import Svg, { Path } from 'react-native-svg';
import { captureRef } from 'react-native-view-shot';
import { SolarIcon } from '../../ui/solar';
import { colors } from '../../ui/theme';
import { addStrokePoint, DrawingTool, drawingReducer, EMPTY_DRAWING, normalizedPoint, Stroke, strokePath } from './drawing';

export type ImageSource = { uri: string; headers?: Record<string, string> };
export type ImageEditorProps = {
  visible: boolean;
  source: ImageSource | null;
  name?: string;
  onClose: () => void;
  onSave: (uri: string) => Promise<void>;
};

const PALETTE = ['#EF4444', '#F59E0B', '#3B82F6', '#22C55E', '#FFFFFF', '#171719'];
const TOOLS: { id: DrawingTool; title: string; icon: string }[] = [
  { id: 'pen', title: 'Pen', icon: 'pen-linear' }, { id: 'highlighter', title: 'Highlight', icon: 'highlighter-linear' },
  { id: 'arrow', title: 'Arrow', icon: 'alt-arrow-up-linear' }, { id: 'rectangle', title: 'Rectangle', icon: 'square-top-down-linear' },
];

export const ImageEditor = React.memo(function ImageEditor(props: ImageEditorProps) {
  if (!props.visible) return null;
  return <ImageEditorSession key={`${props.source?.uri ?? 'sketch'}:${props.name ?? ''}`} {...props} />;
});

function ImageEditorSession({ visible, source, name, onClose, onSave }: ImageEditorProps) {
  const window = useWindowDimensions();
  const [drawing, dispatch] = useReducer(drawingReducer, EMPTY_DRAWING);
  const [tool, setTool] = useState<DrawingTool>('pen');
  const [color, setColor] = useState(PALETTE[0]);
  const [brush, setBrush] = useState(4);
  const [background, setBackground] = useState<'white' | 'transparent'>('white');
  const [imageSize, setImageSize] = useState<{ width: number; height: number } | null>(null);
  const [stage, setStage] = useState({ width: 0, height: 0 });
  const [active, setActive] = useState<Stroke | null>(null);
  const activeRef = useRef<Stroke | null>(null);
  const stageRef = useRef<React.ElementRef<typeof View>>(null);
  const [loaded, setLoaded] = useState(false);
  const [imageError, setImageError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const imageRatio = imageSize && imageSize.height > 0 ? imageSize.width / imageSize.height : 1;
  // The frame reports the available logical-pixel bounds. Keep the raster stage
  // at the source aspect ratio; export dimensions are chosen separately below.
  const stageWidth = stage.width > 0 ? stage.width : 0;
  const stageHeight = stage.height > 0 ? stage.height : 0;
  const width = stageWidth > 0 && (!source || imageSize) ? Math.max(1, Math.round(Math.min(stageWidth, stageHeight * imageRatio))) : 0;
  const height = width > 0 ? Math.max(1, Math.round(width / imageRatio)) : 0;
  const turns = drawing.strokes;
  const canDraw = visible && (source === null || loaded) && !saving && width > 0 && height > 0;

  const begin = useCallback((x: number, y: number) => {
    if (!canDraw) return;
    const next: Stroke = { tool, color, width: brush / Math.max(1, Math.min(width, height)), points: [normalizedPoint(x, y, width, height)] };
    activeRef.current = next; setActive(next); setSaveError(null);
  }, [brush, canDraw, color, height, tool, width]);
  const move = useCallback((x: number, y: number) => {
    const current = activeRef.current;
    if (!current) return;
    const next = addStrokePoint(current, normalizedPoint(x, y, width, height));
    activeRef.current = next; setActive(next);
  }, [height, width]);
  const finish = useCallback(() => {
    const current = activeRef.current;
    if (current) dispatch({ type: 'commit', stroke: current });
    activeRef.current = null; setActive(null);
  }, []);
  // The gesture builder retains callbacks for future touch events; those callbacks intentionally update ref-backed stroke state.
  // eslint-disable-next-line react-hooks/refs
  const pan = useMemo(() => Gesture.Pan().runOnJS(true).minDistance(0).onBegin(event => begin(event.x, event.y)).onUpdate(event => move(event.x, event.y)).onEnd(finish).onFinalize(finish), [begin, finish, move]);

  const save = useCallback(async () => {
    if (!stageRef.current || saving || !canDraw) return;
    const hadActiveStroke = !!activeRef.current;
    if (hadActiveStroke) finish();
    setSaving(true); setSaveError(null);
    try {
      // `finish` queues the final stroke in React state. Wait for that commit
      // before taking the native snapshot so a stroke ending on Save is kept.
      if (hadActiveStroke) await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      const exportScale = imageSize ? Math.min(1, 4096 / Math.max(imageSize.width, imageSize.height)) : Math.min(1, 4096 / Math.max(width, height));
      const uri = await captureRef(stageRef.current, { format: 'png', result: 'tmpfile', quality: 1, width: Math.max(1, Math.round((imageSize?.width || width) * exportScale)), height: Math.max(1, Math.round((imageSize?.height || height) * exportScale)) });
      await onSave(uri);
      onClose();
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not save this image.';
      setSaveError(`${message} Your drawing is still here; try saving again.`);
    } finally { setSaving(false); }
  }, [canDraw, finish, height, imageSize, onClose, onSave, saving, width]);

  const close = useCallback(() => { if (!saving) onClose(); }, [onClose, saving]);
  const imageSource = source ? { uri: source.uri, ...(source.headers ? { headers: source.headers } : {}) } : null;
  const strokes = active ? [...turns, active] : turns;
  return <Modal visible={visible} transparent animationType="fade" onRequestClose={close} statusBarTranslucent>
    <GestureHandlerRootView style={{ flex: 1 }}><View style={styles.backdrop}>
      <View style={[styles.sheet, { maxHeight: Math.max(300, window.height - 40) }]}>
        <View style={styles.header}>
          <View style={{ flex: 1 }}><Text style={styles.title}>{source ? 'Mark up image' : 'Sketch'}</Text><Text numberOfLines={1} style={styles.filename}>{name || 'Untitled image'}</Text></View>
          <ToolbarButton label="Close editor" disabled={saving} onPress={close}><SolarIcon name="close-linear" /></ToolbarButton>
        </View>

        <View style={[styles.stageFrame, {height:Math.max(160,Math.min(340,window.height*.36))}]} onLayout={event => setStage(event.nativeEvent.layout)}>
          {source && imageSource && width > 0 && height > 0 ? <GestureDetector gesture={pan}><ViewShotHost ref={stageRef} width={width} height={height} background={background}>
            <Image source={imageSource} onLoad={event => { const { width: w, height: h } = event.nativeEvent.source; if (w && h) { setImageSize({ width: w, height: h }); setLoaded(true); setImageError(null); } }} onError={event => { setLoaded(false); setImageError(event.nativeEvent.error || 'This image could not be loaded.'); }} resizeMode="stretch" style={{ position: 'absolute', left: 0, top: 0, width, height }} />
            {loaded && <Svg pointerEvents="none" width={width} height={height} viewBox={`0 0 ${width} ${height}`}>
              {strokes.map((stroke, index) => stroke.points.length ? <Path key={index} d={strokePath(stroke, width, height)} fill={stroke.tool === 'rectangle' ? 'none' : stroke.tool === 'highlighter' ? stroke.color : 'none'} fillOpacity={stroke.tool === 'highlighter' ? 0.24 : 1} stroke={stroke.color} strokeOpacity={stroke.tool === 'highlighter' ? 0.34 : 1} strokeWidth={stroke.width * Math.min(width, height) * (stroke.tool === 'highlighter' ? 4 : 1)} strokeLinecap="round" strokeLinejoin="round" /> : null)}
            </Svg>}
          </ViewShotHost></GestureDetector> : source && imageSource ? <View style={[styles.sourceLoader, { width: stage.width, height: stage.height }]}>
            <Image source={imageSource} onLoad={event => { const { width: w, height: h } = event.nativeEvent.source; if (w && h) { setImageSize({ width: w, height: h }); setLoaded(true); setImageError(null); } }} onError={event => { setLoaded(false); setImageError(event.nativeEvent.error || 'This image could not be loaded.'); }} resizeMode="contain" style={{ width: stage.width, height: stage.height }} />
            {!imageError && <View style={styles.loadingLabel}><ActivityIndicator color={colors.accent} /><Text style={styles.hint}>Loading original image…</Text></View>}
            {!!imageError && <View style={styles.loadingLabel}><Text style={styles.errorText}>{imageError}</Text></View>}
          </View> : source ? <View style={styles.loading}>
            {imageError ? <><Text style={styles.errorText}>{imageError}</Text><Text style={styles.hint}>Check the image and try opening markup again.</Text></> : <><ActivityIndicator color={colors.accent} /><Text style={styles.hint}>Loading original image…</Text></>}
          </View> : width > 0 && height > 0 ? <GestureDetector gesture={pan}>
            <ViewShotHost ref={stageRef} width={width} height={height} background={background} style={{ backgroundColor: background === 'white' ? '#FFFFFF' : 'transparent' }}>
              <Svg pointerEvents="none" width={width} height={height} viewBox={`0 0 ${width} ${height}`}>
                {strokes.map((stroke, index) => stroke.points.length ? <Path key={index} d={strokePath(stroke, width, height)} fill={stroke.tool === 'highlighter' ? stroke.color : 'none'} fillOpacity={stroke.tool === 'highlighter' ? 0.24 : 1} stroke={stroke.color} strokeOpacity={stroke.tool === 'highlighter' ? 0.34 : 1} strokeWidth={stroke.width * Math.min(width, height) * (stroke.tool === 'highlighter' ? 4 : 1)} strokeLinecap="round" strokeLinejoin="round" /> : null)}
              </Svg>
            </ViewShotHost>
          </GestureDetector> : <View style={styles.loading}><Text style={styles.hint}>Preparing canvas…</Text></View>}
        </View>

        <ScrollView style={styles.tools} contentContainerStyle={{ gap: 10, paddingBottom: 4 }}>
          <View style={styles.toolRow}>{TOOLS.map(entry => <ToolbarButton key={entry.id} label={entry.title} selected={tool === entry.id} disabled={!canDraw} onPress={() => setTool(entry.id)}><SolarIcon name={entry.icon} color={tool === entry.id ? colors.accent : colors.text}/></ToolbarButton>)}</View>
          <View style={styles.toolRow}>
            <ToolbarButton label="Undo" disabled={saving || drawing.undo.length === 0} onPress={() => dispatch({ type: 'undo' })}><SolarIcon name="undo-left-linear" /></ToolbarButton>
            <ToolbarButton label="Redo" disabled={saving || drawing.redo.length === 0} onPress={() => dispatch({ type: 'redo' })}><SolarIcon name="undo-right-linear" /></ToolbarButton>
            <ToolbarButton label="Clear drawing" disabled={saving || drawing.strokes.length === 0} onPress={() => dispatch({ type: 'clear' })}><SolarIcon name="trash-bin-trash-linear" /><Text style={styles.toolButtonText}>Clear</Text></ToolbarButton>
            {!source && <ToolbarButton label={background === 'white' ? 'Use transparent background' : 'Use white background'} selected onPress={() => setBackground(value => value === 'white' ? 'transparent' : 'white')}>{background === 'white' ? 'White' : 'Transparent'}</ToolbarButton>}
          </View>
          <View style={styles.toolRow}>{PALETTE.map(value => <Pressable key={value} accessibilityRole="button" accessibilityLabel={`Ink color ${value}`} accessibilityState={{ selected: color === value }} disabled={!canDraw} onPress={() => setColor(value)} style={[styles.swatch, { backgroundColor: value }, value === '#FFFFFF' && { borderColor: colors.muted }, color === value && styles.selectedSwatch]} />)}</View>
          <View style={styles.toolRow}>{[2, 4, 8].map(value => <ToolbarButton key={value} label={`${value}px brush width`} selected={brush === value} disabled={!canDraw} onPress={() => setBrush(value)}>{value === 2 ? 'Fine' : value === 4 ? 'Medium' : 'Bold'}</ToolbarButton>)}</View>
        </ScrollView>
        <Text style={styles.hint}>{source ? 'Draw with one finger. Strokes scale with the original image.' : 'Draw a sketch. Choose a white or transparent background.'}</Text>
        {saveError && <Text accessibilityRole="alert" style={styles.errorText}>{saveError}</Text>}
        <View style={styles.footer}><ToolbarButton label="Cancel" disabled={saving} onPress={close}>Cancel</ToolbarButton><Pressable accessibilityRole="button" accessibilityLabel={saving ? 'Saving image' : 'Save image'} disabled={!canDraw || saving} onPress={() => void save()} style={[styles.saveButton, (!canDraw || saving) && { opacity: .55 }]}>{saving ? <ActivityIndicator color={colors.bg} /> : <Text style={styles.saveText}>Save image</Text>}</Pressable></View>
      </View>
    </View></GestureHandlerRootView>
  </Modal>;
}

const ViewShotHost = React.forwardRef<React.ElementRef<typeof View>, { width: number; height: number; background: 'white' | 'transparent'; style?: object; children: React.ReactNode }>(function ViewShotHost({ width, height, background, style, children }, ref) {
  return <View ref={ref} collapsable={false} style={[{ width, height, overflow: 'hidden', backgroundColor: background === 'white' ? '#FFFFFF' : 'transparent' }, style]}>{children}</View>;
});

function ToolbarButton({ children, label, selected, disabled, onPress }: { children: React.ReactNode; label: string; selected?: boolean; disabled?: boolean; onPress: () => void }) {
  return <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ selected, disabled }} disabled={disabled} onPress={onPress} style={[styles.toolButton, selected && styles.toolSelected, disabled && { opacity: .4 }]}>{typeof children === 'string' ? <Text numberOfLines={1} style={[styles.toolButtonText, selected && { color: colors.accent }]}>{children}</Text> : children}</Pressable>;
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: 'rgba(3,5,9,.88)', justifyContent: 'center', alignItems: 'center', padding: 12 },
  sheet: { width: '100%', maxWidth: 720, backgroundColor: colors.panel, borderColor: colors.line, borderWidth: 1, borderRadius: 20, padding: 14, gap: 11 },
  header: { flexDirection: 'row', alignItems: 'center', gap: 10 }, title: { color: colors.text, fontSize: 19, fontWeight: '800' }, filename: { color: colors.muted, fontSize: 12, marginTop: 3 },
  stageFrame: { minHeight: 180, maxHeight: '48%', width: '100%', backgroundColor: '#080B11', borderRadius: 13, borderWidth: 1, borderColor: colors.line, overflow: 'hidden', alignItems: 'center', justifyContent: 'center' },
  loading: { width: '100%', minHeight: 180, alignItems: 'center', justifyContent: 'center', gap: 8, padding: 18 }, hint: { color: colors.muted, fontSize: 12, lineHeight: 17 }, errorText: { color: colors.red, fontSize: 13, lineHeight: 19 },
  sourceLoader: { alignItems: 'center', justifyContent: 'center' }, loadingLabel: { position: 'absolute', alignItems: 'center', gap: 8, maxWidth: '80%' },
  tools: { flexGrow: 0, maxHeight: 176 }, toolRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', flexWrap: 'wrap', gap: 6 },
  toolButton: { minHeight: 38, minWidth: 42, paddingHorizontal: 10, justifyContent: 'center', alignItems: 'center', backgroundColor: colors.panel2, borderRadius: 10, borderWidth: 1, borderColor: colors.line },
  toolSelected: { borderColor: colors.accentStrong, backgroundColor: '#E9F1FF' }, toolButtonText: { color: colors.text, fontSize: 13, fontWeight: '600' },
  swatch: { width: 30, height: 30, borderRadius: 15, borderWidth: 2, borderColor: 'transparent' }, selectedSwatch: { borderColor: colors.accent, transform: [{ scale: 1.12 }] },
  footer: { flexDirection: 'row', gap: 8, alignItems: 'center', justifyContent: 'flex-end' }, saveButton: { minHeight: 44, minWidth: 132, borderRadius: 11, paddingHorizontal: 18, backgroundColor: colors.accent, alignItems: 'center', justifyContent: 'center' }, saveText: { color: colors.bg, fontWeight: '800', fontSize: 14 },
});
