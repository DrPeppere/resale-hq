import { useEffect, useRef, useState } from 'react';
import {
  Alert, Animated, FlatList, Keyboard, Modal, PanResponder, ScrollView, StyleSheet, Text, View, TouchableOpacity,
  TouchableWithoutFeedback, TextInput, Image, useWindowDimensions,
} from 'react-native';
import { CameraView, useCameraPermissions } from 'expo-camera';
import * as ImageManipulator from 'expo-image-manipulator';
import * as FileSystem from 'expo-file-system/legacy';
import * as ImagePicker from 'expo-image-picker';
import { StatusBar } from 'expo-status-bar';
import Drafts from './Drafts';
import * as store from './store';
import * as sync from './sync';
import * as pkg from './pkg';

const DEFAULT_SERVER = 'http://192.168.10.102:8790'; // the first computer, used until you add others
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One photo in the viewer: pinch to zoom, drag to pan while zoomed, double-tap to toggle zoom.
// At 1x it ignores touches so the surrounding list can swipe to the next photo.
function ZoomImage({ uri, width, height, active, onZoomChange }) {
  const scale = useRef(new Animated.Value(1)).current;
  const tx = useRef(new Animated.Value(0)).current;
  const ty = useRef(new Animated.Value(0)).current;
  const s = useRef(1);
  const t = useRef({ x: 0, y: 0 });
  const g = useRef({ pinchDist: 0, pinchScale: 1, count: 0, anchor: { x: 0, y: 0 } });
  const lastTap = useRef(0);

  const apply = (ns, nt) => {
    const maxX = (width * (ns - 1)) / 2;
    const maxY = (height * (ns - 1)) / 2;
    s.current = ns;
    t.current = { x: clamp(nt.x, -maxX, maxX), y: clamp(nt.y, -maxY, maxY) };
    scale.setValue(ns);
    tx.setValue(t.current.x);
    ty.setValue(t.current.y);
    onZoomChange(ns > 1.01);
  };
  const reset = () => apply(1, { x: 0, y: 0 });

  useEffect(() => { if (!active) reset(); }, [active]);

  const responder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => false,
      onMoveShouldSetPanResponder: (e) => e.nativeEvent.touches.length === 2 || s.current > 1.01,
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: () => { g.current.pinchDist = 0; g.current.count = 0; },
      onPanResponderMove: (e, gs) => {
        const touches = e.nativeEvent.touches;
        const st = g.current;
        if (touches.length !== st.count) {
          st.count = touches.length;
          st.anchor = { x: t.current.x - gs.dx, y: t.current.y - gs.dy };
        }
        let ns = s.current;
        if (touches.length === 2) {
          const d = Math.hypot(touches[0].pageX - touches[1].pageX, touches[0].pageY - touches[1].pageY);
          if (!st.pinchDist) { st.pinchDist = d; st.pinchScale = s.current; }
          ns = clamp((st.pinchScale * d) / st.pinchDist, 1, 5);
        } else {
          st.pinchDist = 0;
        }
        apply(ns, { x: st.anchor.x + gs.dx, y: st.anchor.y + gs.dy });
      },
      onPanResponderRelease: () => {
        g.current.pinchDist = 0;
        if (s.current < 1.05) reset();
      },
    })
  ).current;

  const onTap = () => {
    const now = Date.now();
    if (now - lastTap.current < 300) {
      if (s.current > 1.01) reset(); else apply(2.5, { x: 0, y: 0 });
      lastTap.current = 0;
    } else {
      lastTap.current = now;
    }
  };

  return (
    <View style={{ width, height, overflow: 'hidden' }} {...responder.panHandlers}>
      <TouchableWithoutFeedback onPress={onTap}>
        <Animated.Image
          source={{ uri }}
          resizeMode="contain"
          style={{ width, height, transform: [{ translateX: tx }, { translateY: ty }, { scale }] }}
        />
      </TouchableWithoutFeedback>
    </View>
  );
}

