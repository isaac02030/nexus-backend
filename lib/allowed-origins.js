// Origens aceitas pelo CORS.
// Em produção, só os endereços do site do Nexus entram. Origens locais (localhost, 127.0.0.1
// e a porta 8080 do frontend de teste) ficam de fora: uma página aberta na
// máquina da pessoa não deve conseguir ler respostas da API publicada.
// Fora de produção, a lista antiga continua igual, para o trabalho local.

const SITE_ORIGINS = [
  'https://isaac02030.github.io',
  'https://nexusnew.lol',
  'https://www.nexusnew.lol'
];

const LOCAL_ORIGINS = [
  'http://localhost:3000',
  'http://localhost:4173',
  'http://localhost:5173',
  'http://127.0.0.1:3000',
  'http://127.0.0.1:4173',
  'http://127.0.0.1:5173',
  'http://localhost:5500',
  'http://127.0.0.1:5500',
  'http://localhost:8080'
];

function buildAllowedOrigins(nodeEnv = process.env.NODE_ENV) {
  if (nodeEnv === 'production') return new Set(SITE_ORIGINS);
  return new Set([...SITE_ORIGINS, ...LOCAL_ORIGINS]);
}

module.exports = { buildAllowedOrigins, SITE_ORIGINS, LOCAL_ORIGINS };
