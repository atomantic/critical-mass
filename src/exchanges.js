// @ts-check
// Exchange process and IPC topology shared by the gateway, engines, and PM2.
module.exports = [
  { name: 'coinbase', ipcPort: 5572, portEnv: 'COINBASE_IPC_PORT', pm2Name: 'critical-mass-coinbase' },
  { name: 'gemini', ipcPort: 5573, portEnv: 'GEMINI_IPC_PORT', pm2Name: 'critical-mass-gemini' },
  { name: 'cryptocom', ipcPort: 5574, portEnv: 'CRYPTOCOM_IPC_PORT', pm2Name: 'critical-mass-cryptocom' },
];
