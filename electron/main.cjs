const { app, BrowserWindow, Tray, Menu, dialog, ipcMain, nativeImage, Notification, clipboard, screen } = require('electron');
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const store = require('./store.cjs');
const { fetchUsage, KEY_PROVIDERS } = require('../lib/fetch.cjs');
const { createGuard, isBackoffStatus } = require('../lib/usage-guard.cjs');
const { loadReadings, withReading } = require('../lib/readings.cjs');
const { cleanSecret, extractCodexAuth, extractGrokAuth, extractOpenCodeKey } = require('../lib/parse.cjs');
const { previewState, previewComputers, previewComputerReading } = require('../lib/preview.cjs');
const { addComputer, updateComputer, removeComputer, moveComputer } = require('../lib/computer-list.cjs');
const { createWatch, checkComputer, sshHosts, closeConnections } = require('./computers.cjs');
const { collectResets, describeResets, resetChimeWav } = require('../lib/reset-alarm.cjs');
const { trayPng } = require('../lib/tray-icon.cjs');
const { remainingLeft, trayDisplay, providerName } = require('../lib/tray.cjs');
const { BOX_KEYS, normalizeLayout, normalizeView, boxKey, finiteBox, openingSize, placeLayout, fitInside } = require('../lib/layout.cjs');
const { signIn, cancelSignIn } = require('./browser-login.cjs');
const { localLoginSources, runImport, currentLogin, sameAccount } = require('../lib/local-logins.cjs');
const localLogins = require('./local-logins.cjs');

const darwin = process.platform === 'darwin';
const windows = process.platform === 'win32';

const preview = process.argv.includes('--preview') || process.argv.includes('--shot');
const emptyPreview = process.argv.includes('--empty');
const formPreview = process.argv.includes('--form');
const PROVIDERS = new Set([
  'grok', 'minimax', 'codex', 'claude', 'cursor', 'copilot', 'gemini', 'muse',
  'opencode', 'deepseek', 'openrouter', 'kimi', 'moonshot', 'zai', 'commandcode', 'vercel', 'poe', 'siliconflow',
]);
// Where OpenCode saves each service's key in its auth file, best name first.
// OpenCode names providers after their models.dev ids.
const OPENCODE_KEY_NAMES = {
  opencode: ['opencode-go', 'opencode'],
  deepseek: ['deepseek'],
  openrouter: ['openrouter'],
  kimi: ['kimi-for-coding', 'kimi-code-plan-global', 'kimi-code-plan-cn'],
  moonshot: ['moonshotai', 'moonshotai-cn'],
  zai: ['zai-coding-plan', 'zhipuai-coding-plan', 'zai', 'zhipuai'],
  vercel: ['vercel'],
  poe: ['poe'],
  siliconflow: ['siliconflow', 'siliconflow-cn'],
};
// MiniMax signs in with a browser, but a Token Plan key reads the same meter.
const MINIMAX_KEY_NAMES = {
  global: ['minimax-coding-plan', 'minimax'],
  cn: ['minimax-cn-coding-plan', 'minimax-cn'],
};

function opencodeKeyNames(provider, region) {
  if (provider === 'minimax') return MINIMAX_KEY_NAMES[region === 'cn' ? 'cn' : 'global'];
  return OPENCODE_KEY_NAMES[provider] || [];
}

function minimaxMeta(region, extra = {}) {
  return { region: region === 'cn' ? 'cn' : 'global', countsAre: 'remaining', ...extra };
}

// The OpenCode keys "Add logins from this computer" tries. An OpenRouter key
// in OpenCode is an inference key, not the management key the credits need.
function opencodeImportKeys() {
  const keys = Object.entries(OPENCODE_KEY_NAMES)
    .filter(([provider]) => provider !== 'openrouter')
    .map(([provider, names]) => ({ provider, names, meta: {} }));
  keys.push({ provider: 'minimax', names: MINIMAX_KEY_NAMES.global, meta: minimaxMeta('global', { keyAuth: true }) });
  keys.push({ provider: 'minimax', names: MINIMAX_KEY_NAMES.cn, meta: minimaxMeta('cn', { keyAuth: true }) });
  return keys;
}

app.setName('Usage Monitor');
if (windows) app.setAppUserModelId('app.usage.monitor');
if (preview) app.setPath('userData', path.join(os.tmpdir(), 'usage-monitor-preview'));

let win = null;
let tray = null;
let normalBounds = null;
let compact = false;
let layout = 'stacked';
let view = 'tabs';
// The last size and corner of each window shape, keyed like the settings.
const savedBoxes = {};
let refreshing = null;
let lastResult = null;
let signInAttempt = 0;
let alarmSound = true;
let pinned = true;
let tab = 'ai';
let computersLive = false;
let watch = null;
const limitState = new Map();
// A rotated login that could not be saved is still the one to use next time:
// the old one stops working once the service hands out the new one.
const unsavedSecrets = new Map();

function normalizeTab(value) {
  return value === 'computers' ? 'computers' : 'ai';
}

function computersShown() {
  return view === 'split' || tab === 'computers';
}

// Live means someone is looking at the computers, on their tab or side by
// side: read every 5 seconds. Otherwise the readings only tick over once a minute.
function syncComputersActive() {
  if (!watch) return;
  watch.setActive(computersLive && computersShown() && Boolean(win) && !win.isDestroyed() && win.isVisible());
}

// Settings are saved on a best-effort basis: the change still applies for
// this run if the account file could not be read.
function saveSettings(patch) {
  if (preview) return;
  try {
    store.updateSettings(patch);
  } catch {
    // Not remembered, but not lost for this run either.
  }
}

