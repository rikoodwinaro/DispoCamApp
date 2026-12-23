// =====================================================
// KONFIGURASI SUPABASE
// Isi url & anonKey dari Dashboard Supabase > Project Settings > API
// Jika dibiarkan kosong, web otomatis berjalan dalam Mode Lokal (browser saja)
// =====================================================
const SUPABASE_CONFIG = {
  url: 'https://grzyxzjdmndxuuzhxunk.supabase.co',                    // Contoh: 'https://xxxxxxxxxxxx.supabase.co'
  publishableKey: 'sb_publishable_KUa9ULSgTs4RIOU9iYtHAQ_84jTe2hS',         // Gunakan Publishable Key (sb_publishable_...) atau anon key (eyJ...)
  anonKey: '',                // Opsional: alias lama jika masih memakai anon key
  bucket: 'album-photos',     // Nama Storage bucket publik di Supabase
};

function getSupabaseKey() {
  return (SUPABASE_CONFIG.publishableKey || SUPABASE_CONFIG.anonKey || '').trim();
}

const ALBUM_TITLE = 'To You, 2000 Years From Now';
const MAX_PHOTOS = 10;

let supabaseClient = null;
let supabaseRoomChannel = null;
let isCloudMode = false;
let isRealtimeSubscribed = false;
let reconnectTimer = null;

