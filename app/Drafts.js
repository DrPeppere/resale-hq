import { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator, Alert, FlatList, Image, ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View,
} from 'react-native';
import * as store from './store';

const FIELDS = [
  ['title', 'Title'],
  ['price', 'Price'],
  ['condition', 'Condition'],
  ['brand', 'Brand'],
  ['size', 'Size'],
  ['category', 'Category'],
  ['hashtags', 'Hashtags (5)'],
  ['keywords', 'Keywords (10)'],
  ['description', 'Description'],
];

// Read-only notes from Claude, shown under the photos.
const NOTES = [
  ['priceCheck', 'Price check vs your own sales'],
  ['beforePosting', 'Before posting'],
  ['pricing', 'Pricing'],
  ['sources', 'Sources'],
];

const STATUS_LABEL = {
  flyp_listed: 'Listed (Flyp)',
  flyp_sold: 'Sold (Flyp)',
  flyp_draft: 'Draft in Flyp',
  waiting: 'Waiting for Claude',
  failed: 'Draft failed, see PC',
  pending_review: 'Needs your review',
  approved: 'Approved',
  changes_requested: 'Changes requested',
  filling: 'Adding to Depop…',
  RESALE_failed: 'Depop step failed, see PC',
  in_depop: 'In Depop drafts, ready to post',
};

const STAGE_LABEL = {
  1: 'Sent',
  2: 'Turning photos upright…',
  3: 'Writing the draft…',
  4: 'Ready for you',
  5: 'Approved, queued for Depop',
  6: 'Adding to Depop…',
  7: 'Done',
};

const EDITABLE = ['title', 'description', 'price', 'condition', 'brand', 'size', 'category', 'hashtags', 'keywords', 'feedback'];

// Same steps as the computer's progress bar: 1 sent, 2 turning upright, 3 writing, 4 your review, 5 approved,
// 6 adding to Depop, 7 done.
const stageOf = (it) => {
  const st = it.draft ? it.draft.status : null;
  let stage = it.oriented ? 3 : it.draft ? 1 : 2;
  if (st === 'pending_review') stage = 4;
  else if (st === 'changes_requested') stage = 3;
  else if (st === 'approved') stage = 5;
  else if (st === 'filling') stage = 6;
  else if (st === 'in_depop') stage = 7;
  return stage;
};

