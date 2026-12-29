/**
 * Brindex - Servidor Principal
 */

import 'dotenv/config';
import { setupRoutes } from './routes/routes.js';
import { ConfigService } from './services/config-service.js';

async function startServer() {
  const config = ConfigService.loadConfig();
  const fastify = setupRoutes();

  try {
    await fastify.listen({ port: config.port, host: '0.0.0.0' });
    console.info(`[Brindex] 🟢 Servidor principal iniciado!`);
    console.info(`[Brindex] 🔌 Rodando na porta: ${config.port}`);
    console.info(`[Brindex] 🌐 Base URL: ${config.baseUrl}`);
  } catch (error) {
    console.error('[Brindex] ❌ Falha ao iniciar servidor:', error);
    process.exit(1);
  }
}

void startServer();