function getSupabaseConfigIssue() {
  const url = (SUPABASE_CONFIG.url || '').trim();
  const key = getSupabaseKey();
  if (!url) return 'url masih kosong';
  if (!/^https:\/\//i.test(url)) return 'url harus diawali https://';
  if (!key) return 'publishableKey / anonKey masih kosong';
  if (key.length < 16) return 'kunci API terlalu pendek / tidak lengkap';
  if (!window.supabase || typeof window.supabase.createClient !== 'function') {
    return 'CDN @supabase/supabase-js belum termuat (periksa koneksi internet / adblocker)';
  }
  return null;
}

function isSupabaseConfigured() {
  return getSupabaseConfigIssue() === null;
}

function initSupabase() {
  const issue = getSupabaseConfigIssue();
  if (issue) {
    console.warn('[Supabase] Berjalan di Mode Lokal karena:', issue);
    isCloudMode = false;
    updateConnectionBadge();
    return false;
  }
  try {
    supabaseClient = window.supabase.createClient(SUPABASE_CONFIG.url.trim(), getSupabaseKey());
    isCloudMode = true;
    updateConnectionBadge();
    return true;
  } catch (err) {
    console.error('Supabase init error:', err);
    isCloudMode = false;
    updateConnectionBadge();
    return false;
  }
}

function updateConnectionBadge() {
  const badge = document.getElementById('conn-mode-badge');
  if (!badge) return;
  if (isCloudMode) {
    badge.textContent = 'Supabase';
    badge.className = 'shrink-0 px-2 py-0.5 rounded-full text-[10px] font-medium bg-emerald-500/15 text-emerald-300 border border-emerald-400/25';
  } else {
    badge.textContent = 'Mode Lokal';
    badge.className = 'shrink-0 px-2 py-0.5 rounded-full text-[10px] font-medium bg-white/10 text-muted border border-white/10';
  }
}

function dataUrlToBlob(dataUrl) {
  const parts = dataUrl.split(',');
  const mime = (parts[0].match(/:(.*?);/) || [])[1] || 'image/jpeg';
  const binary = atob(parts[1]);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

async function fetchPhotoBytes(urlOrDataUrl) {
  if (String(urlOrDataUrl).startsWith('data:')) {
    return dataUrlToUint8Array(urlOrDataUrl);
  }
  const res = await fetch(urlOrDataUrl);
  if (!res.ok) throw new Error('Gagal mengunduh gambar');
  return new Uint8Array(await res.arrayBuffer());
}

async function syncPhotoIdsFromSupabase() {
  if (!isCloudMode || !supabaseClient) return;
  try {
    const { data, error } = await supabaseClient.from('photos').select('id');
    if (error || !Array.isArray(data)) return;
    const remoteIds = new Set(data.map((r) => r.id));
    const localIds = new Set(state.photos.map((p) => p.id));
    let changed = remoteIds.size !== localIds.size;
    if (!changed) {
      for (const id of remoteIds) {
        if (!localIds.has(id)) {
          changed = true;
          break;
        }
      }
    }
    if (changed) {
      await loadPhotosFromSupabase();
    }
  } catch (e) {}
}

async function loadPhotosFromSupabase() {
  if (!isCloudMode || !supabaseClient) return;
  const { data, error } = await supabaseClient
    .from('photos')
    .select('*')
    .order('created_at', { ascending: false });
  if (error) {
    console.error('Gagal memuat foto dari Supabase:', error);
    showToast('Gagal memuat foto dari server Supabase', 'error');
    return;
  }
  state.photos = (data || []).map((row) => ({
    id: row.id,
    userId: row.user_id,
    userName: row.user_name,
    shotNumber: row.shot_number,
    filterLabel: row.filter_label || 'Original',
    storagePath: row.storage_path || null,
    timestamp: new Date(row.created_at).getTime(),
    dataUrl: row.image_url,
  }));
  renderAll();
}

async function registerDeviceUserInSupabase(user) {
  if (!isCloudMode || !supabaseClient) return user;
  const { data: existing } = await supabaseClient
    .from('users')
    .select('*')
    .eq('device_id', user.deviceId)
    .maybeSingle();

  if (existing) {
    return {
      id: existing.id,
      name: existing.name,
      deviceId: existing.device_id,
      registeredAt: new Date(existing.created_at).getTime(),
    };
  }

  const { data: inserted, error } = await supabaseClient
    .from('users')
    .insert({ id: user.id, name: user.name, device_id: user.deviceId })
    .select()
    .single();

  if (error) {
    console.error('Gagal menyimpan pengguna ke Supabase:', error);
    return user;
  }
  return {
    id: inserted.id,
    name: inserted.name,
    deviceId: inserted.device_id,
    registeredAt: new Date(inserted.created_at).getTime(),
  };
}

function subscribeSupabaseRealtime() {
  if (!isCloudMode || !supabaseClient || supabaseRoomChannel) return;

  supabaseRoomChannel = supabaseClient.channel('album-2000-live-room', {
    config: {
      broadcast: { self: false },
      presence: { key: state.currentUser ? state.currentUser.id : getOrCreateDeviceId() },
    },
  });

  // Instant live photo sync via Realtime Broadcast (does not lag on DB replication)
  supabaseRoomChannel.on('broadcast', { event: 'new_photo' }, ({ payload }) => {
    if (!payload || !payload.id) return;
    if (state.photos.some((p) => p.id === payload.id)) return;
    state.photos.unshift(payload);
    renderAll();
    if (state.currentUser && payload.userId !== state.currentUser.id) {
      showToast(`${payload.userName} menambahkan momen baru`, 'info');
    }
  });

  supabaseRoomChannel.on('broadcast', { event: 'delete_photo' }, ({ payload }) => {
    if (!payload || !payload.id) return;
    state.photos = state.photos.filter((p) => p.id !== payload.id);
    renderAll();
  });

  // Sync live online users across all phones
  supabaseRoomChannel.on('presence', { event: 'sync' }, () => {
    const presenceState = supabaseRoomChannel.presenceState();
    const nextPresence = {};
    Object.values(presenceState).forEach((entries) => {
      entries.forEach((p) => {
        if (p && p.id && p.name) {
          nextPresence[p.id] = {
            id: p.id,
            name: p.name,
            activity: p.activity || 'melihat',
            lastSeen: Date.now(),
          };
        }
      });
    });
    state.presence = nextPresence;
    renderPresence();
  });

  // Sync new & deleted photos in real time
  supabaseRoomChannel.on(
    'postgres_changes',
    { event: 'INSERT', schema: 'public', table: 'photos' },
    (payload) => {
      const row = payload.new;
      if (!row || state.photos.some((p) => p.id === row.id)) return;
      const mapped = {
        id: row.id,
        userId: row.user_id,
        userName: row.user_name,
        shotNumber: row.shot_number,
        filterLabel: row.filter_label || 'Original',
        storagePath: row.storage_path || null,
        timestamp: new Date(row.created_at).getTime(),
        dataUrl: row.image_url,
      };
      state.photos.unshift(mapped);
      renderAll();
      if (state.currentUser && mapped.userId !== state.currentUser.id) {
        showToast(`${mapped.userName} menambahkan momen baru`, 'info');
      }
    }
  );

  supabaseRoomChannel.on(
    'postgres_changes',
    { event: 'DELETE', schema: 'public', table: 'photos' },
    (payload) => {
      const oldRow = payload.old;
      if (oldRow && oldRow.id) {
        state.photos = state.photos.filter((p) => p.id !== oldRow.id);
        renderAll();
      } else {
        // Fallback jika payload.old tidak menyertakan id (REPLICA IDENTITY belum FULL)
        loadPhotosFromSupabase();
      }
    }
  );

  supabaseRoomChannel.subscribe(async (status) => {
    console.log('[Supabase Realtime]', status);
    if (status === 'SUBSCRIBED') {
      isRealtimeSubscribed = true;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (state.currentUser) {
        await trackSupabasePresence();
      }
    } else if (status === 'CLOSED' || status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
      isRealtimeSubscribed = false;
      scheduleRealtimeReconnect();
    }
  });
}

function scheduleRealtimeReconnect() {
  if (!isCloudMode || !supabaseClient || reconnectTimer) return;
  reconnectTimer = setTimeout(async () => {
    reconnectTimer = null;
    try {
      if (supabaseRoomChannel) {
        await supabaseClient.removeChannel(supabaseRoomChannel);
      }
    } catch (e) {}
    supabaseRoomChannel = null;
    subscribeSupabaseRealtime();
    loadPhotosFromSupabase();
  }, 2500);
}

async function trackSupabasePresence() {
  if (!isCloudMode || !supabaseRoomChannel || !isRealtimeSubscribed || !state.currentUser) return;
  try {
    await supabaseRoomChannel.track({
      id: state.currentUser.id,
      name: state.currentUser.name,
      activity: state.activity || 'melihat',
      onlineAt: new Date().toISOString(),
    });
  } catch (e) {}
}
const STORAGE_KEY_PHOTOS = 'album_2000_photos_v2';
const STORAGE_KEY_USER = 'album_2000_user_v2';
const STORAGE_KEY_DEVICE_LOCK = 'album_2000_device_lock_v1';
const STORAGE_KEY_DEVICE_ID = 'album_2000_device_id_v1';

function getOrCreateDeviceId() {
  let deviceId = safeStorageGet(STORAGE_KEY_DEVICE_ID, null);
  if (!deviceId) {
    deviceId = `dev-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
    safeStorageSet(STORAGE_KEY_DEVICE_ID, deviceId);
  }
  return deviceId;
}

function getLockedDeviceUser() {
  const locked = safeStorageGet(STORAGE_KEY_DEVICE_LOCK, null);
  if (locked && locked.id && locked.name) return locked;
  const legacy = safeStorageGet(STORAGE_KEY_USER, null);
  if (legacy && legacy.id && legacy.name) {
    const migrated = {
      id: legacy.id,
      name: legacy.name,
      deviceId: getOrCreateDeviceId(),
      registeredAt: Date.now(),
    };
    safeStorageSet(STORAGE_KEY_DEVICE_LOCK, migrated);
    return migrated;
  }
  return null;
}
const STORAGE_KEY_PRESENCE = 'album_2000_presence_v2';
const CHANNEL_NAME = 'album_2000_channel_v2';

const AVATAR_COLORS = [
  '#5C4E45', '#3E5449', '#3D4B5E', '#6B563A', '#56435F', '#385457', '#684343', '#4A523F'
];

// Aesthetic Disposable Camera Filter Presets
const FILM_FILTERS = [
  {
    id: 'kodak',
    label: 'Kodak 400',
    css: 'contrast(1.06) brightness(1.02) saturate(1.18) sepia(0.18) hue-rotate(-6deg)',
    swatch: 'linear-gradient(135deg, #D99B58, #6C472A)',
    tint: 'rgba(255, 196, 120, 0.08)',
    leak: false,
    vignette: 0.48,
    grain: 24,
  },
  {
    id: 'fuji',
    label: 'Fuji Cool',
    css: 'contrast(1.08) brightness(0.99) saturate(1.12) sepia(0.08) hue-rotate(8deg)',
    swatch: 'linear-gradient(135deg, #5BA89B, #254047)',
    tint: 'rgba(80, 175, 165, 0.07)',
    leak: false,
    vignette: 0.46,
    grain: 20,
  },
  {
    id: 'fade90s',
    label: '90s Fade',
    css: 'contrast(0.92) brightness(1.06) saturate(0.88) sepia(0.28) hue-rotate(-10deg)',
    swatch: 'linear-gradient(135deg, #E2A88B, #825D52)',
    tint: 'rgba(255, 145, 90, 0.11)',
    leak: true,
    vignette: 0.56,
    grain: 28,
  },
  {
    id: 'digicam',
    label: "Digicam '05",
    css: 'contrast(1.16) brightness(1.05) saturate(1.22) hue-rotate(4deg)',
    swatch: 'linear-gradient(135deg, #7AB8D9, #2E4257)',
    tint: 'rgba(135, 200, 255, 0.09)',
    leak: false,
    halation: false,
    scanlines: false,
    dreamy: false,
    vignette: 0.34,
    grain: 18,
  },
  {
    id: 'halation',
    label: 'Halation 35',
    css: 'contrast(1.12) brightness(0.97) saturate(1.18) sepia(0.14) hue-rotate(-14deg)',
    swatch: 'linear-gradient(135deg, #FF5A3D, #202838)',
    tint: 'rgba(255, 72, 42, 0.07)',
    leak: false,
    halation: true,
    scanlines: false,
    dreamy: false,
    vignette: 0.56,
    grain: 26,
  },
  {
    id: 'dazz',
    label: 'Dazz Vintage',
    css: 'contrast(0.94) brightness(1.08) saturate(1.06) sepia(0.22) hue-rotate(-8deg)',
    swatch: 'linear-gradient(135deg, #F3C4B8, #9C6F6D)',
    tint: 'rgba(255, 198, 185, 0.12)',
    leak: true,
    halation: false,
    scanlines: false,
    dreamy: true,
    vignette: 0.38,
    grain: 16,
  },
  {
    id: 'vhs',
    label: 'VHS Cam',
    css: 'contrast(1.05) brightness(0.99) saturate(0.86) sepia(0.16) hue-rotate(12deg)',
    swatch: 'linear-gradient(135deg, #8F998E, #2E2B33)',
    tint: 'rgba(110, 140, 125, 0.08)',
    leak: false,
    halation: false,
    scanlines: true,
    dreamy: false,
    vignette: 0.52,
    grain: 34,
  },
  {
    id: 'noir',
    label: 'Mono Noir',
    css: 'grayscale(1) contrast(1.22) brightness(0.98)',
    swatch: 'linear-gradient(135deg, #B9B7B3, #242321)',
    tint: 'rgba(255, 255, 255, 0.0)',
    leak: false,
    halation: false,
    scanlines: false,
    dreamy: false,
    vignette: 0.58,
    grain: 32,
  },
  {
    id: 'original',
    label: 'Original',
    css: 'none',
    swatch: 'linear-gradient(135deg, #4E4C49, #1E1D1B)',
    tint: 'rgba(0, 0, 0, 0)',
    leak: false,
    halation: false,
    scanlines: false,
    dreamy: false,
    vignette: 0,
    grain: 0,
  },
];

const STARTER_PHOTOS = [
  {
    id: 'seed-1',
    userId: 'seed-dina',
    userName: 'Dina',
    shotNumber: 1,
    filterLabel: 'Kodak 400',
    timestamp: Date.now() - 1000 * 60 * 38,
    dataUrl: "assets/watermarked_img_17919068084083215429.jpg",
  },
  {
    id: 'seed-2',
    userId: 'seed-bagas',
    userName: 'Bagas',
    shotNumber: 1,
    filterLabel: '90s Fade',
    timestamp: Date.now() - 1000 * 60 * 21,
    dataUrl: "assets/watermarked_img_11862201218356238421.jpg",
  },
  {
    id: 'seed-3',
    userId: 'seed-sari',
    userName: 'Sari',
    shotNumber: 1,
    filterLabel: 'Kodak 400',
    timestamp: Date.now() - 1000 * 60 * 9,
    dataUrl: "assets/watermarked_img_7285795889903587095.jpg",
  },
];

let state = {
  currentUser: null,
  photos: [],
  presence: {},
  selectedFilter: 'ALL',
  stream: null,
  facingMode: 'environment',
  cameraReady: false,
  activeFilmId: 'kodak',
  dateStampOn: true,
  grainOn: true,
  mirrorFix: true,
  activity: 'melihat',
  lightboxIndex: -1,
  filteredPhotos: [],
};

let channel = null;
try {
  if ('BroadcastChannel' in window) {
    channel = new BroadcastChannel(CHANNEL_NAME);
    channel.onmessage = (event) => handleBroadcastMessage(event.data);
  }
} catch (e) {
  channel = null;
}

function safeStorageGet(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch (e) {
    return fallback;
  }
}

function safeStorageSet(key, val) {
  try {
    localStorage.setItem(key, JSON.stringify(val));
  } catch (e) {}
}

function getAvatarColor(name) {
  let hash = 0;
  for (let i = 0; i < name.length; i++) {
    hash = name.charCodeAt(i) + ((hash << 5) - hash);
  }
  return AVATAR_COLORS[Math.abs(hash) % AVATAR_COLORS.length];
}

function getInitials(name) {
  const parts = (name || '?').trim().split(/\s+/);
  if (parts.length === 1) return parts[0].substring(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

function formatTime(ts) {
  try {
    return new Date(ts).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' });
  } catch (e) {
    return '';
  }
}

function getFilmDateStamp() {
  const d = new Date();
  const yy = String(d.getFullYear()).slice(-2);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `'${yy} ${mm} ${dd}`;
}

function getActiveFilm() {
  return FILM_FILTERS.find((f) => f.id === state.activeFilmId) || FILM_FILTERS[0];
}

function showToast(message, type = 'info') {
  const container = document.getElementById('toast-container');
  const el = document.createElement('div');
  const colors = type === 'success'
    ? 'bg-ivory text-obsidian'
    : type === 'error'
      ? 'bg-red-500 text-white'
      : 'bg-surface2 text-ivory border border-white/15';
  el.className = `${colors} px-4 py-2.5 rounded-full text-xs font-medium shadow-xl text-center pointer-events-auto fade-in`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 0.25s ease';
    setTimeout(() => el.remove(), 260);
  }, 2500);
}

function playShutterSound() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(580, ctx.currentTime);
    osc.frequency.exponentialRampToValueAtTime(120, ctx.currentTime + 0.09);
    gain.gain.setValueAtTime(0.16, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.1);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.1);
  } catch (e) {}
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function loadInitialData() {
  initSupabase();

  if (isCloudMode) {
    await loadPhotosFromSupabase();
  } else {
    const storedPhotos = safeStorageGet(STORAGE_KEY_PHOTOS, null);
    if (Array.isArray(storedPhotos) && storedPhotos.length > 0) {
      state.photos = storedPhotos;
    } else {
      state.photos = [...STARTER_PHOTOS];
      safeStorageSet(STORAGE_KEY_PHOTOS, state.photos);
    }
    const storedPresence = safeStorageGet(STORAGE_KEY_PRESENCE, {});
    state.presence = storedPresence && typeof storedPresence === 'object' ? storedPresence : {};
  }

  const stampEl = document.getElementById('overlay-datestamp');
  if (stampEl) stampEl.textContent = getFilmDateStamp();

  renderFilmPresets();
  applyLiveFilmOverlay();

  const lockedUser = getLockedDeviceUser();
  if (lockedUser) {
    state.currentUser = lockedUser;
    enterMainScreen();
  }
}

