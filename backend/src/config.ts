import { existsSync } from 'node:fs';

export function readConfig(environment: NodeJS.ProcessEnv = process.env) {
  if (environment === process.env && existsSync('.env')) process.loadEnvFile();
  const databaseUrl = environment.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL is required. Copy backend/.env.example to backend/.env.');
  const origin = environment.FRONTEND_ORIGIN ?? environment.APP_ORIGIN ?? 'http://localhost:5173';
  if (new URL(origin).origin !== origin) throw new Error('FRONTEND_ORIGIN must be an exact origin without a trailing slash.');
  const port = Number(environment.PORT ?? '4000');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be between 1 and 65535.');
  // Billetera receptora confirmada por el usuario el 2026-12-01 (docs/project.md); sustituible por entorno.
  const usdtReceiver = (environment.USDT_RECEIVER_ADDRESS?.trim() || '0x0738f7da0ab0e5651b7a8ce4e2dc2dbaf14fbe59').toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(usdtReceiver)) throw new Error('USDT_RECEIVER_ADDRESS must be an Ethereum address (0x + 40 hex).');
  const ethConfirmations = Number(environment.ETH_CONFIRMATIONS ?? '32');
  if (!Number.isInteger(ethConfirmations) || ethConfirmations < 1 || ethConfirmations > 200) throw new Error('ETH_CONFIRMATIONS must be between 1 and 200.');
  const orderTtlHours = Number(environment.ACADEMY_ORDER_TTL_HOURS ?? '24');
  if (!Number.isInteger(orderTtlHours) || orderTtlHours < 1 || orderTtlHours > 168) throw new Error('ACADEMY_ORDER_TTL_HOURS must be between 1 and 168.');
  return {
    databaseUrl,
    // Nodos independientes que deben coincidir al verificar un pago (separados por comas). Por defecto,
    // dos nodos públicos sin clave; pueden sustituirse por Alchemy/Infura con su URL y clave.
    ethRpcUrls: (environment.ETH_RPC_URLS?.trim() || 'https://ethereum-rpc.publicnode.com,https://eth.drpc.org')
      .split(',').map(url => url.trim()).filter(Boolean),
    usdtReceiver,
    ethConfirmations,
    orderTtlHours,
    origin,
    port,
    host: environment.HOST ?? '127.0.0.1',
    secureCookies: environment.NODE_ENV === 'production',
    geminiApiKey: environment.GEMINI_API_KEY?.trim() || undefined,
    goldPriceApiKey: environment.GOLDPRICE_API_KEY?.trim() || undefined,
    analysisAdminUserIds: (environment.ANALYSIS_ADMIN_USER_IDS ?? '').split(',').map(id => id.trim()).filter(Boolean),
    geminiImageModel: environment.GEMINI_IMAGE_MODEL?.trim() || 'gemini-3-pro-image',
    // Disco local por ahora; sustituible por almacenamiento en la nube (ver imageStore.ts).
    analysisImageDir: environment.ANALYSIS_IMAGE_DIR?.trim() || 'storage/analysis-images',
    geminiModel: environment.GEMINI_MODEL?.trim() || 'gemini-4-hydrogen',
  };
}
