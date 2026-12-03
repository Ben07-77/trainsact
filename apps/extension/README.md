# trAInsact Wallet Browser Extension (Manifest V3)

Connect your **trAInsact Unified Value Account** and embedded/imported EVM wallets to any DeFi dApp (`EIP-1193` + `EIP-6963`).

## Load Locally in Chrome / Edge / Brave
1. Make sure the trAInsact API server is running (`http://localhost:3001`).
2. Open `chrome://extensions` (or `edge://extensions`) and enable **Developer mode**.
3. Click **Load unpacked** and select `apps/extension` inside this repo.
4. Click the **trAInsact Wallet** extension icon and sign in with your trAInsact email + 4-digit PIN (e.g. `folake@trainsact.com` / `1234`).
5. Visit any DeFi dApp (or test `window.ethereum.request({ method: 'eth_requestAccounts' })` in DevTools) and choose **trAInsact Wallet** to approve the connection.