function enterMainScreen() {
  document.getElementById('entry-screen').classList.add('hidden');
  document.getElementById('main-screen').classList.remove('hidden');

  const u = state.currentUser;
  document.getElementById('header-user-name').textContent = u.name;
  const av = document.getElementById('header-user-avatar');
  av.textContent = getInitials(u.name);
  av.style.backgroundColor = getAvatarColor(u.name);

  if (isCloudMode) {
    subscribeSupabaseRealtime();
  } else {
    touchPresence();
  }
  renderAll();
  if (window.lucide) lucide.createIcons();
}

function touchPresence() {
  if (!state.currentUser) return;
  if (isCloudMode) {
    trackSupabasePresence();
    return;
  }
  const now = Date.now();
  state.presence[state.currentUser.id] = {
    id: state.currentUser.id,
    name: state.currentUser.name,
    activity: state.activity || 'melihat',
    lastSeen: now,
  };
  ['Dina', 'Bagas', 'Sari'].forEach((name) => {
    const id = 'seed-' + name.toLowerCase();
    if (!state.presence[id]) {
      state.presence[id] = { id, name, activity: 'melihat', lastSeen: now };
    }
  });
  safeStorageSet(STORAGE_KEY_PRESENCE, state.presence);
  if (channel) {
    channel.postMessage({ type: 'PRESENCE', user: state.presence[state.currentUser.id] });
  }
  renderPresence();
}

function handleBroadcastMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'NEW_PHOTO' && msg.photo) {
    if (!state.photos.some((p) => p.id === msg.photo.id)) {
      state.photos.unshift(msg.photo);
      renderAll();
      if (state.currentUser && msg.photo.userId !== state.currentUser.id) {
        showToast(`${msg.photo.userName} menambahkan momen baru`, 'info');
      }
    }
  } else if (msg.type === 'DELETE_PHOTO' && msg.photoId) {
    state.photos = state.photos.filter((p) => p.id !== msg.photoId);
    renderAll();
  } else if (msg.type === 'PRESENCE' && msg.user) {
    state.presence[msg.user.id] = msg.user;
    renderPresence();
  } else if (msg.type === 'USER_LEAVE' && msg.userId) {
    delete state.presence[msg.userId];
    renderPresence();
  }
}

function getMyPhotosCount() {
  if (!state.currentUser) return 0;
  return state.photos.filter((p) => p.userId === state.currentUser.id).length;
}

function getActiveUsers() {
  const now = Date.now();
  const active = Object.values(state.presence).filter((u) => {
    if (u.id && String(u.id).startsWith('seed-')) return true;
    return now - u.lastSeen < 1000 * 15;
  });
  if (state.currentUser && !active.some((u) => u.id === state.currentUser.id)) {
    active.push({ id: state.currentUser.id, name: state.currentUser.name, activity: state.activity || 'melihat', lastSeen: now });
  }
  return active.sort((a, b) => a.name.localeCompare(b.name));
}

function renderQuota() {
  const count = getMyPhotosCount();
  const remaining = Math.max(0, MAX_PHOTOS - count);

  document.getElementById('stat-total-photos').textContent = state.photos.length;
  document.getElementById('stat-remaining').textContent = remaining;
  document.getElementById('modal-quota-pill').textContent = `${count}/${MAX_PHOTOS}`;
  document.getElementById('modal-remaining-label').textContent = `${remaining} foto`;

  const openBtn = document.getElementById('btn-open-camera');
  const openLabel = document.getElementById('btn-open-camera-label');
  const shutter = document.getElementById('btn-shutter');

  if (remaining === 0) {
    openBtn.disabled = true;
    openLabel.textContent = 'Rol Habis (10/10)';
    if (shutter) shutter.disabled = true;
  } else {
    openBtn.disabled = false;
    openLabel.textContent = 'Kamera';
    if (shutter) shutter.disabled = false;
  }

  const frames = document.getElementById('film-frames');
  frames.innerHTML = '';
  for (let i = 0; i < MAX_PHOTOS; i++) {
    const dot = document.createElement('div');
    dot.className = i < count
      ? 'w-2 h-2 rounded-full bg-amberfilm transition-all'
      : 'w-2 h-2 rounded-full bg-white/15 transition-all';
    frames.appendChild(dot);
  }
}