// --live-computers=mini,me@box reads real computers in preview mode, so a
// screenshot can show them without touching the saved list.
function liveComputerTargets() {
  const flag = process.argv.find((arg) => arg.startsWith('--live-computers='));
  if (!flag) return null;
  return flag.slice('--live-computers='.length).split(',').map((target) => target.trim()).filter(Boolean)
    .map((target, index) => ({ id: `live-${index}`, name: target.replace(/^.*@/, '').replace(/\.local$/, ''), target, port: null }));
}

function savedComputers() {
  if (!preview) return store.listComputers();
  return liveComputerTargets() || previewComputers();
}

function createComputerWatch() {
  const canned = preview && !liveComputerTargets();
  watch = createWatch({
    list: () => {
      try {
        return savedComputers();
      } catch {
        return [];
      }
    },
    send: (payload) => {
      if (win && !win.isDestroyed()) win.webContents.send('computers:update', payload);
    },
    // Screenshots go into a public README, so preview never shows the real host name.
    localName: preview ? 'MacBook Pro' : '',
    ...(canned ? {
      readLocalFn: async () => previewComputerReading({ local: true }),
      readRemoteFn: async (computer) => previewComputerReading(computer),
    } : {}),
  });
  watch.start();
}

function pruneLimitState(accountId) {
  for (const key of [...limitState.keys()]) {
    if (key.startsWith(`${accountId}:`)) limitState.delete(key);
  }
}

function trayNativeImage(left) {
  const icon = nativeImage.createEmpty();
  const base = darwin ? 22 : 16;
  for (const scaleFactor of [1, 2]) {
    const size = base * scaleFactor;
    icon.addRepresentation({
      scaleFactor,
      width: size,
      height: size,
      buffer: trayPng(size, { left }),
    });
  }
  icon.setTemplateImage(false);
  return icon;
}

function hideDock() {
  if (!darwin) return;
  if (typeof app.setActivationPolicy === 'function') app.setActivationPolicy('accessory');
  else if (app.dock) app.dock.hide();
}

function updateTray(result) {
  if (result) lastResult = result;
  if (!tray || !lastResult) return;
  const display = trayDisplay(lastResult);
  tray.setImage(trayNativeImage(display.left));
  tray.setToolTip(display.tooltip);
  if (darwin) tray.setTitle(display.percentText);
  if (!Notification.isSupported()) return;
  for (const account of lastResult.accounts || []) {
    const snapshot = lastResult.snapshots?.[account.id];
    if (!snapshot?.ok) continue;
    for (const window of snapshot.windows || []) {
      const left = remainingLeft(window);
      if (left == null) continue;
      const key = `${account.id}:${window.key}`;
      const low = left < 15;
      const previous = limitState.get(key);
      limitState.set(key, low ? 'low' : 'ok');
      if (previous === 'ok' && low) {
        new Notification({
          title: 'Usage Monitor is running low',
          body: `${providerName(account.provider)} ${window.label} has ${Math.round(left)}% left.`,
        }).show();
      }
    }
  }
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => showWindow());
}

function rememberLiveBounds(bounds) {
  const live = finiteBox(bounds);
  if (!live) return;
  savedBoxes[boxKey(layout, view)] = live;
}

// A saved corner can belong to a display that is gone, and a wider shape can
// hang off the edge. Keep the window on the nearest screen.
function fitOnScreen(box) {
  if (!Number.isFinite(box.x) || !Number.isFinite(box.y)) return box;
  try {
    const display = screen.getDisplayMatching({ x: box.x, y: box.y, width: box.width, height: box.height });
    return fitInside(box, display.workArea);
  } catch {
    return box;
  }
}

function persistBounds() {
  if (!win || preview) return;
  if (compact && normalBounds) {
    const { x, y } = win.getBounds();
    normalBounds = { ...normalBounds, x, y };
  }
  rememberLiveBounds(compact && normalBounds ? normalBounds : win.getBounds());
  const patch = { layout, view, pinned };
  // Never write a null box over a size another shape still needs.
  for (const key of Object.values(BOX_KEYS)) {
    if (savedBoxes[key]) patch[key] = savedBoxes[key];
  }
  try {
    store.updateSettings(patch);
  } catch {
    // A bad read must not replace the saved accounts.
  }
}

function showWindow() {
  if (!win) return;
  win.show();
  if (darwin && typeof app.focus === 'function') app.focus({ steal: true });
  win.focus();
  hideDock();
}

function hideWindow() {
  if (win) win.hide();
}

function pinWindow(target, pinned) {
  if (!target) return;
  if (darwin) {
    target.setAlwaysOnTop(pinned, 'floating');
    target.setVisibleOnAllWorkspaces(pinned, { visibleOnFullScreen: true });
    return;
  }
  target.setAlwaysOnTop(pinned);
}

function createTray() {
  tray = new Tray(trayNativeImage(null));
  tray.setToolTip('Usage Monitor');
  const menu = Menu.buildFromTemplate([
    { label: 'Show Usage Monitor', click: showWindow },
    { label: 'Refresh', click: () => { showWindow(); if (win) win.webContents.send('usage:refresh-request'); } },
    { type: 'separator' },
    { label: 'Quit', click: () => app.quit() },
  ]);
  tray.setContextMenu(menu);
  const toggle = () => {
    if (!win) return;
    if (win.isVisible()) hideWindow();
    else showWindow();
  };
  // Windows left-click should open the board; the context menu stays on right-click.
  tray.on('click', windows ? showWindow : toggle);
  tray.on('double-click', showWindow);
}