// Everything here reads and writes the phone's own copy (store.js); sync.js passes changes on to the computers.
export default function Drafts({ syncStatus, onClose }) {
  const [items, setItems] = useState([]);
  const [error, setError] = useState('');
  const [open, setOpen] = useState(null); // item number being reviewed
  const [form, setForm] = useState(null);
  const [feedback, setFeedback] = useState('');
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState('all'); // all | drafts | listed | sold
  const [query, setQuery] = useState('');
  const [flypItem, setFlypItem] = useState(null); // a Flyp-only item being viewed (read-only)

  const loadItems = useCallback(async () => {
    try {
      await store.init();
      const pv = (await store.readJson('_phone-view.json')) || { items: {}, flyp: [] };
      const phone = [];
      for (const n of store.itemNumbers().reverse()) {
        const it = await store.readItem(n);
        if (!it) continue;
        const v = pv.items[n] || {};
        const flyp = it.meta.flyp || {};
        // Not yet copied to the computer doing its work: show that, so a change made away from Wi-Fi isn't a mystery.
        const owner = it.owner && it.owner.pc;
        const base = owner ? (store.index.base[owner] || {}) : {};
        const waiting = !owner || Object.keys(store.index.local).some((p) => p.startsWith(`${store.itemDir(n)}/`)
          && !store.index.pruned[p] && base[p] !== store.index.local[p].md5);
        phone.push({
          item: n, source: 'phone', title: it.draft ? it.draft.title : null, thumb: it.photos[0] ? it.photos[0].uri : null,
          thumbDeg: it.photos[0] ? it.photos[0].degrees : 0, photos: it.photoCount, hasNote: it.hasNote,
          status: it.draft ? it.draft.status : 'waiting', stage: stageOf(it), stages: 7, crosslist: flyp.crosslist || '', batch: !!flyp.batch,
          sold: !!it.meta.soldDate || !!v.sold, listed: !!it.meta.listedAt || !!v.listed, price: it.draft ? it.draft.price : '',
          owner: it.owner ? it.owner.name : null, waiting,
        });
      }
      const flypRows = (pv.flyp || []).slice().sort((a, b) => String(b.added || '').localeCompare(String(a.added || '')));
      setItems([...phone, ...flypRows]);
      setError('');
    } catch (e) {
      setError(`Could not read items: ${e.message}`);
    }
  }, []);

  useEffect(() => {
    if (open !== null) return undefined;
    loadItems();
    return store.subscribe(loadItems);
  }, [open, loadItems]);

  const groupOf = (it) => {
    if (it.source === 'flyp') return it.status === 'flyp_sold' ? 'sold' : it.status === 'flyp_draft' ? 'drafts' : 'listed';
    if (it.sold) return 'sold';
    // A batch mark alone doesn't mean posted: the computer checks Flyp first (not posted -> back to Drafts).
    if (it.listed || (it.crosslist && !it.batch)) return 'listed';
    return 'drafts';
  };

  // "Crosslist everything I posted": marks every item in Depop drafts. The computer that owns each one syncs Flyp,
  // keeps the ones really posted, Bulk Crosslists them to eBay + Poshmark, then lists each on Vinted, and marks them
  // Listed. Same marks as the computer's dashboard button (server drafter.requestPostedBatch).
  const postedCandidates = items.filter((it) => it.source === 'phone' && it.status === 'in_depop' && !it.sold
    && !['requested', 'running', 'done'].includes(it.crosslist));
  const postedRunning = items.filter((it) => it.batch && ['requested', 'running'].includes(it.crosslist)).length;
  const crosslistPosted = () => {
    Alert.alert(
      'Crosslist everything you posted?',
      `${postedCandidates.length} item(s) are in your Depop drafts. Claude syncs Flyp, finds the ones you have published (drafts are left alone), Bulk Crosslists them to eBay + Poshmark, then lists each on Vinted. Posted items move to Listed.`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Crosslist',
          onPress: async () => {
            setBusy(true);
            try {
              const at = new Date().toISOString();
              for (const it of postedCandidates) {
                const p = `${store.itemDir(it.item)}/inventory.json`;
                const meta = (await store.readJson(p)) || {};
                await store.writeJson(p, {
                  ...meta, flyp: { ...(meta.flyp || {}), crosslist: 'requested', batch: true, markets: ['ebay', 'poshmark', 'vinted'], requestedAt: at, note: '' },
                });
              }
              setError('');
              await loadItems();
            } catch (e) {
              setError(`Crosslist failed: ${e.message}`);
            } finally {
              setBusy(false);
            }
          },
        },
      ],
    );
  };
  const imageUri = (u) => u || null;

  const formFor = async (n) => {
    const it = await store.readItem(n);
    if (!it || !it.draft) return null;
    const pv = (await store.readJson('_phone-view.json')) || { items: {} };
    const v = pv.items[n] || {};
    const flyp = it.meta.flyp || {};
    return {
      ...it.draft, photos: it.photos, crosslist: flyp.crosslist || '', crosslistNote: flyp.note || '',
      listedOn: flyp.listedOn || v.listedOn || [], priceCheck: v.priceCheck, priceVerdict: v.priceVerdict,
      recommendedMarkets: v.recommendedMarkets,
    };
  };

  const openItem = async (n) => {
    const it = items.find((x) => x.item === n);
    if (it && it.source === 'flyp') { setFlypItem(it); return; }
    const f = await formFor(n);
    if (!f) { setError(it && it.waiting && !it.owner ? 'Not on a computer yet. It will be drafted once the phone reaches one.' : 'No draft yet. Claude is still working on it.'); return; }
    setForm(f);
    setFeedback('');
    setOpen(n);
    setError('');
  };

  // Turn one photo 90 degrees clockwise (saved in the listing; the computer re-makes its copy when it syncs).
  const rotatePhoto = async (index) => {
    setBusy(true);
    try {
      const p = `${store.itemDir(open)}/draft.json`;
      const draft = await store.readJson(p);
      const src = form.photos[index - 1] && form.photos[index - 1].name;
      if (!draft || !src) throw new Error('photo not found');
      const rot = { ...(draft.photoRotations || {}) };
      const next = ((Number(rot[src]) || 0) + 90) % 360;
      if (next) rot[src] = next; else delete rot[src];
      await store.writeJson(p, { ...draft, photoRotations: rot, updatedAt: new Date().toISOString() });
      setForm(await formFor(open));
      setError('');
    } catch (e) {
      setError(`Rotate failed: ${e.message}`);
    } finally {
      setBusy(false);
    }
  };

  const confirmDelete = () => {
    Alert.alert(
      `Delete item ${open}?`,
      'It disappears from this list. This does not touch anything already in Depop.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete',
          style: 'destructive',
          onPress: async () => {
            setBusy(true);
            try {
              const d = await store.readJson(`${store.itemDir(open)}/draft.json`);
              if (d && d.status === 'filling') throw new Error('it is being added to Depop right now');
              await store.removeItem(open);
              setOpen(null);
              setForm(null);
              setError('');
            } catch (e) {
              setError(`Delete failed: ${e.message}`);
            } finally {
              setBusy(false);
            }
          },
        },
      ]
    );
  };

  // After the seller publishes the Depop draft: have Claude crosslist it through Flyp (default marketplaces are set
  // on the computer).
  const crosslist = () => {
    Alert.alert(
      'Crosslist with Flyp?',
      'Only do this after you have published the draft in Depop. Claude will import it into Flyp and crosslist it to your chosen marketplaces.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'I published it',
          onPress: async () => {
            setBusy(true);
            try {
              const d = store.itemDir(open);
              const draft = await store.readJson(`${d}/draft.json`);
              if (!draft || draft.status !== 'in_depop') throw new Error('only items already in Depop can be crosslisted');
              const meta = (await store.readJson(`${d}/inventory.json`)) || {};
              const markets = form.recommendedMarkets && form.recommendedMarkets.length ? { markets: form.recommendedMarkets } : {};
              await store.writeJson(`${d}/inventory.json`, {
                ...meta, flyp: { ...(meta.flyp || {}), crosslist: 'requested', ...markets, requestedAt: new Date().toISOString(), note: '' },
              });
              setForm((f) => ({ ...f, crosslist: 'requested' }));
              setError('');
            } catch (e) {
              setError(`Crosslist failed: ${e.message}`);
            } finally {
              setBusy(false);
            }
          },
        },
      ]
    );
  };

  const send = async (status) => {
    setBusy(true);
    try {
      const p = `${store.itemDir(open)}/draft.json`;
      const draft = await store.readJson(p);
      if (!draft) throw new Error('no draft yet');
      if (draft.status === 'filling' || draft.status === 'in_depop') throw new Error('already being added to Depop');
      const edits = { ...form, feedback: status === 'changes_requested' ? feedback : '' };
      const next = { ...draft };
      for (const k of EDITABLE) if (typeof edits[k] === 'string') next[k] = edits[k];
      next.status = status;
      next.updatedAt = new Date().toISOString();
      await store.writeJson(p, next);
      setOpen(null);
      setForm(null);
    } catch (e) {
      setError(`Save failed: ${e.message}`);
    } finally {
      setBusy(false);
    }
  };

  if (flypItem) {
    const f = flypItem;
    return (
      <View style={styles.screen}>
        <View style={styles.bar}>
          <TouchableOpacity onPress={() => setFlypItem(null)}><Text style={styles.link}>‹ Back</Text></TouchableOpacity>
          <Text style={styles.barTitle}>From Flyp</Text>
          <View style={{ width: 50 }} />
        </View>
        <ScrollView contentContainerStyle={styles.body}>
          {imageUri(f.thumb) ? <Image source={{ uri: imageUri(f.thumb) }} style={styles.bigPhoto} /> : null}
          <Text style={[styles.cardTitle, { marginBottom: 8 }]} selectable>{f.title}</Text>
          <Text style={styles.badge}>{STATUS_LABEL[f.status]}</Text>
          {f.price !== '' ? <Text style={styles.calloutText}>Price: ${f.price}</Text> : null}
          {(f.listedOn || []).length ? <Text style={styles.calloutText}>Listed on: {f.listedOn.join(', ')}</Text> : null}
          {f.added ? <Text style={styles.calloutText}>Created: {f.added}</Text> : null}
          {f.soldDate ? <Text style={styles.calloutText}>Sold {f.soldDate}{f.soldOn ? ` on ${f.soldOn}` : ''}{f.soldPrice !== '' ? ` for $${f.soldPrice}` : ''}</Text> : null}
          <Text style={[styles.hint, { marginTop: 14 }]}>Listed outside this app, so it's read-only here. Edit it in Flyp.</Text>
        </ScrollView>
      </View>
    );
  }

  if (open !== null && form) {
    const locked = form.status === 'in_depop' || form.status === 'filling';
    return (
      <View style={styles.screen}>
        <View style={styles.bar}>
          <TouchableOpacity onPress={() => { setOpen(null); setForm(null); }}>
            <Text style={styles.link}>‹ Back</Text>
          </TouchableOpacity>
          <Text style={styles.barTitle}>Item {open}</Text>
          <TouchableOpacity disabled={busy || form.status === 'filling'} onPress={confirmDelete}>
            <Text style={[styles.link, { color: '#ff8080' }]}>Delete</Text>
          </TouchableOpacity>
        </View>
        {form.status === 'in_depop' ? (
          <View style={styles.top}>
            {form.crosslist === 'requested' || form.crosslist === 'running' ? (
              <Text style={styles.calloutText}>Crosslisting in Flyp… you can close this.</Text>
            ) : (
              <>
                {form.crosslist === 'done' ? (
                  <Text style={styles.hint}>Crosslisted to {(form.listedOn || []).join(', ') || 'Flyp'}</Text>
                ) : null}
                {form.crosslist === 'failed' ? <Text style={styles.error}>Last crosslist failed: {form.crosslistNote}</Text> : null}
                <TouchableOpacity style={[styles.btn, { flex: 0, marginTop: 6 }]} disabled={busy} onPress={crosslist}>
                  <Text style={styles.btnText}>
                    {form.crosslist === 'done' ? 'Crosslist again' : 'I published it on Depop → Crosslist'}
                  </Text>
                </TouchableOpacity>
              </>
            )}
            {error ? <Text style={styles.error}>{error}</Text> : null}
          </View>
        ) : null}
        <View style={[styles.top, locked && { display: 'none' }]}>
          <TextInput
            style={[styles.input, { minHeight: 44, maxHeight: 90, textAlignVertical: 'top' }]}
            value={feedback}
            onChangeText={setFeedback}
            placeholder="Want changes? e.g. mention the stain, lower the price"
            placeholderTextColor="#777"
            multiline
          />
          {error ? <Text style={styles.error}>{error}</Text> : null}
          <View style={[styles.row, { marginTop: 8 }]}>
            <TouchableOpacity
              style={[styles.btn, styles.ghost, !feedback.trim() && { opacity: 0.4 }]}
              disabled={busy || locked || !feedback.trim()}
              onPress={() => send('changes_requested')}
            >
              <Text style={styles.btnText}>Ask for changes</Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.btn} disabled={busy || locked} onPress={() => send('approved')}>
              <Text style={styles.btnText}>Approve</Text>
            </TouchableOpacity>
          </View>
        </View>
        <ScrollView contentContainerStyle={styles.body} keyboardShouldPersistTaps="handled">
          <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginBottom: 12 }}>
            {(form.photos || []).map((ph, i) => (
              <View key={`${ph.name}-${ph.degrees}`} style={styles.photoWrap}>
                <Image resizeMethod="resize" source={{ uri: ph.uri }} style={[styles.photo, ph.degrees ? { transform: [{ rotate: `${ph.degrees}deg` }] } : null]} />
                {!locked ? (
                  <TouchableOpacity style={styles.rotate} disabled={busy} onPress={() => rotatePhoto(i + 1)}>
                    <Text style={styles.btnText}>↻</Text>
                  </TouchableOpacity>
                ) : null}
              </View>
            ))}
          </ScrollView>
          {NOTES.map(([key, label]) =>
            (form[key] || (key === 'beforePosting' && form.notesToUser)) ? (
              <View key={key} style={styles.callout}>
                <Text style={styles.calloutHead}>{label}</Text>
                <Text style={styles.calloutText} selectable>
                  {form[key] || form.notesToUser}
                </Text>
              </View>
            ) : null
          )}
          {form.feedback && form.status === 'changes_requested' ? (
            <Text style={styles.callout}>You asked: {form.feedback}</Text>
          ) : null}
          {FIELDS.map(([key, label]) => (
            <View key={key} style={{ marginBottom: 10 }}>
              <Text style={styles.label}>{label}</Text>
              <TextInput
                style={[styles.input, key === 'description' && { minHeight: 140 }, { textAlignVertical: 'top' }]}
                value={String(form[key] ?? '')}
                onChangeText={(v) => setForm((f) => ({ ...f, [key]: v }))}
                multiline={key !== 'price' && key !== 'size'}
                editable={!locked}
                autoCapitalize={key === 'hashtags' ? 'none' : 'sentences'}
              />
            </View>
          ))}
        </ScrollView>
      </View>
    );
  }

  return (
    <View style={styles.screen}>
      <View style={styles.bar}>
        <TouchableOpacity onPress={onClose}><Text style={styles.link}>‹ Camera</Text></TouchableOpacity>
        <Text style={styles.barTitle}>Drafts</Text>
        <View style={{ width: 60 }} />
      </View>
      <Text style={[styles.hint, { marginHorizontal: 16, marginTop: 0, marginBottom: 6 }]}>
        {(syncStatus && syncStatus.computers.some((c) => c.online))
          ? `In sync with ${syncStatus.computers.filter((c) => c.online).map((c) => c.name).join(', ')}${syncStatus.moving ? ` · copying ${syncStatus.moving}…` : ''}`
          : 'No computer on this Wi-Fi. Changes are saved here and sync when you are back.'}
      </Text>
      {postedRunning ? (
        <Text style={[styles.hint, { marginHorizontal: 16, marginTop: 0, marginBottom: 8, color: '#ffd166' }]}>
          Crosslisting {postedRunning} posted item{postedRunning === 1 ? '' : 's'} (eBay + Poshmark, then Vinted)…
        </Text>
      ) : postedCandidates.length ? (
        <TouchableOpacity style={[styles.btn, { flex: 0, marginHorizontal: 16, marginBottom: 8, padding: 10 }]} onPress={crosslistPosted} disabled={busy}>
          <Text style={styles.btnText}>Crosslist everything I posted ({postedCandidates.length})</Text>
        </TouchableOpacity>
      ) : null}
      <View style={styles.tabs}>
        {[['all', 'All'], ['drafts', 'Drafts'], ['listed', 'Listed'], ['sold', 'Sold']].map(([k, label]) => (
          <TouchableOpacity key={k} style={[styles.tab, tab === k && styles.tabOn]} onPress={() => setTab(k)}>
            <Text style={[styles.tabText, tab === k && { color: '#111' }]}>
              {label} {k === 'all' ? items.length : items.filter((it) => groupOf(it) === k).length}
            </Text>
          </TouchableOpacity>
        ))}
      </View>
      <TextInput
        style={[styles.input, { marginHorizontal: 16, marginBottom: 6 }]}
        value={query}
        onChangeText={setQuery}
        placeholder="Search"
        placeholderTextColor="#777"
      />
      {error ? <Text style={[styles.error, { marginHorizontal: 16 }]}>{error}</Text> : null}
      {busy ? <ActivityIndicator color="#fff" /> : null}
      <FlatList
        contentContainerStyle={styles.body}
        data={items.filter((it) => (tab === 'all' || groupOf(it) === tab)
          && (!query.trim() || (it.title || `Item ${it.item}`).toLowerCase().includes(query.trim().toLowerCase())))}
        keyExtractor={(it) => String(it.item)}
        initialNumToRender={15}
        ListEmptyComponent={!error ? <Text style={styles.hint}>Nothing here yet.</Text> : null}
        renderItem={({ item: it }) => (
          <TouchableOpacity style={styles.card} onPress={() => openItem(it.item)}>
            {imageUri(it.thumb) ? (
              <Image resizeMethod="resize" source={{ uri: imageUri(it.thumb) }} style={[styles.cardImg, it.thumbDeg ? { transform: [{ rotate: `${it.thumbDeg}deg` }] } : null]} />
            ) : (
              <View style={[styles.cardImg, styles.noImg]}><Text style={styles.hint}>Flyp</Text></View>
            )}
            <View style={{ flex: 1 }}>
              <Text style={styles.cardTitle} numberOfLines={1}>{it.title || `Item ${it.item}`}</Text>
              <Text style={[styles.badge, it.status === 'pending_review' && styles.badgeHot]}>
                {it.crosslist === 'done' ? 'Posted · crosslisted with Flyp'
                  : it.batch && (it.crosslist === 'requested' || it.crosslist === 'running') ? 'Checking if posted, then crosslisting…'
                    : it.crosslist === 'requested' || it.crosslist === 'running' ? (it.listed ? 'Posted · crosslisting in Flyp…' : 'Crosslisting in Flyp…')
                      : it.listed && it.status === 'in_depop' ? 'Posted on Depop'
                        : STATUS_LABEL[it.status] || it.status}
              </Text>
              {it.source === 'flyp' ? (
                <Text style={styles.hint}>
                  {it.status === 'flyp_sold' && it.soldPrice !== '' ? `Sold $${it.soldPrice}${it.soldOn ? ` on ${it.soldOn}` : ''}` : it.price !== '' ? `$${it.price}` : ''}
                  {(it.listedOn || []).length ? ` · ${it.listedOn.join(', ')}` : ''}
                </Text>
              ) : (
                <>
                  <View style={styles.track}>
                    <View style={[styles.fill, { width: `${Math.round(((it.stage || 1) / (it.stages || 7)) * 100)}%` },
                      it.stage === 7 && { backgroundColor: '#4caf50' }]} />
                  </View>
                  <Text style={styles.hint}>
                    {it.waiting ? (it.owner ? `Waiting to sync with ${it.owner}` : 'On the phone, waiting for a computer') : STAGE_LABEL[it.stage] || ''}
                    {' · '}{it.photos} photo{it.photos === 1 ? '' : 's'}{it.hasNote ? ' · note' : ''}
                  </Text>
                </>
              )}
            </View>
          </TouchableOpacity>
        )}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#111' },
  bar: {
    paddingTop: 44, paddingHorizontal: 16, paddingBottom: 12,
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
  },
  barTitle: { color: '#fff', fontSize: 18, fontWeight: '700' },
  link: { color: '#ff6b78', fontSize: 16, fontWeight: '600' },
  body: { padding: 16, paddingBottom: 120 },
  card: { flexDirection: 'row', backgroundColor: '#1c1c1c', borderRadius: 12, padding: 10, marginBottom: 10, gap: 12 },
  cardImg: { width: 64, height: 64, borderRadius: 8, backgroundColor: '#333' },
  cardTitle: { color: '#fff', fontSize: 16, fontWeight: '600' },
  badge: { color: '#aaa', marginTop: 2 },
  badgeHot: { color: '#ffd166', fontWeight: '700' },
  label: { color: '#aaa', marginBottom: 4, fontSize: 13 },
  input: { backgroundColor: '#222', color: '#fff', padding: 10, borderRadius: 8 },
  photoWrap: { marginRight: 8 },
  photo: { width: 110, height: 110, borderRadius: 8, backgroundColor: '#333' },
  rotate: {
    position: 'absolute', right: 6, bottom: 6, width: 34, height: 34, borderRadius: 17,
    backgroundColor: 'rgba(0,0,0,0.65)', alignItems: 'center', justifyContent: 'center',
  },
  callout: { backgroundColor: '#2a2410', padding: 10, borderRadius: 8, marginBottom: 12 },
  calloutHead: { color: '#ffd166', fontWeight: '700', marginBottom: 4 },
  calloutText: { color: '#f3e3b0' },
  row: { flexDirection: 'row', gap: 10, marginTop: 14 },
  btn: { flex: 1, backgroundColor: '#e63946', padding: 14, borderRadius: 24, alignItems: 'center' },
  ghost: { backgroundColor: '#333' },
  btnText: { color: '#fff', fontWeight: '700' },
  hint: { color: '#888', fontSize: 12, marginTop: 6 },
  tabs: { flexDirection: 'row', gap: 6, paddingHorizontal: 16, marginBottom: 8 },
  tab: { paddingVertical: 6, paddingHorizontal: 12, borderRadius: 16, backgroundColor: '#222' },
  tabOn: { backgroundColor: '#fff' },
  tabText: { color: '#ddd', fontWeight: '600', fontSize: 13 },
  noImg: { alignItems: 'center', justifyContent: 'center' },
  bigPhoto: { width: '100%', aspectRatio: 1, borderRadius: 10, backgroundColor: '#333', marginBottom: 12 },
  track: { height: 6, borderRadius: 3, backgroundColor: '#333', marginTop: 6, overflow: 'hidden' },
  fill: { height: 6, borderRadius: 3, backgroundColor: '#e63946' },
  top: { paddingHorizontal: 16, paddingBottom: 8 },
  error: { color: '#ff8080', marginVertical: 8 },
});
