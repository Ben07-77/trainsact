(function () {
  if (window.__trainsactInjected) return;
  window.__trainsactInjected = true;

  const PROVIDER_UUID = '7e4f8c2a-9b31-4d6e-a018-5c9b2e1a7f30';
  const PROVIDER_ICON =
    'data:image/svg+xml;utf8,' +
    encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="16" fill="#0B0F17"/><rect x="4" y="4" width="56" height="56" rx="13" fill="none" stroke="#FF6B00" stroke-width="3"/><text x="32" y="40" text-anchor="middle" font-family="Georgia,serif" font-weight="bold" font-size="24" fill="#FF6B00">tA</text></svg>'
    );

  const pending = new Map();
  const listeners = new Map();
  let reqSeq = 0;

  function emit(event, payload) {
    const set = listeners.get(event);
    if (!set) return;
    for (const fn of set) {
      try {
        fn(payload);
      } catch (err) {
        console.error('[trAInsact Wallet] listener error:', err);
      }
    }
  }

  const provider = {
    isTrainsact: true,
    isMetaMask: false,
    chainId: '0x1',
    networkVersion: '1',
    selectedAddress: null,

    isConnected() {
      return Boolean(this.selectedAddress);
    },

    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      return this;
    },

    removeListener(event, fn) {
      listeners.get(event)?.delete(fn);
      return this;
    },

    removeAllListeners(event) {
      if (event) listeners.delete(event);
      else listeners.clear();
      return this;
    },

    request(args) {
      return new Promise((resolve, reject) => {
        if (!args || typeof args.method !== 'string') {
          reject({ code: -32600, message: 'Invalid EIP-1193 request' });
          return;
        }
        const id = ++reqSeq;
        pending.set(id, { resolve, reject, method: args.method });
        window.postMessage(
          {
            target: 'trainsact-contentscript',
            type: 'TRAINSACT_RPC_REQUEST',
            id,
            method: args.method,
            params: args.params || []
          },
          '*'
        );
      });
    },

    // Legacy EIP-1193 compatibility
    enable() {
      return this.request({ method: 'eth_requestAccounts' });
    },
    send(methodOrPayload, paramsOrCb) {
      if (typeof methodOrPayload === 'string') {
        return this.request({ method: methodOrPayload, params: paramsOrCb });
      }
      return this.request(methodOrPayload);
    },
    sendAsync(payload, cb) {
      this.request(payload)
        .then((result) => cb(null, { id: payload.id, jsonrpc: '2.0', result }))
        .catch((error) => cb(error, null));
    }
  };

  window.addEventListener('message', (event) => {
    if (event.source !== window || !event.data || event.data.target !== 'trainsact-inpage') {
      return;
    }
    const msg = event.data;

    if (msg.type === 'TRAINSACT_RPC_RESPONSE') {
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);

      if (msg.error) {
        entry.reject(msg.error);
        return;
      }

      if (entry.method === 'eth_requestAccounts' || entry.method === 'eth_accounts') {
        const accounts = Array.isArray(msg.result) ? msg.result : [];
        provider.selectedAddress = accounts[0] || null;
      } else if (entry.method === 'eth_chainId' && typeof msg.result === 'string') {
        provider.chainId = msg.result;
        provider.networkVersion = String(parseInt(msg.result, 16) || 1);
      }

      entry.resolve(msg.result);
    } else if (msg.type === 'TRAINSACT_PROVIDER_EVENT') {
      if (msg.event === 'accountsChanged') {
        const accounts = Array.isArray(msg.data) ? msg.data : [];
        provider.selectedAddress = accounts[0] || null;
        emit('accountsChanged', accounts);
      } else if (msg.event === 'chainChanged') {
        provider.chainId = msg.data;
        provider.networkVersion = String(parseInt(msg.data, 16) || 1);
        emit('chainChanged', msg.data);
      } else if (msg.event === 'disconnect') {
        provider.selectedAddress = null;
        emit('disconnect', msg.data || { code: 4900, message: 'Disconnected' });
      }
    }
  });

  // Expose EIP-1193 window.ethereum if unclaimed, plus dedicated window.trainsact
  window.trainsact = provider;
  if (!window.ethereum) {
    try {
      Object.defineProperty(window, 'ethereum', {
        value: provider,
        writable: true,
        configurable: true
      });
    } catch {
      window.ethereum = provider;
    }
  }

  // Announce via EIP-6963 so modern DeFi apps (Uniswap, Aave, Wagmi, RainbowKit) list trAInsact Wallet
  function announceProvider() {
    const info = Object.freeze({
      uuid: PROVIDER_UUID,
      name: 'trAInsact Wallet',
      icon: PROVIDER_ICON,
      rdns: 'com.trainsact.wallet'
    });
    window.dispatchEvent(
      new CustomEvent('eip6963:announceProvider', {
        detail: Object.freeze({ info, provider })
      })
    );
  }

  window.addEventListener('eip6963:requestProvider', announceProvider);
  announceProvider();
})();