function createWindow() {
  const settings = preview ? { pinned: true, bounds: null } : store.getSettings();
  alarmSound = settings.alarmSound !== false;
  pinned = settings.pinned !== false;
  tab = normalizeTab(process.argv.includes('--computers') ? 'computers' : settings.tab);
  const shot = process.argv.includes('--shot');
  layout = normalizeLayout(process.argv.includes('--sideways') ? 'sideways' : settings.layout);
  view = normalizeView(process.argv.includes('--split') ? 'split' : settings.view);
  for (const key of Object.values(BOX_KEYS)) {
    const box = finiteBox(settings[key]);
    if (box) savedBoxes[key] = box;
    else delete savedBoxes[key];
  }
  let opening = openingSize(layout, savedBoxes, view);
  // The first open of a shape has no saved corner yet. Keep the place of
  // another shape, the stacked window first.
  if (!Number.isFinite(opening.x)) {
    const placed = Object.values(BOX_KEYS).map((key) => savedBoxes[key]).find((box) => box && Number.isFinite(box.x));
    if (placed) {
      opening.x = Math.round(placed.x);
      opening.y = Math.round(placed.y);
    }
  }
  if (!shot) opening = { ...opening, ...fitOnScreen(opening) };
  const split = view === 'split';
  const shotWidth = layout === 'sideways' ? (split ? 1180 : 860) : (split ? 620 : 304);
  const width = shot ? shotWidth : opening.width;
  const height = shot ? (layout === 'sideways' ? 168 : 652) : opening.height;
  win = new BrowserWindow({
    width,
    height,
    x: Number.isFinite(opening.x) ? opening.x : undefined,
    y: Number.isFinite(opening.y) ? opening.y : undefined,
    minWidth: opening.minWidth,
    minHeight: opening.minHeight,
    show: false,
    frame: false,
    transparent: !windows,
    resizable: true,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: darwin,
    alwaysOnTop: pinned,
    hasShadow: true,
    roundedCorners: true,
    title: 'Usage Monitor',
    icon: path.join(__dirname, '../build/icon.png'),
    backgroundColor: windows ? '#070b10' : '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  if (pinned) pinWindow(win, true);
  applyTransparency(settings.transparency);

  const query = {};
  if (process.argv.includes('--menu')) query.menu = '1';
  if (process.argv.includes('--compact')) query.compact = '1';
  if (layout === 'sideways') query.layout = 'sideways';
  if (view === 'split') query.view = 'split';
  const demoAlarm = preview && process.argv.includes('--alarm');
  const showDemoAlarm = () => {
    setTimeout(() => {
      presentResetAlarm([
        { provider: 'codex', accountLabel: 'Work', windowLabel: '5 hours' },
        { provider: 'claude', accountLabel: 'Claude', windowLabel: 'Week' },
        { provider: 'grok', accountLabel: 'Personal', windowLabel: 'Month' },
      ]);
    }, 400);
  };
  win.loadFile(path.join(__dirname, '../renderer/index.html'), { query });
  win.once('ready-to-show', () => {
    // A screenshot run shows the window fully see-through and without focus,
    // so nothing pops up while it works. (A window that is never shown keeps
    // Electron from exiting on macOS.)
    if (shot) {
      win.setOpacity(0);
      win.showInactive();
    } else {
      win.show();
    }
    if (demoAlarm) showDemoAlarm();
  });
  win.on('close', (event) => {
    if (preview) return;
    event.preventDefault();
    hideWindow();
  });
  win.on('show', syncComputersActive);
  win.on('hide', syncComputersActive);
  win.on('move', persistBounds);
  win.on('resize', () => {
    if (!compact) persistBounds();
  });

  if (process.argv.includes('--shot')) {
    win.webContents.once('did-finish-load', async () => {
      const live = Boolean(liveComputerTargets());
      const settle = process.argv.includes('--compact') ? 1600 : 900;
      await new Promise((resolve) => setTimeout(resolve, live ? 12000 : settle + (computersShown() ? 1200 : 0)));
      let code = 0;
      try {
        const image = await win.webContents.capturePage();
        const out = process.argv.find((arg) => arg.startsWith('--shot-file='));
        fs.writeFileSync(out ? out.slice('--shot-file='.length) : path.join(os.tmpdir(), 'usage-preview.png'), image.toPNG());
      } catch (error) {
        console.error(error);
        code = 1;
      }
      if (watch) watch.stop();
      closeConnections();
      app.exit(code);
    });
  }
}

function accountsForRefresh() {
  if (!preview) return null;
  if (emptyPreview) return { accounts: [], snapshots: {} };
  return previewState();
}

// Last good reading per account and the retry timing after a rate limit.
// Saved beside the accounts file; it holds numbers and emails, never a login.
let guard = null;
let retryTimer = null;
let retryAt = 0;

function lastGoodFile() {
  return path.join(app.getPath('userData'), 'last-good.json');
}

function backoffFile() {
  return path.join(app.getPath('userData'), 'usage-backoff.json');
}

function usageGuard() {
  if (!guard) {
    let initial = {};
    try {
      initial = JSON.parse(fs.readFileSync(lastGoodFile(), 'utf8')) || {};
    } catch {
      initial = {};
    }
    let backoff = {};
    try {
      backoff = JSON.parse(fs.readFileSync(backoffFile(), 'utf8')) || {};
    } catch {
      backoff = {};
    }
    guard = createGuard({ initial, backoff });
  }
  return guard;
}

function saveLastGood() {
  if (preview) return;
  try {
    fs.writeFileSync(lastGoodFile(), JSON.stringify(usageGuard().snapshotLast()), { mode: 0o600 });
    fs.writeFileSync(backoffFile(), JSON.stringify(usageGuard().snapshotBackoff()), { mode: 0o600 });
  } catch {
    // The board still works from memory.
  }
}

function logUsage(account, snapshot, shown) {
  if (preview) return;
  try {
    const line = [
      new Date().toISOString(),
      account.provider,
      String(account.id).slice(0, 8),
      snapshot.ok ? 'ok' : `fail status=${snapshot.status || 0}`,
      snapshot.refreshFailed ? `refresh=${snapshot.refreshFailed.replace(/ /g, ':')}` : '',
      snapshot.retryAfterMs ? `retryAfter=${Math.round(snapshot.retryAfterMs / 1000)}s` : '',
      shown?.retryAt ? `retryAt=${shown.retryAt}` : '',
      shown?.stale ? 'showing-stale' : '',
    ].filter(Boolean).join(' ');
    const file = path.join(app.getPath('userData'), 'usage-monitor.log');
    try {
      if (fs.statSync(file).size > 512 * 1024) fs.renameSync(file, `${file}.1`);
    } catch {
      // No log yet.
    }
    fs.appendFileSync(file, `${line}\n`, { mode: 0o600 });
  } catch {
    // Logging is only a help.
  }
}

// An account that was asked to wait is asked again by itself when its
// backoff ends, even when the refresh timer is off or slower than that.
function scheduleRetry() {
  const next = usageGuard().nextRetryAt();
  if (!next) {
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
    retryAt = 0;
    return;
  }
  if (retryTimer && retryAt === next) return;
  if (retryTimer) clearTimeout(retryTimer);
  retryAt = next;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    retryAt = 0;
    if (win && !win.isDestroyed()) win.webContents.send('usage:refresh-request');
  }, Math.max(1000, next - Date.now() + 500));
  retryTimer.unref?.();
}