function renderPresence() {
  const active = getActiveUsers();
  document.getElementById('online-count-label').textContent = active.length;
  document.getElementById('stat-online-count').textContent = active.length;

  const strip = document.getElementById('live-online-strip');
  if (strip) {
    strip.innerHTML = '';
    active.forEach((u) => {
      const isMe = state.currentUser && u.id === state.currentUser.id;
      const isShooting = u.activity === 'memotret';
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'shrink-0 inline-flex items-center gap-1.5 pl-1 pr-2.5 py-0.5 rounded-full bg-surface2 border border-white/10 hover:border-white/25 transition cursor-pointer';
      chip.innerHTML = `
        <span class="w-5 h-5 rounded-full text-[9px] font-semibold text-ivory flex items-center justify-center relative" style="background-color:${getAvatarColor(u.name)}">
          ${getInitials(u.name)}
          <span class="absolute -bottom-0.5 -right-0.5 w-2 h-2 rounded-full border border-surface2 ${isShooting ? 'bg-amberfilm animate-pulse' : 'bg-emerald-400'}"></span>
        </span>
        <span class="text-[11px] font-medium text-ivory/90">${escapeHtml(u.name)}${isMe ? ' (Anda)' : ''}</span>
        ${isShooting ? '<span class="text-[10px] text-amberfilm">📷</span>' : ''}
      `;
      chip.addEventListener('click', () => {
        state.selectedFilter = state.selectedFilter === u.id ? 'ALL' : u.id;
        renderFilters();
        renderGallery();
      });
      strip.appendChild(chip);
    });
  }

  const list = document.getElementById('users-list');
  list.innerHTML = '';
  active.forEach((u) => {
    const photoCount = state.photos.filter((p) => p.userId === u.id).length;
    const isMe = state.currentUser && u.id === state.currentUser.id;
    const isShooting = u.activity === 'memotret';
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'w-full text-left flex items-center justify-between gap-3 p-2.5 rounded-2xl bg-obsidian/70 border border-white/10 hover:border-white/25 transition cursor-pointer';
    row.innerHTML = `
      <div class="flex items-center gap-2.5 min-w-0">
        <div class="w-8 h-8 rounded-full text-ivory text-xs font-semibold flex items-center justify-center shrink-0 relative" style="background-color:${getAvatarColor(u.name)}">
          ${getInitials(u.name)}
          <span class="absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full border-2 border-surface ${isShooting ? 'bg-amberfilm animate-pulse' : 'bg-emerald-400'}"></span>
        </div>
        <div class="min-w-0">
          <p class="text-xs font-medium text-ivory truncate">${escapeHtml(u.name)}${isMe ? ' <span class="text-muted">(Anda)</span>' : ''}</p>
          <p class="text-[11px] ${isShooting ? 'text-amberfilm' : 'text-emerald-400'} flex items-center gap-1">
            ${isShooting ? 'Sedang memotret...' : 'Online sekarang'}
          </p>
        </div>
      </div>
      <span class="px-2.5 py-0.5 rounded-full text-[11px] font-mono bg-white/10 text-ivory/90 shrink-0">${photoCount}/${MAX_PHOTOS}</span>
    `;
    row.addEventListener('click', () => {
      state.selectedFilter = u.id;
      renderFilters();
      renderGallery();
      document.getElementById('users-modal').classList.add('hidden');
    closeDownloadAllModal();
    });
    list.appendChild(row);
  });
}

function renderFilters() {
  const container = document.getElementById('filter-pills');
  const userMap = new Map();
  state.photos.forEach((p) => {
    userMap.set(p.userId, {
      id: p.userId,
      name: p.userName,
      count: (userMap.get(p.userId)?.count || 0) + 1,
    });
  });

  const pills = [
    { id: 'ALL', label: `Semua (${state.photos.length})` },
    ...Array.from(userMap.values()).map((u) => ({
      id: u.id,
      label: `${u.name} (${u.count})`,
    })),
  ];

  if (state.selectedFilter !== 'ALL' && !userMap.has(state.selectedFilter)) {
    state.selectedFilter = 'ALL';
  }

  container.innerHTML = '';
  pills.forEach((pill) => {
    const active = state.selectedFilter === pill.id;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = active
      ? 'shrink-0 px-3.5 py-1.5 rounded-full text-xs font-medium bg-ivory text-obsidian transition cursor-pointer'
      : 'shrink-0 px-3.5 py-1.5 rounded-full text-xs font-medium bg-surface2 border border-white/10 text-muted hover:text-ivory hover:bg-white/10 transition cursor-pointer';
    btn.textContent = pill.label;
    btn.addEventListener('click', () => {
      state.selectedFilter = pill.id;
      renderFilters();
      renderGallery();
    });
    container.appendChild(btn);
  });
}

function renderGallery() {
  const grid = document.getElementById('photo-grid');
  const empty = document.getElementById('gallery-empty');

  const sorted = [...state.photos].sort((a, b) => b.timestamp - a.timestamp);
  state.filteredPhotos = state.selectedFilter === 'ALL'
    ? sorted
    : sorted.filter((p) => p.userId === state.selectedFilter);

  if (state.filteredPhotos.length === 0) {
    grid.innerHTML = '';
    empty.classList.remove('hidden');
    return;
  }

  empty.classList.add('hidden');
  grid.innerHTML = '';
  state.filteredPhotos.forEach((photo, idx) => {
    const card = document.createElement('article');
    card.className = 'group relative aspect-square sm:aspect-[4/3] rounded-2xl overflow-hidden bg-surface2 border border-white/5 cursor-pointer fade-in';
    card.innerHTML = `
      <img src="${photo.dataUrl}" alt="Foto oleh ${escapeHtml(photo.userName)}" class="w-full h-full object-cover group-hover:scale-[1.04] transition duration-500" loading="lazy" />
      <div class="pointer-events-none absolute inset-x-0 bottom-0 h-20 bg-gradient-to-t from-black/80 via-black/30 to-transparent"></div>
      <div class="absolute inset-x-2.5 bottom-2 flex items-center justify-between gap-2">
        <span class="text-xs sm:text-[13px] italic font-medium text-ivory/95 drop-shadow-sm truncate">${escapeHtml(photo.userName)}</span>
        <button type="button" data-download-id="${escapeHtml(photo.id)}" class="shrink-0 w-7 h-7 rounded-full bg-black/50 hover:bg-ivory text-ivory hover:text-obsidian backdrop-blur-sm border border-white/20 flex items-center justify-center transition cursor-pointer" title="Unduh foto ini" aria-label="Unduh foto oleh ${escapeHtml(photo.userName)}">
          <i data-lucide="download" class="w-3.5 h-3.5"></i>
        </button>
      </div>
      <span class="absolute top-2.5 right-2.5 px-2 py-0.5 rounded-full text-[10px] font-mono bg-black/45 backdrop-blur-sm text-ivory/85 border border-white/10 opacity-90 sm:opacity-0 sm:group-hover:opacity-100 transition">#${photo.shotNumber}/${MAX_PHOTOS}</span>
    `;
    const imgEl = card.querySelector('img');
    const skelEl = card.querySelector('[data-skeleton]');
    const revealImg = () => {
      if (imgEl) imgEl.classList.add('is-loaded');
      if (skelEl) {
        skelEl.style.opacity = '0';
        setTimeout(() => skelEl.remove(), 320);
      }
    };
    if (imgEl) {
      if (imgEl.complete && imgEl.naturalWidth > 0) {
        requestAnimationFrame(revealImg);
      } else {
        imgEl.addEventListener('load', revealImg, { once: true });
        imgEl.addEventListener('error', revealImg, { once: true });
      }
    }
    const dlBtn = card.querySelector('[data-download-id]');
    if (dlBtn) {
      dlBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        downloadSinglePhoto(photo);
      });
    }
    card.addEventListener('click', () => openLightbox(idx));
    grid.appendChild(card);
  });
  if (window.lucide) lucide.createIcons();
}

