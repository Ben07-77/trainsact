const DEFAULT_API_BASE = 'http://localhost:3001/api';

async function loadState() {
  return await chrome.storage.local.get([
    'apiBase',
    'token',
    'user',
    'wallets',
    'activeAddress',
    'connectedSites',
    'pendingQueue'
  ]);
}

async function refreshAccountData(apiBase, token, userId) {
  const headers = { Authorization: `Bearer ${token}` };
  const [walRes, balRes] = await Promise.all([
    fetch(`${apiBase}/wallets?userId=${encodeURIComponent(userId)}`, { headers }),
    fetch(`${apiBase}/balances?userId=${encodeURIComponent(userId)}`, { headers })
  ]);

  let wallets = [];
  if (walRes.ok) {
    const wData = await walRes.json();
    wallets = wData.wallets || [];
  }

  let balances = [];
  if (balRes.ok) {
    const bData = await balRes.json();
    balances = bData.balances || [];
  }

  return { wallets, balances };
}

function formatWorth(balances) {
  const rates = { USD: 1, USDC: 1, USDT: 1, NGN: 1 / 1520, EUR: 1 / 0.925, GBP: 1 / 0.781, GHS: 1 / 15.8, KES: 1 / 130, ZAR: 1 / 18.2, BTC: 95000, ETH: 3200 };
  const decimals = { BTC: 8, ETH: 8 };
  let usd = 0;
  for (const b of balances) {
    const dec = decimals[b.currency] || 2;
    const num = Number(b.balanceMinor || 0) / Math.pow(10, dec);
    usd += num * (rates[b.currency] || 0);
  }
  return `$${usd.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

async function render() {
  const state = await loadState();
  const params = new URLSearchParams(window.location.search);
  const targetReqId = params.get('requestId');
  const queue = Array.isArray(state.pendingQueue) ? state.pendingQueue : [];
  const pendingItem = targetReqId ? queue.find((q) => q.requestId === targetReqId) : queue[0];

  const approvalCard = document.getElementById('approval-card');
  if (pendingItem) {
    approvalCard.classList.remove('hidden');
    document.getElementById('approval-method').innerText = pendingItem.method;
    document.getElementById('approval-origin').innerText = pendingItem.origin;
    document.getElementById('approval-desc').innerText =
      pendingItem.method === 'eth_requestAccounts'
        ? 'Allow this DeFi site to connect to your trAInsact Wallet address?'
        : `Approve ${pendingItem.method} request from ${pendingItem.origin}?`;

    document.getElementById('btn-approve-req').onclick = async () => {
      await chrome.runtime.sendMessage({
        type: 'TRAINSACT_RESOLVE_APPROVAL',
        requestId: pendingItem.requestId,
        approved: true
      });
      if (targetReqId) window.close();
      else render();
    };
    document.getElementById('btn-reject-req').onclick = async () => {
      await chrome.runtime.sendMessage({
        type: 'TRAINSACT_RESOLVE_APPROVAL',
        requestId: pendingItem.requestId,
        approved: false
      });
      if (targetReqId) window.close();
      else render();
    };
  } else {
    approvalCard.classList.add('hidden');
  }

  const loginView = document.getElementById('login-view');
  const walletView = document.getElementById('wallet-view');

  if (!state.token || !state.user) {
    loginView.classList.remove('hidden');
    walletView.classList.add('hidden');
    return;
  }

  loginView.classList.add('hidden');
  walletView.classList.remove('hidden');

  document.getElementById('user-name').innerText = state.user.username
    ? `@${state.user.username}`
    : state.user.fullName;
  document.getElementById('user-acct').innerText = `ACCT ${state.user.accountNumber || '—'}`;

  const wallets = Array.isArray(state.wallets) ? state.wallets : [];
  const select = document.getElementById('select-wallet');
  select.innerHTML = '';
  const evmWallets = wallets.filter((w) => w.evmAddress);
  for (const w of evmWallets) {
    const opt = document.createElement('option');
    opt.value = w.evmAddress;
    opt.innerText = `${w.label || w.walletType} (${w.evmAddress.slice(0, 6)}...${w.evmAddress.slice(-4)})`;
    if (w.evmAddress === state.activeAddress) opt.selected = true;
    select.appendChild(opt);
  }
  const activeAddr = state.activeAddress || evmWallets[0]?.evmAddress || state.user.evmAddress || 'No EVM wallet';
  document.getElementById('active-address').innerText = activeAddr;

  // Refresh live balances & wallets
  try {
    const { wallets: freshWallets, balances } = await refreshAccountData(
      state.apiBase || DEFAULT_API_BASE,
      state.token,
      state.user.id
    );
    if (freshWallets.length > 0) {
      await chrome.storage.local.set({ wallets: freshWallets });
    }
    document.getElementById('unified-worth').innerText = formatWorth(balances);
  } catch {}

  const sites = state.connectedSites || {};
  const entries = Object.values(sites);
  document.getElementById('site-count').innerText = String(entries.length);
  const sitesList = document.getElementById('sites-list');
  if (entries.length === 0) {
    sitesList.innerHTML = 'No DeFi sites connected yet. Open any dApp and click Connect Wallet -> trAInsact Wallet.';
  } else {
    sitesList.innerHTML = '';
    for (const s of entries) {
      const row = document.createElement('div');
      row.className = 'site-item';
      const label = document.createElement('span');
      label.innerText = s.origin;
      const btn = document.createElement('button');
      btn.className = 'btn-danger';
      btn.style.padding = '4px 8px';
      btn.style.fontSize = '9px';
      btn.innerText = 'Disconnect';
      btn.onclick = async () => {
        await chrome.runtime.sendMessage({ type: 'TRAINSACT_DISCONNECT_SITE', origin: s.origin });
        render();
      };
      row.appendChild(label);
      row.appendChild(btn);
      sitesList.appendChild(row);
    }
  }
}

document.getElementById('btn-login').addEventListener('click', async () => {
  const apiBase = document.getElementById('input-api-base').value.trim().replace(/\/+$/, '') || DEFAULT_API_BASE;
  const email = document.getElementById('input-email').value.trim();
  const pin = document.getElementById('input-pin').value.trim();
  const errEl = document.getElementById('login-error');
  errEl.classList.add('hidden');

  try {
    const res = await fetch(`${apiBase}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, pin })
    });
    const data = await res.json();
    if (!res.ok || !data.user || !data.token) {
      errEl.innerText = data.error || 'Sign in failed';
      errEl.classList.remove('hidden');
      return;
    }

    const { wallets } = await refreshAccountData(apiBase, data.token, data.user.id);
    const activeAddress = wallets.find((w) => w.evmAddress)?.evmAddress || data.user.evmAddress;
    await chrome.storage.local.set({
      apiBase,
      token: data.token,
      user: data.user,
      wallets,
      activeAddress
    });
    render();
  } catch (err) {
    errEl.innerText = err.message || 'Could not reach trAInsact API';
    errEl.classList.remove('hidden');
  }
});

document.getElementById('select-wallet').addEventListener('change', async (e) => {
  const address = e.target.value;
  await chrome.runtime.sendMessage({ type: 'TRAINSACT_SET_ACTIVE_ADDRESS', address });
  document.getElementById('active-address').innerText = address;
});

document.getElementById('btn-signout').addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'TRAINSACT_SIGN_OUT' });
  render();
});

render();
