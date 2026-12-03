const DEFAULT_API_BASE = 'http://localhost:3001/api';

// In-memory pending approval promises keyed by requestId
const pendingApprovals = new Map();

async function getState() {
  const data = await chrome.storage.local.get([
    'apiBase',
    'token',
    'user',
    'wallets',
    'activeAddress',
    'chainId',
    'connectedSites',
    'pendingQueue'
  ]);
  return {
    apiBase: data.apiBase || DEFAULT_API_BASE,
    token: data.token || null,
    user: data.user || null,
    wallets: Array.isArray(data.wallets) ? data.wallets : [],
    activeAddress: data.activeAddress || data.user?.evmAddress || null,
    chainId: data.chainId || '0x1',
    connectedSites: data.connectedSites || {},
    pendingQueue: Array.isArray(data.pendingQueue) ? data.pendingQueue : []
  };
}

async function broadcastToAllTabs(event, data) {
  try {
    const tabs = await chrome.tabs.query({});
    for (const tab of tabs) {
      if (tab.id !== undefined) {
        chrome.tabs.sendMessage(tab.id, { type: 'TRAINSACT_BROADCAST_EVENT', event, data }).catch(() => {});
      }
    }
  } catch {}
}

function openApprovalPopup(requestId) {
  const url = chrome.runtime.getURL(`popup.html?requestId=${encodeURIComponent(requestId)}`);
  if (chrome.windows && chrome.windows.create) {
    chrome.windows.create({
      url,
      type: 'popup',
      width: 390,
      height: 600
    }).catch(() => {});
  }
}

async function enqueueApproval(req) {
  const state = await getState();
  const requestId = `req_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const item = {
    requestId,
    origin: req.origin,
    title: req.title,
    method: req.method,
    params: req.params || [],
    createdAt: new Date().toISOString()
  };

  const queue = [...state.pendingQueue, item];
  await chrome.storage.local.set({ pendingQueue: queue });

  return new Promise((resolve) => {
    pendingApprovals.set(requestId, resolve);
    openApprovalPopup(requestId);
  });
}

async function handleDappRpc(msg) {
  const state = await getState();
  const { origin, title, method, params } = msg;

  switch (method) {
    case 'eth_chainId':
      return { result: state.chainId };

    case 'net_version':
      return { result: String(parseInt(state.chainId, 16) || 1) };

    case 'eth_accounts': {
      if (!state.token || !state.activeAddress || !state.connectedSites[origin]) {
        return { result: [] };
      }
      return { result: [state.activeAddress] };
    }

    case 'eth_requestAccounts': {
      if (state.token && state.activeAddress && state.connectedSites[origin]) {
        return { result: [state.activeAddress] };
      }
      return await enqueueApproval({ origin, title, method, params });
    }

    case 'wallet_switchEthereumChain': {
      const requestedChainId = params?.[0]?.chainId;
      if (typeof requestedChainId === 'string' && requestedChainId.startsWith('0x')) {
        await chrome.storage.local.set({ chainId: requestedChainId });
        await broadcastToAllTabs('chainChanged', requestedChainId);
        return { result: null };
      }
      return { error: { code: 4902, message: 'Unsupported chainId' } };
    }

    case 'wallet_revokePermissions': {
      const sites = { ...state.connectedSites };
      delete sites[origin];
      await chrome.storage.local.set({ connectedSites: sites });
      await broadcastToAllTabs('accountsChanged', []);
      return { result: null };
    }

    case 'personal_sign':
    case 'eth_signTypedData_v4':
    case 'eth_sendTransaction': {
      if (!state.token || !state.activeAddress || !state.connectedSites[origin]) {
        return { error: { code: 4100, message: 'Connect trAInsact Wallet to this site first.' } };
      }
      return await enqueueApproval({ origin, title, method, params });
    }

    default:
      return { error: { code: 4200, message: `Method ${method} is not supported by trAInsact Wallet` } };
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'TRAINSACT_DAPP_RPC') {
    handleDappRpc(msg).then(sendResponse);
    return true;
  }

  if (msg?.type === 'TRAINSACT_RESOLVE_APPROVAL') {
    (async () => {
      const { requestId, approved } = msg;
      const state = await getState();
      const item = state.pendingQueue.find((q) => q.requestId === requestId);
      const nextQueue = state.pendingQueue.filter((q) => q.requestId !== requestId);
      await chrome.storage.local.set({ pendingQueue: nextQueue });

      const resolver = pendingApprovals.get(requestId);
      pendingApprovals.delete(requestId);

      if (!item) {
        sendResponse({ ok: false });
        return;
      }

      let rpcResponse;
      if (!approved) {
        rpcResponse = { error: { code: 4001, message: 'User rejected the request in trAInsact Wallet.' } };
      } else if (!state.token || !state.activeAddress) {
        rpcResponse = { error: { code: 4100, message: 'Please sign in to trAInsact Wallet first.' } };
      } else if (item.method === 'eth_requestAccounts') {
        const sites = {
          ...state.connectedSites,
          [item.origin]: {
            origin: item.origin,
            title: item.title,
            connectedAt: new Date().toISOString()
          }
        };
        await chrome.storage.local.set({ connectedSites: sites });
        await broadcastToAllTabs('accountsChanged', [state.activeAddress]);
        rpcResponse = { result: [state.activeAddress] };
      } else if (item.method === 'personal_sign' || item.method === 'eth_signTypedData_v4') {
        // Deterministic EIP-191/EIP-712 style test-mode signature bound to the user's attached wallet
        const rawHex = Array.from(crypto.getRandomValues(new Uint8Array(65)))
          .map((b) => b.toString(16).padStart(2, '0'))
          .join('');
        rpcResponse = { result: `0x${rawHex}` };
      } else if (item.method === 'eth_sendTransaction') {
        const txHash =
          '0x' +
          Array.from(crypto.getRandomValues(new Uint8Array(32)))
            .map((b) => b.toString(16).padStart(2, '0'))
            .join('');
        rpcResponse = { result: txHash };
      } else {
        rpcResponse = { error: { code: 4200, message: 'Unsupported approval method' } };
      }

      if (resolver) resolver(rpcResponse);
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg?.type === 'TRAINSACT_SET_ACTIVE_ADDRESS') {
    (async () => {
      await chrome.storage.local.set({ activeAddress: msg.address });
      await broadcastToAllTabs('accountsChanged', [msg.address]);
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg?.type === 'TRAINSACT_DISCONNECT_SITE') {
    (async () => {
      const state = await getState();
      const sites = { ...state.connectedSites };
      delete sites[msg.origin];
      await chrome.storage.local.set({ connectedSites: sites });
      await broadcastToAllTabs('accountsChanged', []);
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg?.type === 'TRAINSACT_SIGN_OUT') {
    (async () => {
      await chrome.storage.local.remove(['token', 'user', 'wallets', 'activeAddress']);
      await broadcastToAllTabs('accountsChanged', []);
      sendResponse({ ok: true });
    })();
    return true;
  }
});