function renderAll() {
  renderQuota();
  renderPresence();
  renderFilters();
  renderGallery();
}

// Disposable Camera Filter UI
function renderFilmPresets() {
  const container = document.getElementById('filter-presets');
  container.innerHTML = '';
  FILM_FILTERS.forEach((f) => {
    const active = state.activeFilmId === f.id;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = active
      ? 'shrink-0 flex items-center gap-2 pl-1.5 pr-3 py-1 rounded-full bg-ivory text-obsidian text-[11px] font-semibold transition cursor-pointer'
      : 'shrink-0 flex items-center gap-2 pl-1.5 pr-3 py-1 rounded-full bg-surface2 border border-white/10 text-muted hover:text-ivory text-[11px] font-medium transition cursor-pointer';
    btn.innerHTML = `<span class="w-4 h-4 rounded-full border border-white/20 shrink-0" style="background:${f.swatch}"></span><span>${f.label}</span>`;
    btn.addEventListener('click', () => {
      state.activeFilmId = f.id;
      renderFilmPresets();
      applyLiveFilmOverlay();
    });
    container.appendChild(btn);
  });
  updateToggleButtons();
}

function updateToggleButtons() {
  const dsBtn = document.getElementById('toggle-datestamp');
  const grBtn = document.getElementById('toggle-grain');
  dsBtn.className = state.dateStampOn
    ? 'inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-medium bg-amberfilm/20 text-amberfilm border border-amberfilm/40 transition cursor-pointer'
    : 'inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-medium bg-surface2 text-muted border border-white/10 transition cursor-pointer';
  grBtn.className = state.grainOn
    ? 'inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-medium bg-ivory/15 text-ivory border border-white/30 transition cursor-pointer'
    : 'inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-medium bg-surface2 text-muted border border-white/10 transition cursor-pointer';
  const mrBtn = document.getElementById('toggle-mirror');
  if (mrBtn) {
    mrBtn.className = state.mirrorFix
      ? 'inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-medium bg-emerald-500/20 text-emerald-300 border border-emerald-400/35 transition cursor-pointer'
      : 'inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-medium bg-surface2 text-muted border border-white/10 transition cursor-pointer';
  }
}

function applyLiveFilmOverlay() {
  const film = getActiveFilm();
  const video = document.getElementById('camera-video');
  video.style.filter = film.css;
  video.style.transform = state.mirrorFix ? 'scaleX(-1)' : 'scaleX(1)';

  document.getElementById('active-filter-badge').textContent = film.label;

  const grain = document.getElementById('overlay-grain');
  const vig = document.getElementById('overlay-vignette');
  const leak = document.getElementById('overlay-lightleak');
  const halation = document.getElementById('overlay-halation');
  const scanlines = document.getElementById('overlay-scanlines');
  const dreamy = document.getElementById('overlay-dreamy');
  const stamp = document.getElementById('overlay-datestamp');

  grain.classList.toggle('hidden', !(state.grainOn && film.grain > 0));
  vig.classList.toggle('hidden', !(film.vignette > 0));
  leak.classList.toggle('hidden', !(state.grainOn && film.leak));
  halation.classList.toggle('hidden', !film.halation);
  scanlines.classList.toggle('hidden', !film.scanlines);
  dreamy.classList.toggle('hidden', !film.dreamy);
  stamp.classList.toggle('hidden', !state.dateStampOn);
}

// Apply authentic disposable film effects directly onto a canvas
function applyDisposableEffectsToCanvas(ctx, w, h, film) {
  // Soft film tint
  if (film.tint && film.tint !== 'rgba(0, 0, 0, 0)') {
    ctx.save();
    ctx.globalCompositeOperation = 'screen';
    ctx.fillStyle = film.tint;
    ctx.fillRect(0, 0, w, h);
    ctx.restore();
  }

  // Warm light leak on edge (90s Fade / Dazz Vintage)
  if (state.grainOn && film.leak) {
    ctx.save();
    ctx.globalCompositeOperation = 'screen';
    const g1 = ctx.createRadialGradient(w * 0.08, h * 0.18, 0, w * 0.08, h * 0.18, w * 0.55);
    g1.addColorStop(0, 'rgba(255, 110, 42, 0.34)');
    g1.addColorStop(0.5, 'rgba(255, 185, 100, 0.12)');
    g1.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = g1;
    ctx.fillRect(0, 0, w, h);
    ctx.restore();
  }

  // Reddish-orange halation glow (Halation 35)
  if (film.halation) {
    ctx.save();
    ctx.globalCompositeOperation = 'screen';
    const h1 = ctx.createRadialGradient(w * 0.22, h * 0.24, 0, w * 0.22, h * 0.24, w * 0.42);
    h1.addColorStop(0, 'rgba(255, 58, 38, 0.28)');
    h1.addColorStop(0.55, 'rgba(255, 96, 52, 0.09)');
    h1.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = h1;
    ctx.fillRect(0, 0, w, h);
    const h2 = ctx.createRadialGradient(w * 0.8, h * 0.72, 0, w * 0.8, h * 0.72, w * 0.36);
    h2.addColorStop(0, 'rgba(255, 76, 36, 0.22)');
    h2.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = h2;
    ctx.fillRect(0, 0, w, h);
    ctx.restore();
  }

  // Dreamy soft peach bloom (Dazz Vintage)
  if (film.dreamy) {
    ctx.save();
    ctx.globalCompositeOperation = 'screen';
    const d1 = ctx.createRadialGradient(w / 2, h / 2, Math.min(w, h) * 0.1, w / 2, h / 2, Math.max(w, h) * 0.65);
    d1.addColorStop(0, 'rgba(255, 224, 212, 0.16)');
    d1.addColorStop(1, 'rgba(255, 175, 165, 0.03)');
    ctx.fillStyle = d1;
    ctx.fillRect(0, 0, w, h);
    ctx.restore();
  }

  // Subtle horizontal scanlines (VHS Cam)
  if (film.scanlines) {
    ctx.save();
    ctx.fillStyle = 'rgba(0, 0, 0, 0.16)';
    for (let y = 0; y < h; y += 4) {
      ctx.fillRect(0, y, w, 1.2);
    }
    ctx.restore();
  }

  // Subtle vignette
  if (film.vignette > 0) {
    ctx.save();
    const vg = ctx.createRadialGradient(w / 2, h / 2, Math.min(w, h) * 0.28, w / 2, h / 2, Math.max(w, h) * 0.72);
    vg.addColorStop(0, 'rgba(0,0,0,0)');
    vg.addColorStop(1, `rgba(0,0,0,${film.vignette})`);
    ctx.fillStyle = vg;
    ctx.fillRect(0, 0, w, h);
    ctx.restore();
  }

  // Subtle analog film grain noise
  if (state.grainOn && film.grain > 0) {
    try {
      const imgData = ctx.getImageData(0, 0, w, h);
      const d = imgData.data;
      const amount = film.grain;
      for (let i = 0; i < d.length; i += 4) {
        const n = (Math.random() - 0.5) * amount;
        d[i] = Math.min(255, Math.max(0, d[i] + n));
        d[i + 1] = Math.min(255, Math.max(0, d[i + 1] + n));
        d[i + 2] = Math.min(255, Math.max(0, d[i + 2] + n));
      }
      ctx.putImageData(imgData, 0, 0);
    } catch (e) {}
  }

  // Glowing amber disposable camera date stamp
  if (state.dateStampOn) {
    ctx.save();
    const fontSize = Math.max(18, Math.round(h * 0.042));
    ctx.font = `700 ${fontSize}px "Courier Prime", monospace`;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'bottom';
    ctx.shadowColor = 'rgba(255, 95, 25, 0.9)';
    ctx.shadowBlur = 10;
    ctx.fillStyle = '#FF7E36';
    ctx.fillText(getFilmDateStamp(), w - fontSize * 1.1, h - fontSize * 0.85);
    ctx.restore();
  }
}

