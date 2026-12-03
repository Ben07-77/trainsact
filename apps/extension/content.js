// Inject EIP-1193 + EIP-6963 provider into page MAIN world before dApp scripts run
(function injectInpageProvider() {
  try {
    const script = document.createElement('script');
    script.src = chrome.runtime.getURL('inpage.js');
    script.onload = () => script.remove();
    (document.head || document.documentElement).appendChild(script);
  } catch (err) {
    console.error('[trAInsact Extension] Failed to inject inpage.js:', err);
  }
})();

// Relay JSON-RPC calls from page -> background service worker
window.addEventListener('message', (event) => {
  if (event.source !== window || !event.data || event.data.target !== 'trainsact-contentscript') {
    return;
  }
  if (event.data.type !== 'TRAINSACT_RPC_REQUEST') return;

  const { id, method, params } = event.data;
  chrome.runtime.sendMessage(
    {
      type: 'TRAINSACT_DAPP_RPC',
      origin: window.location.origin,
      title: document.title || window.location.hostname,
      method,
      params
    },
    (response) => {
      const runtimeErr = chrome.runtime.lastError;
      if (runtimeErr) {
        window.postMessage(
          {
            target: 'trainsact-inpage',
            type: 'TRAINSACT_RPC_RESPONSE',
            id,
            error: { code: -32603, message: runtimeErr.message || 'Extension background error' }
          },
          '*'
        );
        return;
      }

      window.postMessage(
        {
          target: 'trainsact-inpage',
          type: 'TRAINSACT_RPC_RESPONSE',
          id,
          result: response?.result,
          error: response?.error
        },
        '*'
      );
    }
  );
});

// Relay provider events (accountsChanged, chainChanged) from background -> page
chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'TRAINSACT_BROADCAST_EVENT') {
    window.postMessage(
      {
        target: 'trainsact-inpage',
        type: 'TRAINSACT_PROVIDER_EVENT',
        event: msg.event,
        data: msg.data
      },
      '*'
    );
  }
});