async function refreshAll() {
  const canned = accountsForRefresh();
  if (canned) {
    updateTray(canned);
    return canned;
  }
  if (refreshing) return refreshing;
  refreshing = (async () => {
    const rows = store.eachSecret();
    const snapshots = {};
    await Promise.all(rows.map(async ({ account, secret: stored }) => {
      const secret = unsavedSecrets.get(account.id) || stored;
      if (!secret) {
        snapshots[account.id] = {
          ok: false,
          error: 'The saved login could not be unlocked. Remove it and add it again.',
          windows: [],
          plan: null,
          identity: null,
          fetchedAt: new Date().toISOString(),
        };
        return;
      }
      const held = usageGuard();
      if (!held.due(account.id)) {
        // Told to wait: keep the last good numbers and leave the service alone.
        const waiting = held.waiting(account.id);
        if (waiting) {
          snapshots[account.id] = waiting;
          return;
        }
      }
      const last = held.snapshotLast()[account.id];
      const known = last?.identity ? { identity: last.identity, plan: last.plan, at: last.identityAt } : null;
      const reading = { ...account, meta: { ...(account.meta || {}), museMeter: store.getMeter(account.id), knownIdentity: known } };
      let snapshot = await fetchUsage(reading, secret);
      if (!snapshot.ok && account.meta?.source && !snapshot.secret && !isBackoffStatus(snapshot.status)) {
        snapshot = (await followSource(reading, secret)) || snapshot;
      }
      const fresh = snapshot.secret || unsavedSecrets.get(account.id);
      delete snapshot.secret;
      if (fresh) {
        try {
          store.updateSecret(account.id, fresh);
          unsavedSecrets.delete(account.id);
        } catch {
          // Keep it for the next pass, which uses it and tries to lock it again.
          unsavedSecrets.set(account.id, fresh);
        }
      }
      if (snapshot.meter) {
        try {
          store.setMeter(account.id, snapshot.meter);
        } catch {
          // This pass still shows the reading if the last real week could not be saved.
        }
        delete snapshot.meter;
      }
      const shown = held.record(account.id, snapshot);
      logUsage(account, snapshot, shown);
      snapshots[account.id] = shown;
    }));
    saveLastGood();
    scheduleRetry();
    // Shown, never saved: a newer reading from another tool on this computer.
    const readings = loadReadings();
    const lastGood = usageGuard().snapshotLast();
    const shownSnapshots = {};
    for (const { account } of rows) {
      shownSnapshots[account.id] = withReading(snapshots[account.id], {
        provider: account.provider,
        identity: lastGood[account.id]?.identity,
        readings,
      });
    }
    const result = { accounts: store.listPublic(), snapshots: shownSnapshots };
    updateTray(result);
    const found = collectResets({
      marks: store.getResetMarks(),
      accounts: result.accounts,
      snapshots,
    });
    try {
      store.setResetMarks(found.marks);
    } catch {
      // Leave the saved deadlines alone when the account file could not be read.
    }
    if (found.events.length) presentResetAlarm(found.events);
    return result;
  })().finally(() => {
    refreshing = null;
  });
  return refreshing;
}

// A login added from another tool's file or keychain item stops working when
// that tool renews it. Read the tool's current login and use that instead.
// A keychain read can ask the person for permission, so a card whose tool
// has not renewed its login yet asks again at most every 30 minutes.
const keychainFollowed = new Map();
const KEYCHAIN_FOLLOW_MS = 30 * 60 * 1000;