// Camera handling
async function startCamera() {
  stopCamera();
  const video = document.getElementById('camera-video');
  const fallback = document.getElementById('camera-fallback');
  const guides = document.getElementById('viewfinder-guides');
  const errorTitle = document.getElementById('camera-error-title');
  const errorDesc = document.getElementById('camera-error-desc');

  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    state.cameraReady = false;
    video.classList.add('hidden');
    guides.classList.add('hidden');
    fallback.classList.remove('hidden');
    errorTitle.textContent = 'Kamera tidak didukung di pratinjau ini';
    errorDesc.textContent = 'Gunakan Pilih Foto atau Jepret Demo untuk menguji filter disposable camera ke galeri bersama.';
    return;
  }

  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: state.facingMode, width: { ideal: 1280 }, height: { ideal: 960 } },
      audio: false,
    });
    state.stream = stream;
    state.cameraReady = true;
    video.srcObject = stream;
    video.classList.remove('hidden');
    guides.classList.remove('hidden');
    fallback.classList.add('hidden');
    applyLiveFilmOverlay();
  } catch (err) {
    state.cameraReady = false;
    video.classList.add('hidden');
    guides.classList.add('hidden');
    fallback.classList.remove('hidden');
    errorTitle.textContent = 'Izin kamera belum diberikan';
    errorDesc.textContent = 'Browser memblokir atau tidak menemukan kamera. Izinkan akses lalu coba lagi, atau pilih foto / jepret demo.';
  }
}

function stopCamera() {
  if (state.stream) {
    state.stream.getTracks().forEach((t) => t.stop());
    state.stream = null;
  }
}

function triggerFlash() {
  const flash = document.getElementById('flash-el');
  flash.classList.remove('hidden', 'flash-overlay');
  void flash.offsetWidth;
  flash.classList.add('flash-overlay');
  playShutterSound();
}