// Center-crop to a square, which is what Depop displays. Takes {uri, width, height}.
async function toSquare({ uri, width, height }) {
  const side = Math.min(width, height);
  const out = await ImageManipulator.manipulateAsync(
    uri,
    [{
      crop: {
        originX: Math.round((width - side) / 2),
        originY: Math.round((height - side) / 2),
        width: side,
        height: side,
      },
    }],
    { compress: 0.85, format: ImageManipulator.SaveFormat.JPEG }
  );
  return out.uri;
}

export default function App() {
  const { width, height } = useWindowDimensions();
  const [viewerIndex, setViewerIndex] = useState(null); // null = viewer closed
  const [zoomed, setZoomed] = useState(false);
  const [note, setNote] = useState('');
  const [showDrafts, setShowDrafts] = useState(false);
  const [showComputers, setShowComputers] = useState(false);
  const [toReview, setToReview] = useState(0);
  const [syncStatus, setSyncStatus] = useState({ computers: [], moving: 0, lastError: '' });
  const [addr, setAddr] = useState('');
  const [finding, setFinding] = useState('');
  const [pkgInfo, setPkgInfo] = useState({});

  // The phone keeps every item itself (store.js) and syncs with each computer on this Wi-Fi (sync.js).
  useEffect(() => {
    let unsub = () => {};
    const refresh = async () => {
      setItem(store.state.nextItem);
      let n = 0;
      for (const i of store.itemNumbers()) {
        const d = await store.readJson(`${store.itemDir(i)}/draft.json`);
        if (d && d.status === 'pending_review') n += 1;
      }
      setToReview(n);
    };
    store.init().then(() => {
      if (!store.state.computers.length) { store.state.computers.push({ address: DEFAULT_SERVER }); store.saveState(); }
      refresh();
      unsub = store.subscribe(refresh);
      sync.start();
      pkg.offerRemote(); // GitHub: grab the newest computer-app release (works away from any computer).
    });
    const off = sync.onStatus(setSyncStatus);
    const offPkg = pkg.onPkg(setPkgInfo);
    return () => { unsub(); off(); offPkg(); };
  }, []);
  const online = syncStatus.computers.some((c) => c.online);
  const [permission, requestPermission] = useCameraPermissions();
  const [item, setItem] = useState(1);
  const [photos, setPhotos] = useState([]); // current item, held on the phone until "Next item"
  const [pending, setPending] = useState(0);
  const [error, setError] = useState('');
  const [facing, setFacing] = useState('back');
  const [zoom, setZoom] = useState(0);
  const camera = useRef(null);
  const queue = useRef(Promise.resolve());
  const pinch = useRef({ dist: 0, zoom: 0 });

  if (!permission) return <View style={styles.center} />;
  if (!permission.granted) {
    return (
      <View style={styles.center}>
        <Text style={styles.text}>Camera access is needed to photograph items.</Text>
        <TouchableOpacity style={styles.btn} onPress={requestPermission}>
          <Text style={styles.btnText}>Allow camera</Text>
        </TouchableOpacity>
      </View>
    );
  }

  const snap = async () => {
    if (!camera.current) return;
    Keyboard.dismiss();
    if (photos.length >= 8) {
      Alert.alert('8 photos is the Depop limit', 'Delete one to take another, or tap Next item.');
      return;
    }
    const photo = await camera.current.takePictureAsync({ quality: 0.9 });
    const uri = await toSquare(photo);
    setPhotos((p) => [...p, uri]);
  };

  // Photos picked from the phone's gallery, cropped square like camera shots.
  const importPhotos = async () => {
    const room = 8 - photos.length;
    if (room <= 0) {
      Alert.alert('8 photos is the Depop limit', 'Delete one to add another, or tap Next item.');
      return;
    }
    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images'],
      allowsMultipleSelection: true,
      selectionLimit: room,
      quality: 1,
    });
    if (result.canceled) return;
    const added = [];
    for (const asset of result.assets.slice(0, room)) added.push(await toSquare(asset));
    setPhotos((p) => [...p, ...added]);
  };

  const removeCurrent = () => {
    Alert.alert('Delete this photo?', 'Then take it again.', [
      { text: 'Keep', style: 'cancel' },
      {
        text: 'Delete',
        style: 'destructive',
        onPress: () => {
          const i = viewerIndex;
          setPhotos((p) => p.filter((_, idx) => idx !== i));
          setZoomed(false);
          if (photos.length <= 1) setViewerIndex(null);
          else setViewerIndex(Math.min(i, photos.length - 2));
        },
      },
    ]);
  };

  // Saves the finished item on the phone (works with no Wi-Fi); sync sends it to a computer when one is around.
  const nextItem = () => {
    if (photos.length === 0) return;
    Keyboard.dismiss();
    const batch = photos;
    const itemNote = note.trim();
    setPhotos([]);
    setNote('');
    setItem((n) => n + 1);
    setPending((p) => p + 1);
    queue.current = queue.current.then(async () => {
      try {
        await store.newItem(batch, itemNote);
        setError('');
        sync.syncNow();
      } catch (e) {
        setError(`Could not save the item on the phone: ${e.message}`);
      } finally {
        setPending((p) => p - 1);
      }
    });
  };

  const addComputer = async () => {
    try { const name = await sync.addComputer(addr); setAddr(''); Alert.alert('Computer added', `${name} will stay in sync with this phone.`); }
    catch (e) { Alert.alert('Not added', e.message); }
  };
  const findComputers = async () => {
    setFinding('Looking on this Wi-Fi…');
    try {
      const found = await sync.findComputers();
      setFinding(found.length ? `Found ${found.map((f) => f.name).join(', ')}` : 'No computers found. Is Resale HQ open on one, on this Wi-Fi?');
    } catch (e) { setFinding(e.message); }
  };
  const ago = (t) => { if (!t) return 'never'; const s = Math.round((Date.now() - t) / 1000); return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)} min ago` : new Date(t).toLocaleString(); };

  const onTouchMove = (e) => {
    const t = e.nativeEvent.touches;
    if (t.length !== 2) return;
    const dist = Math.hypot(t[0].pageX - t[1].pageX, t[0].pageY - t[1].pageY);
    if (pinch.current.dist === 0) {
      pinch.current = { dist, zoom };
    } else {
      setZoom(clamp(pinch.current.zoom + ((dist - pinch.current.dist) / width) * 0.8, 0, 1));
    }
  };
  const onTouchEnd = (e) => {
    if (e.nativeEvent.touches.length < 2) pinch.current.dist = 0;
  };

  const last4 = photos.slice(-4);

  return (
    <View style={styles.container}>
      <StatusBar style="light" />
      <View style={styles.header}>
        <TouchableOpacity style={styles.syncBar} onPress={() => setShowComputers(true)}>
          <View style={[styles.dot, { backgroundColor: !syncStatus.computers.length ? '#888' : online ? '#2ecc71' : '#e74c3c' }]} />
          <Text style={styles.syncText} numberOfLines={1}>
            {online ? `Synced with ${syncStatus.computers.filter((c) => c.online).map((c) => c.name).join(', ')}` : 'No computer here (items are saved on the phone)'}
            {syncStatus.moving > 0 ? ` · copying ${syncStatus.moving}…` : ''}
          </Text>
          <Text style={styles.link}>Computers</Text>
        </TouchableOpacity>
        <View style={styles.statusRow}>
          <View style={{ width: 0 }} />
          <Text style={styles.status}>
            Item {item} · {photos.length}/8 photo{photos.length === 1 ? '' : 's'}
            {pending > 0 ? ' · saving…' : ''}
          </Text>
          <TouchableOpacity style={styles.pill} onPress={() => setShowDrafts(true)}>
            <Text style={styles.btnText}>Drafts{toReview > 0 ? ` (${toReview})` : ''}</Text>
          </TouchableOpacity>
        </View>
        {error ? <Text style={styles.error}>{error}</Text> : null}
      </View>

      <TextInput
        style={styles.note}
        value={note}
        onChangeText={setNote}
        placeholder="Note for this item: brand, size, flaws, measurements…"
        placeholderTextColor="#777"
        multiline
      />

      <View onTouchMove={onTouchMove} onTouchEnd={onTouchEnd} style={{ width, height: width }}>
        <CameraView ref={camera} style={StyleSheet.absoluteFill} facing={facing} zoom={zoom} />
        <View style={styles.camTools}>
          <TouchableOpacity style={styles.pill} onPress={() => setZoom((z) => clamp(z - 0.1, 0, 1))}>
            <Text style={styles.btnText}>−</Text>
          </TouchableOpacity>
          <Text style={styles.zoomLabel}>Zoom {Math.round(zoom * 100)}%</Text>
          <TouchableOpacity style={styles.pill} onPress={() => setZoom((z) => clamp(z + 0.1, 0, 1))}>
            <Text style={styles.btnText}>+</Text>
          </TouchableOpacity>
          <TouchableOpacity style={[styles.pill, { marginLeft: 12 }]} onPress={importPhotos}>
            <Text style={styles.btnText}>Gallery</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={[styles.pill, { marginLeft: 8 }]}
            onPress={() => { setFacing((f) => (f === 'back' ? 'front' : 'back')); setZoom(0); }}
          >
            <Text style={styles.btnText}>Flip</Text>
          </TouchableOpacity>
        </View>
      </View>

      <View style={styles.controls}>
        <View style={styles.grid}>
          {[0, 1, 2, 3].map((i) => (
            <TouchableOpacity
              key={i}
              style={styles.cell}
              disabled={!last4[i]}
              onPress={() => setViewerIndex(photos.length - last4.length + i)}
            >
              {last4[i] ? <Image source={{ uri: last4[i] }} style={styles.thumb} /> : null}
            </TouchableOpacity>
          ))}
        </View>
        <TouchableOpacity style={styles.shutter} onPress={snap} />
        <TouchableOpacity style={styles.next} onPress={nextItem}>
          <Text style={styles.btnText}>Next item</Text>
        </TouchableOpacity>
      </View>
      <Text style={styles.hint}>Next item saves it on this phone; it goes to a computer whenever one is on this Wi-Fi. Tap a thumbnail to inspect, zoom or delete.</Text>

      <Modal visible={showDrafts} animationType="slide" statusBarTranslucent onRequestClose={() => setShowDrafts(false)}>
        <Drafts syncStatus={syncStatus} onClose={() => setShowDrafts(false)} />
      </Modal>

      <Modal visible={showComputers} animationType="slide" statusBarTranslucent onRequestClose={() => setShowComputers(false)}>
        <ScrollView style={styles.sheet} contentContainerStyle={{ paddingBottom: 80 }} keyboardShouldPersistTaps="handled">
          <View style={styles.sheetBar}>
            <Text style={styles.sheetTitle}>Computers</Text>
            <TouchableOpacity onPress={() => setShowComputers(false)}><Text style={styles.link}>Done</Text></TouchableOpacity>
          </View>
          <Text style={styles.sheetHint}>
            Your items live on this phone. Every computer below gets a full copy whenever it's on the same Wi-Fi with
            Resale HQ open, and they all stay up to date through the phone. AI work goes to whichever computer is here.
          </Text>
          {syncStatus.computers.map((c) => (
            <View key={c.address} style={styles.pcRow}>
              <View style={[styles.dot, { backgroundColor: c.online ? '#2ecc71' : '#e74c3c' }]} />
              <View style={{ flex: 1 }}>
                <Text style={styles.pcName}>{c.name}</Text>
                <Text style={styles.sheetHint}>{c.address} · last sync {ago(c.lastSync)}</Text>
              </View>
              <TouchableOpacity onPress={() => Alert.alert(`Remove ${c.name}?`, 'It stops syncing with this phone. Nothing is deleted on either side.', [
                { text: 'Cancel', style: 'cancel' }, { text: 'Remove', style: 'destructive', onPress: () => sync.removeComputer(c.address) },
              ])}><Text style={[styles.link, { color: '#ff8080' }]}>Remove</Text></TouchableOpacity>
            </View>
          ))}
          {syncStatus.lastError ? <Text style={styles.error}>{syncStatus.lastError}</Text> : null}
          <TouchableOpacity style={[styles.btn, { alignItems: 'center', marginTop: 16 }]} onPress={findComputers}>
            <Text style={styles.btnText}>Find computers on this Wi-Fi</Text>
          </TouchableOpacity>
          {finding ? <Text style={styles.sheetHint}>{finding}</Text> : null}
          <Text style={[styles.sheetHint, { marginTop: 16 }]}>Or type the address shown on the computer (dashboard → Help):</Text>
          <View style={{ flexDirection: 'row', gap: 8, marginTop: 6 }}>
            <TextInput style={[styles.input, { flex: 1 }]} value={addr} onChangeText={setAddr} placeholder="192.168.1.20:8790"
              placeholderTextColor="#777" autoCapitalize="none" autoCorrect={false} keyboardType="url" />
            <TouchableOpacity style={styles.btn} onPress={addComputer}><Text style={styles.btnText}>Add</Text></TouchableOpacity>
          </View>

          <Text style={[styles.sheetTitle, { fontSize: 17, marginTop: 28 }]}>Computer app</Text>
          <Text style={styles.sheetHint}>
            The phone carries the newest Resale HQ for computers. It checks GitHub on startup (and when you tap
            Check GitHub below), and also takes it from a computer over Wi-Fi. Plug the phone into a computer
            (USB mode: File transfer): one that has Resale HQ offers to update itself; on a new one, copy
            resale-hq.zip from the phone's Download/Resale HQ folder and unzip it.
          </Text>
          <Text style={[styles.pcName, { fontSize: 14, marginTop: 8 }]}>
            {pkgInfo.version ? `On this phone: version ${pkgInfo.version}` : 'Not on the phone yet. Tap Check GitHub below.'}
          </Text>
          {pkgInfo.version ? (
            <Text style={styles.sheetHint}>
              {pkgInfo.saved === pkgInfo.version ? 'Saved in Download/Resale HQ, ready for USB.'
                : pkgInfo.folder ? 'Not saved to the folder yet.'
                  : 'Set the folder once: tap Choose folder, open Download, tap Create new folder, name it "Resale HQ", then Use this folder → Allow.'}
            </Text>
          ) : null}
          {pkgInfo.note ? <Text style={pkgInfo.state === 'error' ? styles.error : styles.sheetHint}>{pkgInfo.note}</Text> : null}
          <View style={{ flexDirection: 'row', gap: 8, marginTop: 8 }}>
            <TouchableOpacity style={[styles.btn, { flex: 1, alignItems: 'center' }]}
              onPress={() => pkg.offerRemote().catch(() => Alert.alert('GitHub', 'Could not check for a new version.'))}>
              <Text style={styles.btnText}>Check GitHub</Text>
            </TouchableOpacity>
            <TouchableOpacity style={[styles.btn, { flex: 1, alignItems: 'center' }]}
              onPress={() => pkg.chooseFolder().catch((e) => Alert.alert('Folder not set', e.message))}>
              <Text style={styles.btnText}>{pkgInfo.folder ? 'Change folder' : 'Choose folder'}</Text>
            </TouchableOpacity>
            {pkgInfo.folder && pkgInfo.version ? (
              <TouchableOpacity style={[styles.btn, { flex: 1, alignItems: 'center', backgroundColor: '#333' }]} onPress={() => pkg.save()}>
                <Text style={styles.btnText}>Save again</Text>
              </TouchableOpacity>
            ) : null}
          </View>
        </ScrollView>
      </Modal>

      <Modal visible={viewerIndex !== null} animationType="fade" statusBarTranslucent onRequestClose={() => setViewerIndex(null)}>
        <View style={styles.viewer}>
          {viewerIndex !== null && (
            <FlatList
              key={photos.length}
              data={photos}
              keyExtractor={(uri) => uri}
              horizontal
              pagingEnabled
              scrollEnabled={!zoomed}
              showsHorizontalScrollIndicator={false}
              initialScrollIndex={viewerIndex}
              getItemLayout={(_, i) => ({ length: width, offset: width * i, index: i })}
              onMomentumScrollEnd={(e) => {
                setViewerIndex(Math.round(e.nativeEvent.contentOffset.x / width));
                setZoomed(false);
              }}
              renderItem={({ item: uri, index }) => (
                <ZoomImage
                  uri={uri}
                  width={width}
                  height={height}
                  active={index === viewerIndex}
                  onZoomChange={index === viewerIndex ? setZoomed : () => {}}
                />
              )}
            />
          )}
          <View style={styles.viewerTop}>
            <Text style={styles.viewerCount}>
              {viewerIndex !== null ? `${viewerIndex + 1} / ${photos.length}` : ''}
            </Text>
            <TouchableOpacity style={styles.pill} onPress={() => setViewerIndex(null)}>
              <Text style={styles.btnText}>Close</Text>
            </TouchableOpacity>
          </View>
          <View style={styles.viewerBottom}>
            <TouchableOpacity style={[styles.pill, { backgroundColor: '#e63946' }]} onPress={removeCurrent}>
              <Text style={styles.btnText}>Delete &amp; retake</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  dot: { width: 12, height: 12, borderRadius: 6, marginRight: 8 },
  syncBar: { flexDirection: 'row', alignItems: 'center', backgroundColor: '#1a1a1a', borderRadius: 8, padding: 8 },
  syncText: { color: '#ccc', flex: 1, fontSize: 13 },
  link: { color: '#ff6b78', fontWeight: '700', marginLeft: 8 },
  sheet: { flex: 1, backgroundColor: '#111', paddingTop: 44, paddingHorizontal: 16 },
  sheetBar: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 },
  sheetTitle: { color: '#fff', fontSize: 20, fontWeight: '700' },
  sheetHint: { color: '#999', fontSize: 13, marginTop: 4 },
  pcRow: { flexDirection: 'row', alignItems: 'center', backgroundColor: '#1c1c1c', borderRadius: 10, padding: 12, marginTop: 10 },
  pcName: { color: '#fff', fontSize: 16, fontWeight: '600' },
  container: { flex: 1, backgroundColor: '#000' },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 },
  header: { paddingTop: 44, paddingHorizontal: 16, paddingBottom: 8 },
  text: { fontSize: 16, textAlign: 'center', marginBottom: 16 },
  input: { backgroundColor: '#222', color: '#fff', padding: 8, borderRadius: 8 },
  statusRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: 8 },
  status: { color: '#fff', fontSize: 16, fontWeight: '600', flexShrink: 1, flexGrow: 1 },
  error: { color: '#ff8080', marginTop: 4 },
  camTools: {
    position: 'absolute', bottom: 8, left: 0, right: 0,
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center',
  },
  pill: {
    backgroundColor: 'rgba(0,0,0,0.55)', paddingVertical: 8, paddingHorizontal: 16, borderRadius: 20,
  },
  zoomLabel: { color: '#fff', marginHorizontal: 10, fontWeight: '600' },
  controls: {
    flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-around',
    paddingHorizontal: 12,
  },
  grid: { width: 100, flexDirection: 'row', flexWrap: 'wrap', gap: 2 },
  cell: { width: 49, height: 49, backgroundColor: '#222' },
  thumb: { width: 49, height: 49 },
  shutter: {
    width: 76, height: 76, borderRadius: 38, backgroundColor: '#fff',
    borderWidth: 6, borderColor: 'rgba(255,255,255,0.5)',
  },
  next: { width: 100, backgroundColor: '#e63946', padding: 12, borderRadius: 24, alignItems: 'center' },
  btn: { backgroundColor: '#e63946', paddingVertical: 12, paddingHorizontal: 20, borderRadius: 24 },
  btnText: { color: '#fff', fontWeight: '700' },
  note: {
    backgroundColor: '#222', color: '#fff', marginHorizontal: 12, marginBottom: 8,
    paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8, maxHeight: 64, minHeight: 40,
  },
  viewer: { flex: 1, backgroundColor: '#000' },
  viewerTop: {
    position: 'absolute', top: 44, left: 16, right: 16,
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center',
  },
  viewerCount: { color: '#fff', fontSize: 16, fontWeight: '700' },
  viewerBottom: { position: 'absolute', bottom: 40, left: 0, right: 0, alignItems: 'center' },
  hint: { color: '#888', fontSize: 12, textAlign: 'center', paddingBottom: 12, paddingHorizontal: 16 },
});