async function followSource(account, secret) {
  if (account.meta.source.kind === 'keychain') {
    const last = keychainFollowed.get(account.id) || 0;
    if (Date.now() - last < KEYCHAIN_FOLLOW_MS) return null;
    keychainFollowed.set(account.id, Date.now());
  }
  let got;
  try {
    got = await localLogins.readSource(account.meta.source);
  } catch {
    return null;
  }
  if (!got?.text) return null;
  const login = currentLogin(account, got.text, { opencodeKeys: opencodeImportKeys(), profileRaw: got.profileText });
  if (!login || login.secret === secret) return null;
  const snapshot = await fetchUsage(account, login.secret);
  if (!snapshot.ok) return null;
  // Claude Code may be signed in to another account by now.
  if (!login.loginKey && !sameAccount(account, snapshot.identity)) return null;
  if (!snapshot.secret) snapshot.secret = login.secret;
  return snapshot;
}

function loginFolders() {
  const folders = store.getSettings().loginFolders;
  return Array.isArray(folders) ? folders.filter((folder) => typeof folder === 'string' && folder) : [];
}

let importing = null;

async function importLocalLogins() {
  const home = app.getPath('home');
  const sources = localLoginSources({
    home,
    platform: process.platform,
    env: process.env,
    extraFolders: loginFolders(),
    listDir: localLogins.listDir,
    keychainServices: await localLogins.keychainServices(),
  });
  const identities = {};
  for (const [id, snapshot] of Object.entries(lastResult?.snapshots || {})) {
    if (snapshot?.identity) identities[id] = snapshot.identity;
  }
  return runImport({
    sources,
    read: localLogins.readSource,
    check: (login) => fetchUsage({ id: 'new', provider: login.provider, label: login.label, meta: login.meta || {} }, login.secret),
    save: (account) => store.addAccount(account),
    refresh: (id, secret) => {
      store.updateSecret(id, secret);
      unsavedSecrets.delete(id);
      usageGuard().release(id);
    },
    accounts: store.listPublic(),
    identities,
    opencodeKeys: opencodeImportKeys(),
    names: Object.fromEntries([...PROVIDERS].map((provider) => [provider, providerName(provider)])),
  });
}

function importLocalOnce() {
  if (!importing) {
    importing = importLocalLogins()
      .catch((error) => ({ ok: false, error: error?.message || 'The logins on this computer could not be read.' }))
      .finally(() => {
        importing = null;
      });
  }
  return importing;
}

function importPayload(provider, file) {
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return { ok: false, error: 'That file could not be read as login data.' };
  }
  if (provider === 'codex') {
    const auth = extractCodexAuth(data);
    if (!auth) return { ok: false, error: 'That file has no Codex access token.' };
    const saved = store.addAccount({
      provider: 'codex',
      label: auth.email || 'Codex',
      secret: auth.accessToken,
      meta: auth.accountId ? { accountId: auth.accountId } : {},
    });
    return { ok: true, created: saved.created ? 1 : 0, skipped: saved.created ? 0 : 1 };
  }
  const entries = extractGrokAuth(data).filter((entry) => {
    if (!entry.expiresAt) return true;
    const time = new Date(entry.expiresAt).getTime();
    return Number.isNaN(time) || time > Date.now();
  });
  if (!entries.length) {
    return { ok: false, error: 'No current Grok login was in that file. Run grok login, then import again.' };
  }
  let created = 0;
  let skipped = 0;
  entries.forEach((entry, index) => {
    const saved = store.addAccount({
      provider: 'grok',
      label: entry.email || (entries.length > 1 ? `Grok ${index + 1}` : 'Grok'),
      secret: entry.token,
      meta: {},
    });
    if (saved.created) created += 1;
    else skipped += 1;
  });
  return { ok: true, created, skipped };
}

function defaultAuthFile(provider) {
  const home = app.getPath('home');
  if (provider === 'codex') return path.join(home, '.codex', 'auth.json');
  if (provider === 'grok') return path.join(home, '.grok', 'auth.json');
  if (KEY_PROVIDERS.has(provider) || provider === 'minimax') {
    const data = process.env.XDG_DATA_HOME || path.join(home, '.local', 'share');
    return path.join(data, 'opencode', 'auth.json');
  }
  return null;
}

// A key is read once before it is saved, so a typo or a key for the wrong
// service never lands on the board as a permanent error card.
async function saveKey(provider, secret, label, meta = {}) {
  const key = cleanSecret(secret).replace(/^bearer\s+/i, '');
  if (!key) return { ok: false, error: 'Paste a key first.' };
  const check = await fetchUsage({ id: 'new', provider, label, meta }, key);
  if (!check.ok) return { ok: false, error: check.error };
  try {
    const saved = store.addAccount({ provider, label: label || providerName(provider), secret: key, meta });
    return { ok: true, account: saved.account, created: saved.created };
  } catch (error) {
    return { ok: false, error: error.message || 'The key could not be saved.' };
  }
}

async function importOpenCodeKey(provider, file, options = {}) {
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return { ok: false, error: 'That file could not be read as OpenCode login data.' };
  }
  const found = extractOpenCodeKey(data, opencodeKeyNames(provider, options.region));
  if (!found) {
    return { ok: false, missing: true, error: `OpenCode has no saved ${providerName(provider)} key on this computer.` };
  }
  const meta = provider === 'minimax' ? minimaxMeta(options.region, { keyAuth: true }) : {};
  const saved = await saveKey(provider, found.key, String(options.label || '').trim(), meta);
  if (!saved.ok) return saved;
  return { ok: true, created: saved.created ? 1 : 0, skipped: saved.created ? 0 : 1 };
}