async function saveNewPhoto(dataUrl, filterLabel) {
  const count = getMyPhotosCount();
  if (count >= MAX_PHOTOS) {
    showToast('Batas 10/10 foto sudah terpenuhi', 'error');
    return false;
  }
  const nextShot = count + 1;
  const activeLabel = filterLabel || getActiveFilm().label;
  triggerFlash();

  if (isCloudMode && supabaseClient) {
    try {
      showToast('Mengunggah foto ke album...', 'info');
      const blob = dataUrlToBlob(dataUrl);
      const safeName = state.currentUser.name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
      const storagePath = `${state.currentUser.id}/${Date.now()}-${safeName}-${nextShot}.jpg`;

      const { error: uploadErr } = await supabaseClient
        .storage
        .from(SUPABASE_CONFIG.bucket)
        .upload(storagePath, blob, { contentType: 'image/jpeg', upsert: false });
      if (uploadErr) throw uploadErr;

      const { data: pubData } = supabaseClient
        .storage
        .from(SUPABASE_CONFIG.bucket)
        .getPublicUrl(storagePath);

      const { data: inserted, error: dbErr } = await supabaseClient
        .from('photos')
        .insert({
          user_id: state.currentUser.id,
          user_name: state.currentUser.name,
          shot_number: nextShot,
          filter_label: activeLabel,
          image_url: pubData.publicUrl,
          storage_path: storagePath,
        })
        .select()
        .single();
      if (dbErr) throw dbErr;

      const photo = {
        id: inserted.id,
        userId: inserted.user_id,
        userName: inserted.user_name,
        shotNumber: inserted.shot_number,
        filterLabel: inserted.filter_label,
        storagePath: inserted.storage_path,
        timestamp: new Date(inserted.created_at).getTime(),
        dataUrl: inserted.image_url,
      };
      if (!state.photos.some((p) => p.id === photo.id)) {
        state.photos.unshift(photo);
      }
      if (supabaseRoomChannel && isRealtimeSubscribed) {
        supabaseRoomChannel.send({
          type: 'broadcast',
          event: 'new_photo',
          payload: photo,
        }).catch(() => {});
      }
      renderAll();
      showToast(`Momen #${photo.shotNumber}/10 tersimpan ke cloud`, 'success');
      if (photo.shotNumber >= MAX_PHOTOS) {
        setTimeout(() => {
          closeCameraModal();
          showToast('Rol film Anda selesai (10/10)!', 'success');
        }, 450);
      }
      return true;
    } catch (err) {
      console.error('Upload Supabase gagal:', err);
      showToast('Gagal mengunggah ke Supabase', 'error');
      return false;
    }
  }

  // Mode Lokal (fallback saat Supabase belum dikonfigurasi)
  const photo = {
    id: `photo-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    userId: state.currentUser.id,
    userName: state.currentUser.name,
    shotNumber: nextShot,
    filterLabel: activeLabel,
    timestamp: Date.now(),
    dataUrl,
  };
  state.photos.unshift(photo);
  safeStorageSet(STORAGE_KEY_PHOTOS, state.photos);
  if (channel) {
    channel.postMessage({ type: 'NEW_PHOTO', photo });
  }
  renderAll();
  showToast(`Momen #${photo.shotNumber}/10 tersimpan (${photo.filterLabel})`, 'success');

  if (photo.shotNumber >= MAX_PHOTOS) {
    setTimeout(() => {
      closeCameraModal();
      showToast('Rol film Anda selesai (10/10)!', 'success');
    }, 450);
  }
  return true;
}

function captureFromVideo() {
  if (!state.cameraReady) {
    captureDemoShot();
    return;
  }
  const video = document.getElementById('camera-video');
  const canvas = document.getElementById('capture-canvas');
  const film = getActiveFilm();
  const vw = video.videoWidth || 1024;
  const vh = video.videoHeight || 768;
  canvas.width = vw;
  canvas.height = vh;
  const ctx = canvas.getContext('2d');
  ctx.save();
  ctx.filter = film.css || 'none';
  if (state.mirrorFix) {
    ctx.translate(vw, 0);
    ctx.scale(-1, 1);
  }
  ctx.drawImage(video, 0, 0, vw, vh);
  ctx.restore();
  ctx.filter = 'none';
  applyDisposableEffectsToCanvas(ctx, vw, vh, film);
  saveNewPhoto(canvas.toDataURL('image/jpeg', 0.85), film.label);
}

function processImageFileWithFilter(file) {
  const reader = new FileReader();
  reader.onload = () => {
    if (typeof reader.result !== 'string') return;
    const img = new Image();
    img.onload = () => {
      const canvas = document.getElementById('capture-canvas');
      const film = getActiveFilm();
      const maxDim = 1200;
      let w = img.width;
      let h = img.height;
      if (w > maxDim || h > maxDim) {
        const ratio = Math.min(maxDim / w, maxDim / h);
        w = Math.round(w * ratio);
        h = Math.round(h * ratio);
      }
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.filter = film.css || 'none';
      ctx.drawImage(img, 0, 0, w, h);
      ctx.filter = 'none';
      applyDisposableEffectsToCanvas(ctx, w, h, film);
      saveNewPhoto(canvas.toDataURL('image/jpeg', 0.85), film.label);
    };
    img.src = reader.result;
  };
  reader.readAsDataURL(file);
}

function captureDemoShot() {
  const canvas = document.getElementById('capture-canvas');
  const film = getActiveFilm();
  const w = 960;
  const h = 720;
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  const shotNum = getMyPhotosCount() + 1;

  const palettes = [
    ['#3D2B22', '#A86443', '#F5E7D6'],
    ['#1E312E', '#4F7A70', '#E5F2EE'],
    ['#2B2335', '#76586C', '#F2E7EF'],
    ['#2C261F', '#8F7349', '#F5EFE3'],
  ];
  const pal = palettes[(shotNum - 1) % palettes.length];
  ctx.filter = film.css || 'none';
  const grad = ctx.createLinearGradient(0, 0, w, h);
  grad.addColorStop(0, pal[0]);
  grad.addColorStop(1, pal[1]);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, w, h);

  ctx.fillStyle = 'rgba(255,255,255,0.12)';
  ctx.beginPath();
  ctx.arc(w * 0.22, h * 0.3, 140, 0, Math.PI * 2);
  ctx.fill();
  ctx.beginPath();
  ctx.arc(w * 0.8, h * 0.72, 180, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = pal[2];
  ctx.textAlign = 'center';
  ctx.font = 'italic 500 54px "Cormorant Garamond", Georgia, serif';
  ctx.fillText(`Momen #${shotNum}`, w / 2, h / 2 - 8);
  ctx.font = '400 22px Inter, sans-serif';
  ctx.fillText(`${state.currentUser.name} • ${film.label}`, w / 2, h / 2 + 34);
  ctx.filter = 'none';

  applyDisposableEffectsToCanvas(ctx, w, h, film);
  saveNewPhoto(canvas.toDataURL('image/jpeg', 0.88), film.label);
}

function openCameraModal() {
  if (getMyPhotosCount() >= MAX_PHOTOS) {
    showToast('Rol film Anda sudah penuh (10/10)', 'error');
    return;
  }
  state.activity = 'memotret';
  touchPresence();
  document.getElementById('camera-modal').classList.remove('hidden');
  renderFilmPresets();
  applyLiveFilmOverlay();
  startCamera();
}

function closeCameraModal() {
  state.activity = 'melihat';
  touchPresence();
  stopCamera();
  document.getElementById('camera-modal').classList.add('hidden');
}

// Lightbox
function openLightbox(index) {
  state.lightboxIndex = index;
  updateLightbox();
  document.getElementById('lightbox-modal').classList.remove('hidden');
}

function updateLightbox() {
  const photo = state.filteredPhotos[state.lightboxIndex];
  if (!photo) return;
  document.getElementById('lightbox-img').src = photo.dataUrl;
  document.getElementById('lightbox-author').textContent = photo.userName;
  const filterText = photo.filterLabel ? ` • ${photo.filterLabel}` : '';
  document.getElementById('lightbox-meta').textContent = `Foto #${photo.shotNumber}/${MAX_PHOTOS} • ${formatTime(photo.timestamp)}${filterText}`;
  const av = document.getElementById('lightbox-avatar');
  av.textContent = getInitials(photo.userName);
  av.style.backgroundColor = getAvatarColor(photo.userName);

  const dl = document.getElementById('btn-download-photo');
  dl.href = photo.dataUrl;
  dl.download = `to-you-2000-years-${photo.userName.toLowerCase().replace(/\s+/g, '-')}-${photo.shotNumber}.jpg`;

  const delBtn = document.getElementById('btn-delete-photo');
  if (state.currentUser && photo.userId === state.currentUser.id) {
    delBtn.classList.remove('hidden');
  } else {
    delBtn.classList.add('hidden');
  }
}

function closeLightbox() {
  document.getElementById('lightbox-modal').classList.add('hidden');
}

// Pure JS ZIP builder (STORE method + CRC32, zero external dependency)
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

function dataUrlToUint8Array(dataUrl) {
  const base64 = dataUrl.split(',')[1];
  const binary = atob(base64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function buildZipBlob(entries) {
  const encoder = new TextEncoder();
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  entries.forEach(({ name, data }) => {
    const nameBytes = encoder.encode(name);
    const crc = crc32(data);
    const size = data.length;

    const lh = new ArrayBuffer(30);
    const lv = new DataView(lh);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0, true);
    lv.setUint16(8, 0, true);
    lv.setUint16(10, 0, true);
    lv.setUint16(12, 0, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    localParts.push(new Uint8Array(lh), nameBytes, data);

    const ch = new ArrayBuffer(46);
    const cv = new DataView(ch);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    centralParts.push(new Uint8Array(ch), nameBytes);
    offset += 30 + nameBytes.length + size;
  });

  const centralSize = centralParts.reduce((s, p) => s + p.length, 0);
  const eocd = new ArrayBuffer(22);
  const ev = new DataView(eocd);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  return new Blob([...localParts, ...centralParts, new Uint8Array(eocd)], { type: 'application/zip' });
}

async function downloadSinglePhoto(photo) {
  if (!photo || !photo.dataUrl) return;
  const safeName = String(photo.userName || 'user').toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const num = String(photo.shotNumber || 1).padStart(2, '0');
  const filename = `to-you-2000-years-${safeName}-${num}.jpg`;
  try {
    const bytes = await fetchPhotoBytes(photo.dataUrl);
    const blobUrl = URL.createObjectURL(new Blob([bytes], { type: 'image/jpeg' }));
    const a = document.createElement('a');
    a.href = blobUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(blobUrl), 3000);
    showToast(`Mengunduh foto ${photo.userName} (#${photo.shotNumber})`, 'success');
  } catch (e) {
    const a = document.createElement('a');
    a.href = photo.dataUrl;
    a.download = filename;
    a.target = '_blank';
    a.click();
  }
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function openDownloadAllModal() {
  if (state.photos.length === 0) {
    showToast('Belum ada foto untuk diunduh', 'error');
    return;
  }
  document.getElementById('dl-total-photos-label').textContent = state.photos.length;
  const totalOriginalBytes = state.photos.reduce((sum, p) => {
    try {
      const b64 = (p.dataUrl || '').split(',')[1] || '';
      return sum + Math.floor(b64.length * 0.75);
    } catch (e) {
      return sum;
    }
  }, 0);
  document.getElementById('dl-original-size-badge').textContent = `~${formatBytes(totalOriginalBytes)}`;
  document.getElementById('dl-progress-text').classList.add('hidden');
  document.getElementById('download-all-modal').classList.remove('hidden');
  if (window.lucide) lucide.createIcons();
}

function closeDownloadAllModal() {
  document.getElementById('download-all-modal').classList.add('hidden');
}

function compressDataUrl(dataUrl, maxDim = 1200, quality = 0.62) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      let w = img.naturalWidth || img.width;
      let h = img.naturalHeight || img.height;
      if (w > maxDim || h > maxDim) {
        const ratio = Math.min(maxDim / w, maxDim / h);
        w = Math.max(1, Math.round(w * ratio));
        h = Math.max(1, Math.round(h * ratio));
      }
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      const ctx = c.getContext('2d');
      ctx.drawImage(img, 0, 0, w, h);
      try {
        resolve(c.toDataURL('image/jpeg', quality));
      } catch (e) {
        resolve(dataUrl);
      }
    };
    img.onerror = () => resolve(dataUrl);
    img.crossOrigin = 'anonymous';
    img.src = dataUrl;
  });
}

async function downloadAllPhotosAsZip(mode = 'original') {
  if (state.photos.length === 0) {
    showToast('Belum ada foto untuk diunduh', 'error');
    return;
  }
  const btnComp = document.getElementById('btn-dl-zip-compressed');
  const btnOrig = document.getElementById('btn-dl-zip-original');
  const prog = document.getElementById('dl-progress-text');
  btnComp.disabled = true;
  btnOrig.disabled = true;
  prog.classList.remove('hidden');
  prog.textContent = mode === 'compressed'
    ? 'Mengompres & menyiapkan ZIP...'
    : 'Mengemas foto ukuran asli...';

  try {
    const entries = [];
    for (let idx = 0; idx < state.photos.length; idx++) {
      const p = state.photos[idx];
      const safeName = String(p.userName || 'user').toLowerCase().replace(/[^a-z0-9]+/g, '-');
      const num = String(p.shotNumber || idx + 1).padStart(2, '0');
      const fileName = `${String(idx + 1).padStart(2, '0')}-${safeName}-foto-${num}.jpg`;
      const finalUrl = mode === 'compressed'
        ? await compressDataUrl(p.dataUrl, 1200, 0.62)
        : p.dataUrl;
      const bytes = await fetchPhotoBytes(finalUrl);
      entries.push({ name: fileName, data: bytes });
    }

    const zipBlob = buildZipBlob(entries);
    const url = URL.createObjectURL(zipBlob);
    const a = document.createElement('a');
    a.href = url;
    a.download = mode === 'compressed'
      ? 'To-You-2000-Years-From-Now-Terkompres.zip'
      : 'To-You-2000-Years-From-Now-Asli.zip';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    const modeLabel = mode === 'compressed' ? 'terkompres' : 'ukuran asli';
    showToast(`${entries.length} foto (${modeLabel}, ${formatBytes(zipBlob.size)}) diunduh`, 'success');
    closeDownloadAllModal();
  } catch (err) {
    showToast('Gagal membuat file ZIP', 'error');
  } finally {
    btnComp.disabled = false;
    btnOrig.disabled = false;
    prog.classList.add('hidden');
  }
}