function normalizeTransparency(value) {
  const next = Math.round(Number(value));
  if (!Number.isFinite(next)) return 0;
  return Math.min(100, Math.max(0, Math.round(next / 5) * 5));
}

function opacityForTransparency(percent) {
  return 1 - (normalizeTransparency(percent) / 100) * 0.5;
}

function applyTransparency(percent) {
  const transparency = normalizeTransparency(percent);
  if (win && process.platform === 'win32') win.setOpacity(opacityForTransparency(transparency));
  return transparency;
}

ipcMain.handle('window:state', () => {
  const settings = store.getSettings();
  return {
    pinned,
    preview,
    form: formPreview ? 'claude' : '',
    theme: settings.theme || 'ion',
    refreshMinutes: normalizeRefresh(settings.refreshMinutes),
    alarmSound,
    transparency: normalizeTransparency(settings.transparency),
    platform: process.platform,
    layout,
    view,
    tab,
  };
});

ipcMain.handle('window:tab', (_event, value) => {
  tab = normalizeTab(value);
  saveSettings({ tab });
  syncComputersActive();
  return tab;
});

ipcMain.handle('computers:state', () => {
  let hosts = [];
  try {
    hosts = sshHosts();
  } catch {
    hosts = [];
  }
  return {
    computers: watch ? watch.computers() : [],
    readings: watch ? watch.snapshot() : {},
    sshHosts: hosts.map((host) => ({ alias: host.alias, hostName: host.hostName, user: host.user, port: host.port })),
  };
});

ipcMain.handle('computers:active', (_event, live) => {
  computersLive = Boolean(live);
  syncComputersActive();
  return computersLive;
});

ipcMain.handle('computers:refresh', (_event, id) => {
  if (watch) watch.refreshNow(typeof id === 'string' ? id : undefined);
  return true;
});

function publishComputers() {
  if (watch) watch.publish();
}

// A new or changed address is read once before it is saved, so a typo shows
// here instead of as an offline card. Save anyway keeps a computer that is
// asleep right now.
async function reachable(computer, force) {
  if (force) return { ok: true };
  const reading = await checkComputer(computer);
  if (reading.ok) return { ok: true };
  return { ok: false, unreachable: true, error: reading.error };
}

ipcMain.handle('computers:add', async (_event, payload) => {
  if (preview) return { ok: false, error: 'Preview mode does not save computers.' };
  const draft = addComputer(store.listComputers(), payload || {}, () => crypto.randomUUID());
  if (!draft.ok) return { ok: false, error: draft.error };
  const check = await reachable(draft.computer, payload?.force);
  if (!check.ok) return check;
  // Read again: the list may have changed while the check ran.
  const saved = addComputer(store.listComputers(), draft.computer, () => draft.computer.id);
  if (!saved.ok) return { ok: false, error: saved.error };
  try {
    store.saveComputers(saved.computers);
  } catch (error) {
    return { ok: false, error: error.message || 'The computer could not be saved.' };
  }
  watch.refreshNow(saved.computer.id);
  publishComputers();
  return { ok: true, computer: saved.computer };
});

ipcMain.handle('computers:update', async (_event, id, patch) => {
  if (preview) return { ok: false, error: 'Preview mode does not save computers.' };
  const before = store.listComputers().find((computer) => computer.id === id);
  const draft = updateComputer(store.listComputers(), id, patch || {});
  if (!draft.ok) return { ok: false, error: draft.error };
  const moved = !before || before.target !== draft.computer.target || before.port !== draft.computer.port;
  if (moved) {
    const check = await reachable(draft.computer, patch?.force);
    if (!check.ok) return check;
  }
  const saved = updateComputer(store.listComputers(), id, draft.computer);
  if (!saved.ok) return { ok: false, error: saved.error };
  try {
    store.saveComputers(saved.computers);
  } catch (error) {
    return { ok: false, error: error.message || 'The computer could not be saved.' };
  }
  if (moved) {
    watch.forget(id);
    watch.refreshNow(id);
  }
  publishComputers();
  return { ok: true, computer: saved.computer };
});

ipcMain.handle('computers:remove', (_event, id) => {
  if (preview) return { ok: false, error: 'Preview mode does not save computers.' };
  try {
    store.saveComputers(removeComputer(store.listComputers(), id));
  } catch (error) {
    return { ok: false, error: error.message || 'The computer could not be removed.' };
  }
  watch.forget(id);
  publishComputers();
  return { ok: true };
});

ipcMain.handle('computers:move', (_event, id, delta) => {
  if (preview) return { ok: false, error: 'Preview mode does not save computers.' };
  try {
    store.saveComputers(moveComputer(store.listComputers(), id, delta));
  } catch (error) {
    return { ok: false, error: error.message || 'The order could not be saved.' };
  }
  publishComputers();
  return { ok: true };
});

const REFRESH_MINUTES = new Set([0, 1, 5, 15, 30]);

function normalizeRefresh(value) {
  const next = Number(value);
  return REFRESH_MINUTES.has(next) ? next : 5;
}

ipcMain.handle('window:refresh', (_event, minutes) => {
  const next = normalizeRefresh(minutes);
  saveSettings({ refreshMinutes: next });
  return next;
});

ipcMain.handle('window:alarm-sound', (_event, enabled) => {
  const next = Boolean(enabled);
  saveSettings({ alarmSound: next });
  alarmSound = next;
  return next;
});

ipcMain.handle('window:test-alarm', () => {
  presentResetAlarm([
    { accountId: 'example', provider: 'codex', accountLabel: 'Example', windowLabel: '5 hours' },
  ]);
  return true;
});

ipcMain.handle('window:theme', (_event, theme) => {
  const next = ['ion', 'ember', 'void'].includes(theme) ? theme : 'ion';
  saveSettings({ theme: next });
  return next;
});

ipcMain.handle('window:transparency', (_event, percent) => {
  const next = normalizeTransparency(percent);
  saveSettings({ transparency: next });
  return applyTransparency(next);
});

ipcMain.handle('window:pin', (_event, enabled) => {
  if (!win) return false;
  const next = Boolean(enabled);
  pinWindow(win, next);
  pinned = next;
  saveSettings({ pinned: next });
  return next;
});

function applyLayoutSize(nextLayout, nextView) {
  const current = compact && normalBounds ? normalBounds : win.getBounds();
  const placed = placeLayout(nextLayout, savedBoxes, current, nextView);
  layout = placed.layout;
  view = placed.view;
  compact = false;
  normalBounds = null;
  win.setMinimumSize(placed.box.minWidth, placed.box.minHeight);
  const next = fitOnScreen({
    width: placed.box.width,
    height: placed.box.height,
    x: placed.box.x,
    y: placed.box.y,
  });
  if (!Number.isFinite(next.x)) delete next.x;
  if (!Number.isFinite(next.y)) delete next.y;
  win.setBounds(next);
}

// Leave the current shape's size behind, then open the next shape's.
function changeShape(nextLayout, nextView) {
  rememberLiveBounds(compact && normalBounds ? normalBounds : win.getBounds());
  applyLayoutSize(nextLayout, nextView);
  persistBounds();
  syncComputersActive();
}

ipcMain.handle('window:layout', (_event, value) => {
  if (!win) return layout;
  const next = normalizeLayout(value);
  if (next === layout) return layout;
  changeShape(next, view);
  return layout;
});

ipcMain.handle('window:view', (_event, value) => {
  if (!win) return view;
  const next = normalizeView(value);
  if (next === view) return view;
  changeShape(layout, next);
  return view;
});

ipcMain.handle('window:compact', (_event, payload) => {
  if (!win) return false;
  const next = Boolean(payload?.compact);
  const height = Math.max(88, Math.min(720, Math.round(Number(payload?.height) || 140)));
  const mins = openingSize(layout, savedBoxes, view);
  if (next) {
    if (!compact) {
      normalBounds = win.getBounds();
      compact = true;
    }
    win.setMinimumSize(mins.minWidth, 88);
    win.setSize(normalBounds?.width || win.getBounds().width, height, false);
    return true;
  }
  if (compact) {
    compact = false;
    const restore = normalBounds;
    normalBounds = null;
    win.setMinimumSize(mins.minWidth, mins.minHeight);
    if (restore) win.setBounds(restore);
  }
  return false;
});

ipcMain.handle('window:hide', () => {
  hideWindow();
  return true;
});