// Event bindings
document.getElementById('entry-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const existing = getLockedDeviceUser();
  if (existing) {
    state.currentUser = existing;
    enterMainScreen();
    showToast(`Perangkat ini sudah terdaftar atas nama ${existing.name}`, 'info');
    return;
  }
  const name = document.getElementById('user-name-input').value.trim();
  if (!name) {
    showToast('Masukkan nama Anda terlebih dahulu', 'error');
    return;
  }
  const deviceId = getOrCreateDeviceId();
  let user = {
    id: `user-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${deviceId.slice(-5)}`,
    name,
    deviceId,
    registeredAt: Date.now(),
  };
  if (isCloudMode) {
    user = await registerDeviceUserInSupabase(user);
  }
  state.currentUser = user;
  safeStorageSet(STORAGE_KEY_USER, user);
  safeStorageSet(STORAGE_KEY_DEVICE_LOCK, user);
  enterMainScreen();
});

document.getElementById('btn-device-identity').addEventListener('click', () => {
  if (!state.currentUser) return;
  showToast(`Perangkat ini terkunci untuk "${state.currentUser.name}" (1 perangkat = 1 pengguna)`, 'info');
});

document.getElementById('btn-open-camera').addEventListener('click', openCameraModal);
document.getElementById('btn-close-camera').addEventListener('click', closeCameraModal);
document.getElementById('btn-retry-camera').addEventListener('click', startCamera);
document.getElementById('btn-demo-shot').addEventListener('click', captureDemoShot);
document.getElementById('btn-shutter').addEventListener('click', captureFromVideo);

document.getElementById('toggle-datestamp').addEventListener('click', () => {
  state.dateStampOn = !state.dateStampOn;
  updateToggleButtons();
  applyLiveFilmOverlay();
});

document.getElementById('toggle-grain').addEventListener('click', () => {
  state.grainOn = !state.grainOn;
  updateToggleButtons();
  applyLiveFilmOverlay();
});

document.getElementById('toggle-mirror').addEventListener('click', () => {
  state.mirrorFix = !state.mirrorFix;
  updateToggleButtons();
  applyLiveFilmOverlay();
});

document.getElementById('btn-flip-camera').addEventListener('click', () => {
  state.facingMode = state.facingMode === 'environment' ? 'user' : 'environment';
  state.mirrorFix = state.facingMode === 'user';
  updateToggleButtons();
  startCamera();
});

document.getElementById('file-fallback-input').addEventListener('change', (e) => {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  processImageFileWithFilter(file);
  e.target.value = '';
});

document.getElementById('quick-upload-input').addEventListener('change', (e) => {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  processImageFileWithFilter(file);
  e.target.value = '';
});

document.getElementById('btn-show-users').addEventListener('click', () => {
  renderPresence();
  document.getElementById('users-modal').classList.remove('hidden');
});
document.getElementById('btn-stat-users').addEventListener('click', () => {
  renderPresence();
  document.getElementById('users-modal').classList.remove('hidden');
});
document.getElementById('btn-view-live-modal').addEventListener('click', () => {
  renderPresence();
  document.getElementById('users-modal').classList.remove('hidden');
});
document.getElementById('btn-download-all').addEventListener('click', openDownloadAllModal);
document.getElementById('btn-close-download-modal').addEventListener('click', closeDownloadAllModal);
document.getElementById('btn-dl-zip-compressed').addEventListener('click', () => downloadAllPhotosAsZip('compressed'));
document.getElementById('btn-dl-zip-original').addEventListener('click', () => downloadAllPhotosAsZip('original'));
document.getElementById('btn-close-users').addEventListener('click', () => {
  document.getElementById('users-modal').classList.add('hidden');
});

document.getElementById('btn-close-lightbox').addEventListener('click', closeLightbox);
document.getElementById('btn-prev-photo').addEventListener('click', () => {
  if (state.filteredPhotos.length === 0) return;
  state.lightboxIndex = (state.lightboxIndex - 1 + state.filteredPhotos.length) % state.filteredPhotos.length;
  updateLightbox();
});
document.getElementById('btn-next-photo').addEventListener('click', () => {
  if (state.filteredPhotos.length === 0) return;
  state.lightboxIndex = (state.lightboxIndex + 1) % state.filteredPhotos.length;
  updateLightbox();
});
document.getElementById('btn-delete-photo').addEventListener('click', async () => {
  const photo = state.filteredPhotos[state.lightboxIndex];
  if (!photo || !state.currentUser || photo.userId !== state.currentUser.id) return;
  if (isCloudMode && supabaseClient) {
    try {
      if (photo.storagePath) {
        await supabaseClient.storage.from(SUPABASE_CONFIG.bucket).remove([photo.storagePath]);
      }
      const { error } = await supabaseClient.from('photos').delete().eq('id', photo.id);
      if (error) throw error;
      if (supabaseRoomChannel && isRealtimeSubscribed) {
        supabaseRoomChannel.send({
          type: 'broadcast',
          event: 'delete_photo',
          payload: { id: photo.id },
        }).catch(() => {});
      }
    } catch (err) {
      console.error('Gagal hapus di Supabase:', err);
      showToast('Gagal menghapus foto dari Supabase', 'error');
      return;
    }
  }
  state.photos = state.photos.filter((p) => p.id !== photo.id);
  safeStorageSet(STORAGE_KEY_PHOTOS, state.photos);
  if (channel) channel.postMessage({ type: 'DELETE_PHOTO', photoId: photo.id });
  closeLightbox();
  renderAll();
  showToast('Momen dihapus', 'info');
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    closeCameraModal();
    closeLightbox();
    document.getElementById('users-modal').classList.add('hidden');
  }
});

setInterval(() => {
  if (!state.currentUser) return;
  if (isCloudMode) {
    // Jangan spam track() ke Supabase (bisa memicu CLOSED / rate limit).
    // Cek daftar ID ringan agar penghapusan langsung dari Dashboard Supabase juga tersinkronisasi live.
    if (!isRealtimeSubscribed) {
      loadPhotosFromSupabase();
    } else {
      syncPhotoIdsFromSupabase();
    }
  } else {
    touchPresence();
  }
}, 4000);

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && isCloudMode && state.currentUser) {
    loadPhotosFromSupabase();
    trackSupabasePresence();
  }
});

window.addEventListener('beforeunload', () => {
  if (state.currentUser && channel) {
    channel.postMessage({ type: 'USER_LEAVE', userId: state.currentUser.id });
  }
});

window.addEventListener('storage', (e) => {
  if (e.key === STORAGE_KEY_PHOTOS && e.newValue) {
    try {
      state.photos = JSON.parse(e.newValue);
      renderAll();
    } catch (err) {}
  } else if (e.key === STORAGE_KEY_PRESENCE && e.newValue) {
    try {
      state.presence = JSON.parse(e.newValue);
      renderPresence();
    } catch (err) {}
  }
});

loadInitialData();
if (window.lucide) lucide.createIcons();