function playResetChime() {
  try {
    const file = path.join(os.tmpdir(), 'usage-monitor-reset-chime.wav');
    fs.writeFileSync(file, resetChimeWav());
    let player;
    if (darwin) {
      player = spawn('afplay', [file], { detached: true, stdio: 'ignore' });
    } else if (windows) {
      const safe = file.replace(/'/g, "''");
      player = spawn('powershell', ['-NoProfile', '-Command', `(New-Object Media.SoundPlayer '${safe}').PlaySync()`], {
        detached: true,
        stdio: 'ignore',
      });
    }
    if (player) {
      player.on('error', () => {});
      player.unref();
    }
  } catch {
    // The notice still appears if sound is unavailable.
  }
}

function presentResetAlarm(events) {
  if (!events.length || !win || win.isDestroyed()) return;
  const described = describeResets(events);
  if (!win.isVisible() && !process.argv.includes('--shot')) win.showInactive();
  if (alarmSound) playResetChime();
  win.webContents.send('usage:reset-alarm', described);
}

ipcMain.handle('usage:refresh', () => refreshAll());

ipcMain.handle('auth:signin', async (_event, payload) => {
  if (preview) return { ok: false, error: 'Preview mode does not sign in.' };
  const provider = payload?.provider;
  if (!PROVIDERS.has(provider)) return { ok: false, error: 'Choose a service first.' };
  if (KEY_PROVIDERS.has(provider)) return { ok: false, error: `${providerName(provider)} uses an API key. Paste it instead.` };
  const attempt = ++signInAttempt;
  if (win) win.setAlwaysOnTop(false);
  try {
    const result = await signIn(provider, {
      region: payload?.region,
      onProgress: (hint) => {
        if (hint?.code) {
          clipboard.writeText(String(hint.code));
          showWindow();
        }
        if (win && !win.isDestroyed()) win.webContents.send('auth:hint', hint);
      },
    });
    if (result.canceled || attempt !== signInAttempt) return { ok: false, canceled: true };
    if (!result.ok || !result.secret) {
      return { ok: false, error: result.error || 'Sign-in did not finish.' };
    }
    const meta = {};
    if (provider === 'minimax') {
      meta.region = payload?.region === 'cn' ? 'cn' : 'global';
      meta.countsAre = 'remaining';
    }
    if (provider === 'codex' && result.accountId) meta.accountId = result.accountId;
    const saved = store.addAccount({
      provider,
      label: String(payload?.label || '').trim() || result.email || providerName(provider),
      secret: result.secret,
      meta,
    });
    return { ok: true, account: saved.account, created: saved.created };
  } catch (error) {
    return { ok: false, error: error.message || 'Sign-in could not finish.' };
  } finally {
    if (attempt === signInAttempt) {
      pinWindow(win, pinned);
      showWindow();
    }
  }
});

ipcMain.handle('auth:cancel', () => {
  signInAttempt += 1;
  cancelSignIn();
  pinWindow(win, pinned);
  return true;
});

ipcMain.handle('accounts:add', async (_event, payload) => {
  if (preview) return { ok: false, error: 'Preview mode does not save accounts.' };
  const provider = payload?.provider;
  const secret = cleanSecret(payload?.secret);
  const label = String(payload?.label || '').trim();
  if (!PROVIDERS.has(provider)) return { ok: false, error: 'Choose a service first.' };
  if (!secret) return { ok: false, error: KEY_PROVIDERS.has(provider) ? 'Paste a key first.' : 'Paste a login first.' };
  try {
    if (KEY_PROVIDERS.has(provider)) return await saveKey(provider, secret, label);
    // A pasted MiniMax Token Plan key is checked like any other key.
    if (provider === 'minimax') return await saveKey(provider, secret, label, minimaxMeta(payload?.region, { keyAuth: true }));
    const meta = {};
    const saved = store.addAccount({
      provider,
      label: label || providerName(provider),
      secret,
      meta,
    });
    return { ok: true, account: saved.account, created: saved.created };
  } catch (error) {
    return { ok: false, error: error.message || 'The login could not be saved.' };
  }
});

ipcMain.handle('accounts:update', (_event, id, patch) => {
  if (preview) return null;
  return store.updateAccount(id, patch || {});
});

ipcMain.handle('accounts:default', (_event, id) => {
  if (preview) {
    const canned = lastResult || previewState();
    canned.accounts = canned.accounts.map((account) => ({ ...account, isDefault: account.id === id }));
    updateTray(canned);
    return canned.accounts;
  }
  const accounts = store.setDefaultAccount(id);
  if (lastResult) {
    lastResult.accounts = accounts;
    updateTray(lastResult);
  }
  return accounts;
});

ipcMain.handle('accounts:remove', (_event, id) => {
  if (preview) return (lastResult || previewState()).accounts;
  const accounts = store.removeAccount(id);
  usageGuard().forget(id);
  saveLastGood();
  pruneLimitState(id);
  unsavedSecrets.delete(id);
  keychainFollowed.delete(id);
  if (lastResult) {
    lastResult.accounts = accounts;
    delete lastResult.snapshots[id];
    updateTray(lastResult);
  }
  return accounts;
});

async function chooseFile() {
  const picked = await dialog.showOpenDialog(win, {
    title: 'Choose a login file',
    properties: ['openFile'],
    filters: [{ name: 'JSON', extensions: ['json'] }],
  });
  if (picked.canceled || !picked.filePaths[0]) return null;
  return picked.filePaths[0];
}

function canImport(provider) {
  return provider === 'codex' || provider === 'grok' || provider === 'minimax' || KEY_PROVIDERS.has(provider);
}

function readsOpenCode(provider) {
  return KEY_PROVIDERS.has(provider) || provider === 'minimax';
}

ipcMain.handle('auth:import', async (_event, provider, options) => {
  if (preview) return { ok: false, error: 'Preview mode does not import logins.' };
  if (!canImport(provider)) {
    return { ok: false, error: 'This service cannot import a login file.' };
  }
  const file = defaultAuthFile(provider);
  if (!file || !fs.existsSync(file)) {
    if (readsOpenCode(provider)) {
      return { ok: false, missing: true, error: 'No OpenCode login file was found on this computer.' };
    }
    return { ok: false, missing: true, error: provider === 'codex'
      ? 'No Codex login was found on this computer.'
      : 'No Grok login was found on this computer.' };
  }
  if (readsOpenCode(provider)) return importOpenCodeKey(provider, file, options || {});
  return importPayload(provider, file);
});

ipcMain.handle('auth:choose', async (_event, provider, options) => {
  if (preview) return { ok: false, error: 'Preview mode does not import logins.' };
  if (!canImport(provider)) {
    return { ok: false, error: 'This service cannot import a login file.' };
  }
  const file = await chooseFile();
  if (!file) return { ok: false, canceled: true };
  if (readsOpenCode(provider)) return importOpenCodeKey(provider, file, options || {});
  return importPayload(provider, file);
});

ipcMain.handle('auth:local', async () => {
  if (preview) return { ok: false, error: 'Preview mode does not import logins.' };
  return importLocalOnce();
});

// Another folder to look in: a home with .codex, .gemini, … in it, or a
// folder that holds one such home per account.
ipcMain.handle('auth:local-folder', async () => {
  if (preview) return { ok: false, error: 'Preview mode does not import logins.' };
  const picked = await dialog.showOpenDialog(win, {
    title: 'Choose a folder with more logins',
    properties: ['openDirectory', 'showHiddenFiles'],
  });
  if (picked.canceled || !picked.filePaths[0]) return { ok: false, canceled: true };
  const folders = loginFolders();
  if (!folders.includes(picked.filePaths[0])) {
    try {
      store.updateSettings({ loginFolders: [...folders, picked.filePaths[0]] });
    } catch (error) {
      return { ok: false, error: error.message || 'The folder could not be saved.' };
    }
  }
  return importLocalOnce();
});

app.whenReady().then(() => {
  hideDock();
  createTray();
  createWindow();
  createComputerWatch();
  app.on('activate', () => {
    if (!win) createWindow();
    else showWindow();
  });
});

app.on('window-all-closed', () => {
  if (preview) app.quit();
});

app.on('before-quit', () => {
  if (watch) watch.stop();
  closeConnections();
  if (win) win.removeAllListeners('close');
});
